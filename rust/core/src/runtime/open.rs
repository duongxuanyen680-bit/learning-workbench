//! 打开工作区，处理请求、定时清理、镜像和备份，按固定次序关闭。调用方是多个线程，共用一个 `Arc<Runtime>`。

use super::assets::Assets;
use super::backup::{self, BackupOptions, BackupResult, BackupSource, Quiesce, Snapshot, SourceDb};
use super::data_files::{ATTACHMENTS_DIR, DATABASE_FILE, DEFAULT_MIRROR_DIR};
use super::externals::{BackupKind, RestoreRecord, read_restore_record, write_restore_record};
use super::migrate::{apply_migrations, inspect_sqlite_before_open, pending_upgrade_count};
use super::mirror::{MirrorOptions, MirrorStatus, MirrorWriter, library_source};
use super::object_store::ObjectStore;
use super::paths::{compare_key, real_path};
use super::restore::{self, RestoreOptions};
use super::verified_copy::check_cancel;
use super::workspace_files::{FileIo, KeyedLocks};
use super::workspace_lock::{Acquire, WorkspaceLock, acquire_workspace_lock};
use super::workspace_meta::{
    DirectoryOwnership, MetaState, WorkspaceInspection, ensure_workspace_metadata, inspect_workspace_directory, is_valid_mirror_dir_name,
    set_workspace_mirror_dir, too_new,
};
use crate::dal::{User, db::Db, trash};
use crate::domain::ids::DEFAULT_USER_ID;
use crate::error::{AppError, Result};
use crate::http::{Request, Response};
use crate::{api, js};
use parking_lot::{MappedRwLockReadGuard, Mutex, RwLock, RwLockReadGuard, RwLockWriteGuard};
use std::cell::OnceCell;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

/// 每轮镜像导出后收到状态。回调里不要再调用运行时。
pub type OnMirrorStatus = Arc<dyn Fn(&MirrorStatus) + Send + Sync>;

/// 测试用的处理函数，替换正式接口。
pub type TestHandler = Box<dyn Fn(&mut Request, &Db, &ObjectStore, &Assets) -> Response + Send + Sync>;

/// 已有数据库需要升级时，先在这里生成完整备份。备份失败则不升级。
pub struct UpgradeBackup<'a> {
    pub root: &'a Path,
    pub app_version: &'a str,
    pub io: &'a dyn FileIo,
}

pub struct Options<'a> {
    pub data_dir: &'a Path,
    pub assets_dir: &'a Path,
    pub migrations_dir: &'a Path,
    /// 调用方已经持有的锁。运行时只核对，不释放；调用方要在运行时关闭之后才能放开。
    pub lock: Option<&'a WorkspaceLock>,
    pub on_mirror_status: Option<OnMirrorStatus>,
    pub upgrade_backup: Option<UpgradeBackup<'a>>,
    /// 设了它就不写镜像，也不做定时清理。
    pub test_handler: Option<TestHandler>,
}

impl<'a> Options<'a> {
    pub fn new(data_dir: &'a Path, assets_dir: &'a Path, migrations_dir: &'a Path) -> Self {
        Self { data_dir, assets_dir, migrations_dir, lock: None, on_mirror_status: None, upgrade_backup: None, test_handler: None }
    }
}

pub struct Runtime {
    /// 规范化后的数据目录。
    data_dir: PathBuf,
    workspace_id: String,
    ownership: DirectoryOwnership,
    corrupt_metadata: bool,
    mirror_dir: Mutex<String>,
    /// 置位后不再接请求，进行中的备份随之取消。
    closing: AtomicBool,
    /// 写请求和定时清理持读锁；备份取快照时持写锁，新的写入在此等候，已进入的先完成。
    writes: RwLock<()>,
    /// 写请求一个做完再做下一个：先读后写的步骤之间不能插进别的写入。在 `writes` 之后取。
    serial: Mutex<()>,
    /// 同一个附件的 PUT 一个接一个处理，检查、落盘、失败清理和转为可用之间不能插进另一个。
    uploads: KeyedLocks<String>,
    /// 用到期间持读锁，关闭时取写锁拿走。
    parts: RwLock<Option<Parts>>,
}

/// 字段次序就是丢弃次序：先结束镜像，再关数据库，最后放开工作区锁。
struct Parts {
    handler: Handler,
    db: Arc<Db>,
    objects: Arc<ObjectStore>,
    assets: Assets,
    lock: Option<WorkspaceLock>,
}

enum Handler {
    Api(Mirror),
    Test(TestHandler),
}

struct Mirror {
    /// 换目录时持写锁。
    writer: RwLock<MirrorWriter>,
    on_status: Option<OnMirrorStatus>,
}

fn closed() -> AppError {
    AppError::internal("工作区已关闭")
}

/// `prefix` 和 `suffix` 之间的那一段路径。
fn segment<'a>(path: &'a str, prefix: &str, suffix: &str) -> Option<&'a str> {
    path.strip_prefix(prefix)?.strip_suffix(suffix).filter(|part| !part.is_empty() && !part.contains('/'))
}

impl Runtime {
    pub fn open(options: Options<'_>) -> Result<Self> {
        // 版本过高时什么都不改。
        check_version(&inspect_workspace_directory(options.data_dir)?)?;
        std::fs::create_dir_all(options.data_dir)?;
        let (owned, data_dir) = match options.lock {
            Some(lock) => {
                if compare_key(&real_path(options.data_dir)?) != compare_key(lock.canonical_dir()) {
                    return Err(AppError::internal("传入的工作区锁与目标数据目录不匹配"));
                }
                (None, lock.canonical_dir().to_owned())
            }
            None => match acquire_workspace_lock(options.data_dir, None)? {
                Acquire::Acquired(lock) => {
                    let dir = lock.canonical_dir().to_owned();
                    (Some(lock), dir)
                }
                Acquire::Locked { .. } => return Err(AppError::refused("WORKSPACE_LOCKED", "工作区已被其他实例占用")),
            },
        };

        // 检查和获得锁之间，上一实例可能已保存了新的镜像目录或升级了工作区。
        let inspection = inspect_workspace_directory(&data_dir)?;
        check_version(&inspection)?;
        let database = data_dir.join(DATABASE_FILE);
        inspect_sqlite_before_open(&database, options.migrations_dir)?;
        let corrupt_metadata = inspection.meta == MetaState::Corrupt;
        let metadata = match inspection.meta {
            MetaState::Valid(metadata) => Some(metadata),
            MetaState::Corrupt => None,
            _ => Some(ensure_workspace_metadata(&data_dir)?.0),
        };
        let workspace_id = metadata.as_ref().map_or_else(js::random_uuid, |metadata| metadata.workspace_id().to_owned());
        let mirror_dir = metadata.as_ref().and_then(|metadata| metadata.mirror_dir()).unwrap_or(DEFAULT_MIRROR_DIR).to_owned();

        let attachments = data_dir.join(ATTACHMENTS_DIR);
        std::fs::create_dir_all(&attachments)?;
        let db = Arc::new(Db::open(&database)?);
        if let Some(upgrade) = &options.upgrade_backup
            && pending_upgrade_count(&db, options.migrations_dir)? > 0
        {
            let source = BackupSource { db: &*db, data_dir: &data_dir, workspace_id: &workspace_id, quiesce: &|snapshot| snapshot() };
            let request = BackupOptions {
                root: upgrade.root,
                kind: BackupKind::Upgrade,
                app_version: upgrade.app_version,
                cancel: None,
                skip_unchanged: true,
                on_progress: None,
                io: upgrade.io,
            };
            backup::create_backup(&source, &request).map_err(backup::upgrade_backup_failed)?;
        }
        apply_migrations(&db, options.migrations_dir)?;

        let objects = Arc::new(ObjectStore::new(&attachments)?);
        let handler = match options.test_handler {
            Some(handler) => Handler::Test(handler),
            None => {
                let on_status = options.on_mirror_status;
                let writer = start_mirror(&db, &objects, &data_dir, &workspace_id, &mirror_dir, on_status.clone())?;
                Handler::Api(Mirror { writer: RwLock::new(writer), on_status })
            }
        };
        let parts = Parts { handler, db, objects, assets: Assets::new(options.assets_dir.to_owned()), lock: owned };
        Ok(Self {
            data_dir,
            workspace_id,
            ownership: inspection.ownership,
            corrupt_metadata,
            mirror_dir: Mutex::new(mirror_dir),
            closing: AtomicBool::new(false),
            writes: RwLock::new(()),
            serial: Mutex::new(()),
            uploads: KeyedLocks::new(),
            parts: RwLock::new(Some(parts)),
        })
    }

    /// 关闭开始后不再发放。
    fn parts(&self) -> Result<MappedRwLockReadGuard<'_, Parts>> {
        if self.closing.load(Ordering::SeqCst) {
            return Err(closed());
        }
        RwLockReadGuard::try_map(self.parts.read_recursive(), Option::as_ref).map_err(|_| closed())
    }

    pub fn handle(&self, request: &mut Request) -> Response {
        let Ok(parts) = self.parts() else {
            return Response::new(503, "text/plain;charset=UTF-8", "Workspace closing");
        };
        // 编号解不开的请求不排队，由接口拒绝。
        let upload = (request.method == "PUT").then(|| segment(request.path(), "/api/files/", "/content")).flatten();
        let id = upload.and_then(js::decode_uri_component);
        let mut run = move || {
            catch_unwind(AssertUnwindSafe(|| self.dispatch(&parts, request)))
                .unwrap_or_else(|_| Response::new(500, "text/plain;charset=UTF-8", "Workspace unavailable"))
        };
        match id {
            Some(id) => self.uploads.run(id, run),
            None => run(),
        }
    }

    fn dispatch(&self, parts: &Parts, request: &mut Request) -> Response {
        let is_write = ["POST", "PUT", "PATCH", "DELETE"].iter().any(|method| request.method.eq_ignore_ascii_case(method));
        let body_saved = segment(request.path(), "/api/pages/", "/blocks").is_some();
        // 上传和导出要读写大文件，不占着别的写请求。
        let long = request.path() == "/api/account/export" || segment(request.path(), "/api/files/", "/content").is_some();
        let response = {
            let _admitted = is_write.then(|| self.writes.read());
            let _turn = (is_write && !long).then(|| self.serial.lock());
            match &parts.handler {
                Handler::Api(_) => {
                    let user = User { db: &parts.db, objects: &parts.objects, id: DEFAULT_USER_ID, now: js::now_ms() };
                    api::handle(request, &user, &parts.assets)
                }
                Handler::Test(handler) => handler(request, &parts.db, &parts.objects, &parts.assets),
            }
        };
        if let Handler::Api(mirror) = &parts.handler
            && is_write
            && (200..300).contains(&response.status)
        {
            mirror.writer.read().schedule(body_saved);
        }
        response
    }

    /// 清掉回收站里过期的页面。关闭后和测试运行时什么都不做。
    pub fn run_scheduled(&self, now: i64) -> Result<()> {
        let Ok(parts) = self.parts() else { return Ok(()) };
        if matches!(parts.handler, Handler::Test(_)) {
            return Ok(());
        }
        let _admitted = self.writes.read();
        let _turn = self.serial.lock();
        trash::purge_expired_pages(&parts.db, &parts.objects, now)
    }

    pub fn workspace_id(&self) -> &str {
        &self.workspace_id
    }

    pub fn directory_ownership(&self) -> DirectoryOwnership {
        self.ownership
    }

    pub fn mirror_dir_name(&self) -> String {
        self.mirror_dir.lock().clone()
    }

    /// 测试运行时没有镜像，返回 None。
    pub fn mirror_status(&self) -> Option<MirrorStatus> {
        match &self.parts().ok()?.handler {
            Handler::Api(mirror) => Some(mirror.writer.read().status()),
            Handler::Test(_) => None,
        }
    }

    pub fn rebuild_mirror(&self) -> Result<Option<MirrorStatus>> {
        match &self.parts()?.handler {
            Handler::Api(mirror) => mirror.writer.read().rebuild().map(Some),
            Handler::Test(_) => Ok(None),
        }
    }

    /// 记下新目录，旧镜像收尾后在新目录导出一次。
    pub fn switch_mirror_dir(&self, name: &str) -> Result<MirrorStatus> {
        let parts = self.parts()?;
        let Handler::Api(mirror) = &parts.handler else { return Err(AppError::internal("测试运行时没有镜像目录")) };
        if self.corrupt_metadata {
            return Err(AppError::internal("工作区元数据损坏，无法切换镜像目录"));
        }
        if !is_valid_mirror_dir_name(name) {
            return Err(AppError::internal("镜像目录名无效"));
        }
        let mut writer = mirror.writer.write();
        set_workspace_mirror_dir(&self.data_dir, name)?;
        writer.close();
        *self.mirror_dir.lock() = name.to_owned();
        *writer = start_mirror(&parts.db, &parts.objects, &self.data_dir, &self.workspace_id, name, mirror.on_status.clone())?;
        let writer = RwLockWriteGuard::downgrade(writer);
        writer.flush();
        Ok(writer.status())
    }

    /// 数据库内容一变就跟着变，见 `Db::revision`。
    pub fn revision(&self) -> Result<(u64, i64)> {
        self.parts()?.db.revision()
    }

    /// `queue` 是调用方的队列，只有快照在里面执行；附件在队列外复制。
    /// `options.cancel` 和关闭运行时都能取消。
    pub fn create_backup(&self, options: &BackupOptions<'_>, queue: &Quiesce<'_>) -> Result<BackupResult> {
        let objects = self.parts()?.objects.clone();
        // 快照之后到备份结束一直占着请求名额和附件，关闭要等它收尾。
        let admitted = OnceCell::new();
        let quiesce = |snapshot: &mut dyn FnMut() -> Result<Snapshot>| {
            // 加锁次序固定为 queue -> writes。排队时什么都不占：
            // 队里的任务可能正在关闭本工作区，随后还要搬动数据库文件。
            queue(&mut || {
                check_cancel(Some(&self.closing))?;
                let parts = self.parts()?;
                // 清单里的附件要留到整份备份写完。
                let hold = objects.hold();
                let _paused = self.writes.write();
                let taken = snapshot();
                let _ = admitted.set((hold, parts));
                taken
            })
        };
        let source = BackupSource { db: self, data_dir: &self.data_dir, workspace_id: &self.workspace_id, quiesce: &quiesce };
        let either = (options.cancel, &self.closing);
        backup::create_backup(&source, &BackupOptions { cancel: Some(&either), ..*options })
    }

    /// 取消备份，等进行中的请求结束，然后依次关闭镜像、数据库和工作区锁。重复调用无事发生。
    pub fn close(&self) -> Result<()> {
        self.closing.store(true, Ordering::SeqCst);
        let mut slot = self.parts.write();
        let Some(Parts { handler, db, lock, .. }) = slot.take() else { return Ok(()) };
        drop(handler);
        drop(db);
        lock.map_or(Ok(()), WorkspaceLock::release)
    }
}

fn check_version(inspection: &WorkspaceInspection) -> Result<()> {
    match inspection.meta {
        MetaState::TooNew(found) => Err(too_new(found)),
        _ => Ok(()),
    }
}

fn start_mirror(
    db: &Arc<Db>,
    objects: &Arc<ObjectStore>,
    data_dir: &Path,
    workspace_id: &str,
    mirror_dir: &str,
    on_status: Option<OnMirrorStatus>,
) -> Result<MirrorWriter> {
    let source = library_source(Arc::clone(db), Arc::clone(objects), DEFAULT_USER_ID.to_owned());
    let mut options = MirrorOptions::new(data_dir.to_owned(), source);
    options.workspace_id = Some(workspace_id.to_owned());
    options.mirror_dir_name = Some(mirror_dir.to_owned());
    options.on_status = on_status.map(|notify| Box::new(move |status: &MirrorStatus| notify(status)) as _);
    MirrorWriter::new(options)
}

impl SourceDb for Runtime {
    fn with_db(&self, task: &mut dyn FnMut(&Db) -> Result<()>) -> Result<()> {
        task(&self.parts()?.db)
    }
}

/// 恢复到空目录，再用当前程序实际打开并读取一次。失败时清除本次放入目标的内容。
pub fn restore_workspace(options: &RestoreOptions<'_>, assets_dir: &Path) -> Result<RestoreRecord> {
    let started = Instant::now();
    restore::restore_backup(options, |lock| {
        let dir = lock.canonical_dir();
        let unreadable = || AppError::internal("恢复后的工作区无法读取");
        let runtime = Runtime::open(Options { lock: Some(lock), ..Options::new(dir, assets_dir, options.migrations_dir) })?;
        let mut request = Request::new("GET", "/api/pages", Vec::new(), Box::new(std::io::empty()))?;
        let status = runtime.handle(&mut request).status;
        runtime.close()?;
        if !(200..300).contains(&status) {
            return Err(unreadable());
        }
        let mut record = read_restore_record(dir).ok_or_else(unreadable)?;
        record.report.opened = true;
        record.report.duration_ms = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        write_restore_record(dir, &record)?;
        Ok(record)
    })
}
