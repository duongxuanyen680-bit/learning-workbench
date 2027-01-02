//! 当前打开的工作区：数据目录、目录锁、数据库和启动状态，以及更换它们的唯一途径。
//!
//! 打开和更换都要放进 `enqueue`，否则两次更换会交错关闭或打开数据库。

use crate::backups::ActiveWorkspace;
use crate::data_dir::{DataDir, Problem, inspect_data_dir, migrate_data_dir, write_data_dir};
use crate::diagnostics::{Diagnostics, Phase, Status};
use parking_lot::{Condvar, Mutex};
use serde::Serialize;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::time::Duration;
use workbench_core::error::Fault;
use workbench_core::http::{Request, Response};
use workbench_core::js;
use workbench_core::runtime::assets::Assets;
use workbench_core::runtime::backup::{BackupOptions, BackupResult, Quiesce, is_backup_data};
use workbench_core::runtime::data_files::DATABASE_FILE;
use workbench_core::runtime::mirror::MirrorStatus;
use workbench_core::runtime::open::{OnMirrorStatus, Options, Runtime, UpgradeBackup};
use workbench_core::runtime::paths::{compare_key, real_path};
use workbench_core::runtime::workspace_files::RealIo;
use workbench_core::runtime::workspace_lock::{Acquire, LockInfo, WorkspaceLock, acquire_workspace_lock};
use workbench_core::runtime::workspace_meta::DirectoryOwnership;
use workbench_core::{AppError, Result};

const PURGE_DELAY: Duration = Duration::from_secs(10);
const PURGE_INTERVAL: Duration = Duration::from_secs(24 * 60 * 60);
pub const RECENT_LINES: usize = 40;

pub const UNAVAILABLE: &str = "当前工作区不可用";
const BACKUP_DATA_MESSAGE: &str = "这是备份内的数据，直接打开会改动备份。请使用“从备份恢复”";

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Location {
    pub data_dir: PathBuf,
    pub configured: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum Reason {
    MissingOffline,
    PermissionDenied,
    Locked,
    CorruptDb,
    VersionTooNew,
    CorruptSettings,
    OpenFailed,
}

impl Reason {
    fn code(self) -> &'static str {
        match self {
            Self::MissingOffline => "MISSING_OFFLINE",
            Self::PermissionDenied => "PERMISSION_DENIED",
            Self::Locked => "LOCKED",
            Self::CorruptDb => "CORRUPT_DB",
            Self::VersionTooNew => "VERSION_TOO_NEW",
            Self::CorruptSettings => "CORRUPT_SETTINGS",
            Self::OpenFailed => "OPEN_FAILED",
        }
    }
}

/// 打不开工作区时，给用户的原因和下一步。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Failure {
    pub reason: Reason,
    pub title: &'static str,
    pub message: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lock_holder: Option<Option<LockInfo>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub unknown_migrations: Option<Vec<String>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub found_version: Option<f64>,
}

impl Failure {
    fn new(reason: Reason, title: &'static str, message: impl Into<String>) -> Self {
        Self { reason, title, message: message.into(), lock_holder: None, unknown_migrations: None, found_version: None }
    }

    fn text(&self) -> String {
        format!("{}。{}", self.title, self.message)
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Recovery {
    #[serde(flatten)]
    pub failure: Box<Failure>,
    pub configured_path: Option<PathBuf>,
    pointer_preserved: bool,
    log_path: PathBuf,
    pub recent_log_lines: Vec<String>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "mode", rename_all = "lowercase")]
pub enum Startup {
    #[serde(rename_all = "camelCase")]
    Ready {
        #[serde(flatten)]
        location: Location,
        workspace_id: String,
        directory_ownership: &'static str,
    },
    Recovery(Recovery),
}

/// 恢复模式下改用别的目录的结果。
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum PickResult {
    #[serde(rename_all = "camelCase")]
    Switched {
        data_dir: PathBuf,
    },
    Cancelled,
    Rejected {
        message: String,
    },
}

impl PickResult {
    pub fn rejected(message: impl Into<String>) -> Self {
        Self::Rejected { message: message.into() }
    }
}

/// 跟着工作区一起打开和关闭的部分，以及离开工作区前要问的事。
pub trait WorkspaceHost: Send + Sync {
    fn quitting(&self) -> bool;
    /// 离开当前工作区前保存编辑内容。false 表示还有没处理的更改，不能离开。
    fn save_edits(&self) -> bool;
    /// 没有离开成，让编辑器继续接受输入。
    fn resume_edits(&self);
    fn mirror_changed(&self);
    /// 切换失败，原来的工作区也打不开了。
    fn lost(&self);
    /// 加载跟着数据目录走的配套资料。
    fn load_companions(&self, data_dir: &Path) -> Result<()>;
    fn close_companions(&self);
    fn upgrade_backup_root(&self) -> PathBuf;
    fn start_backup_schedule(&self);
    fn stop_backup_schedule(&self);
}

pub struct Paths {
    pub user_data_dir: PathBuf,
    pub assets_dir: PathBuf,
    pub migrations_dir: PathBuf,
}

/// 打开着的工作区。换掉以后，还拿着它的请求会得到“已关闭”。
pub struct Active {
    pub runtime: Runtime,
    data_dir: PathBuf,
}

impl ActiveWorkspace for Active {
    fn data_dir(&self) -> &Path {
        &self.data_dir
    }

    fn workspace_id(&self) -> &str {
        self.runtime.workspace_id()
    }

    fn revision(&self) -> Result<(u64, i64)> {
        self.runtime.revision()
    }

    fn create_backup(&self, options: &BackupOptions<'_>, queue: &Quiesce<'_>) -> Result<BackupResult> {
        self.runtime.create_backup(options, queue)
    }
}

/// 严格按先后次序，一次放行一个。
#[derive(Default)]
struct Queue {
    /// 下一个号和正在服务的号。
    turns: Mutex<(u64, u64)>,
    moved: Condvar,
}

struct Turn<'a>(&'a Queue);

impl Queue {
    fn wait(&self) -> Turn<'_> {
        let mut turns = self.turns.lock();
        let mine = turns.0;
        turns.0 += 1;
        self.moved.wait_while(&mut turns, |turns| turns.1 != mine);
        Turn(self)
    }
}

impl Drop for Turn<'_> {
    fn drop(&mut self) {
        self.0.turns.lock().1 += 1;
        self.0.moved.notify_all();
    }
}

#[derive(Default)]
struct Inner {
    active: Option<Arc<Active>>,
    lock: Option<WorkspaceLock>,
    startup: Option<Startup>,
    /// 同一次恢复过程的诊断记录共用一个编号。
    recovery_id: Option<String>,
    /// 丢弃就停下定时清理。
    purge: Option<Sender<()>>,
}

pub struct Workspace<H> {
    host: Arc<H>,
    paths: Paths,
    app_version: String,
    diagnostics: Arc<Diagnostics>,
    assets: Assets,
    queue: Queue,
    /// 只在读写字段时短暂持有，不能在持有时打开、关闭数据库或调用 `host`。
    inner: Mutex<Inner>,
}

/// 已经打开、还没对外提供的运行时。
struct Opened {
    runtime: Runtime,
    /// 置位后镜像的变化才通知页面。
    live: Arc<AtomicBool>,
}

impl<H: WorkspaceHost + 'static> Workspace<H> {
    pub fn new(host: Arc<H>, paths: Paths, app_version: impl Into<String>, diagnostics: Arc<Diagnostics>) -> Self {
        let assets = Assets::new(paths.assets_dir.clone());
        Self { host, paths, app_version: app_version.into(), diagnostics, assets, queue: Queue::default(), inner: Mutex::default() }
    }

    /// 恢复模式下和更换途中为 None。
    pub fn current(&self) -> Option<Arc<Active>> {
        self.inner.lock().active.clone()
    }

    pub fn startup(&self) -> Option<Startup> {
        self.inner.lock().startup.clone()
    }

    pub fn is_ready(&self) -> bool {
        matches!(self.inner.lock().startup, Some(Startup::Ready { .. }))
    }

    pub fn in_recovery(&self) -> bool {
        matches!(self.inner.lock().startup, Some(Startup::Recovery(_)))
    }

    pub fn location(&self) -> Location {
        match &self.inner.lock().startup {
            Some(Startup::Ready { location, .. }) => location.clone(),
            _ => Location::default(),
        }
    }

    /// 排到前面的操作都结束后执行。在 `task` 里不能再排队。
    pub fn in_turn<T>(&self, task: impl FnOnce() -> T) -> T {
        let _turn = self.queue.wait();
        task()
    }

    /// 和 `in_turn` 一样排队，正在退出时不再接受。
    pub fn enqueue<T>(&self, task: impl FnOnce() -> T) -> Result<T> {
        if self.host.quitting() {
            return Err(AppError::internal("程序正在退出"));
        }
        Ok(self.in_turn(task))
    }

    /// 排队执行只对现在这个工作区有意义的操作。轮到时已经换了工作区就给出 None。
    pub fn enqueue_current<T>(&self, task: impl FnOnce(&Active) -> T) -> Result<Option<T>> {
        let asked = self.current();
        self.enqueue(|| {
            let active = asked.filter(|asked| self.current().is_some_and(|now| Arc::ptr_eq(asked, &now)))?;
            Some(task(&active))
        })
    }

    /// 等已经排队的操作全部结束。
    pub fn settled(&self) {
        drop(self.queue.wait());
    }

    /// 请求总是转给当前数据库。没有数据库时只提供网页文件。
    pub fn handle(&self, request: &mut Request) -> Response {
        let Some(active) = self.current() else {
            let path = request.path();
            return if path == "/api" || path.starts_with("/api/") {
                Response::new(503, "text/plain;charset=UTF-8", "Service Unavailable")
            } else {
                self.assets.serve(&request.method, path)
            };
        };
        let response = active.runtime.handle(request);
        if response.status >= 500 {
            self.diagnostics.record(Phase::Database, Status::Failed, Some("WRITE_FAILED"), None);
        }
        response
    }

    /// 按保存的设置打开工作区。打不开时进入恢复模式，原设置不动。
    pub fn open(&self) -> Startup {
        let (data_dir, configured_path) = match inspect_data_dir(&self.paths.user_data_dir) {
            DataDir::FirstLaunch(data_dir) => (data_dir, None),
            DataDir::Ready { data_dir, configured_path } => (data_dir, Some(configured_path)),
            DataDir::Unusable { problem, configured_path, message } => {
                let (reason, title) = match problem {
                    Problem::CorruptSettings => (Reason::CorruptSettings, "数据目录设置损坏"),
                    Problem::MissingOffline => (Reason::MissingOffline, "工作区目录离线或缺失"),
                    Problem::PermissionDenied => (Reason::PermissionDenied, "没有目录读写权限"),
                };
                return self.recover(Phase::Inspect, configured_path, Failure::new(reason, title, message));
            }
        };
        match self.try_open(&data_dir, configured_path.is_some()) {
            Ok(startup) => {
                self.recovered();
                startup
            }
            Err((phase, failure)) => self.recover(phase, configured_path, failure),
        }
    }

    /// 恢复模式下改用另一个目录。打不开时原来的恢复状态不变。`existing` 要求目录里已有数据库。
    pub fn open_instead(&self, data_dir: &Path, existing: bool) -> PickResult {
        let configured_path = match &self.inner.lock().startup {
            Some(Startup::Recovery(recovery)) => recovery.configured_path.clone(),
            _ => None,
        };
        if existing {
            match std::fs::symlink_metadata(data_dir.join(DATABASE_FILE)) {
                Ok(database) if database.is_file() => {}
                Err(error) if error.kind() != std::io::ErrorKind::NotFound => {
                    return PickResult::rejected(self.open_failure(&error.into()).message);
                }
                _ => {
                    return PickResult::rejected(format!(
                        "所选目录不包含已有工作台数据库（{DATABASE_FILE}）。如需新建或改用其他目录，请使用“选择或新建其他目录”。"
                    ));
                }
            }
        }
        if is_backup_data(data_dir) {
            return PickResult::rejected(BACKUP_DATA_MESSAGE);
        }
        if let Err((phase, failure)) = self.try_open(data_dir, true) {
            self.note(phase, &failure);
            return PickResult::rejected(failure.text());
        }
        if let Err(error) = write_data_dir(&self.paths.user_data_dir, data_dir) {
            let _ = self.close();
            self.release();
            let message = self.diagnostics.failure(Phase::WriteSettings, &error);
            let failure = Failure::new(Reason::OpenFailed, "无法保存数据目录设置", message);
            let text = failure.text();
            self.recover(Phase::WriteSettings, configured_path, failure);
            return PickResult::rejected(text);
        }
        self.recovered();
        PickResult::Switched { data_dir: data_dir.to_owned() }
    }

    /// 换到另一个数据目录。Ok(false) 表示本来就是这个目录，只把它记成用户的选择。失败时给出可以显示的原因。
    pub fn switch_to(&self, next_dir: &Path, migrate: bool) -> std::result::Result<bool, String> {
        let previous = self.location();
        if !self.is_ready() || self.current().is_none() {
            return Err(UNAVAILABLE.into());
        }
        if is_backup_data(next_dir) {
            return Err(BACKUP_DATA_MESSAGE.into());
        }
        let unsaved = |error: &AppError| format!("无法保存数据目录设置。{}", self.diagnostics.failure(Phase::WriteSettings, error));
        let user_data_dir = &self.paths.user_data_dir;
        let next = real_path(next_dir).map_err(|error| error.to_string())?;
        if compare_key(&next) == compare_key(&previous.data_dir) {
            if migrate {
                return Err("目标目录与当前数据目录相同".into());
            }
            write_data_dir(user_data_dir, &next).map_err(|error| unsaved(&error))?;
            if let Some(Startup::Ready { location, .. }) = &mut self.inner.lock().startup {
                *location = Location { data_dir: next, configured: true };
            }
            return Ok(false);
        }

        let next_lock = match self.lock(&next).map_err(|error| error.to_string())? {
            Acquire::Acquired(lock) => lock,
            Acquire::Locked { .. } => return Err("目标目录已被另一实例占用，请先关闭对应实例".into()),
        };
        if !self.host.save_edits() {
            let _ = next_lock.release();
            return Err("请先处理未保存的更改，工作区没有切换。".into());
        }

        // 新设置落盘前保留旧锁。任何一步失败都在原锁下重新打开旧库。
        let moved = (|| {
            self.close().map_err(|error| self.open_failure(&error).title.to_owned())?;
            if migrate {
                migrate_data_dir(&previous.data_dir.to_string_lossy(), &next.to_string_lossy(), &RealIo)?;
            }
            let opened = self.open_runtime(&next_lock).map_err(|error| self.open_failure(&error).title.to_owned())?;
            if let Err(error) = write_data_dir(user_data_dir, &next) {
                let _ = opened.runtime.close();
                return Err(unsaved(&error));
            }
            Ok(opened)
        })();
        match moved {
            Ok(opened) => {
                let old_lock = self.inner.lock().lock.take();
                self.activate(opened, next_lock, true);
                if let Some(lock) = old_lock {
                    let _ = lock.release();
                }
                Ok(true)
            }
            Err(message) => {
                let _ = next_lock.release();
                self.reopen(previous)?;
                self.host.resume_edits();
                Err(message)
            }
        }
    }

    /// 关闭数据库和配套服务，目录锁继续持有。
    pub fn close(&self) -> Result<()> {
        let active = {
            let mut inner = self.inner.lock();
            inner.purge = None;
            inner.active.take()
        };
        self.host.stop_backup_schedule();
        let closed = active.map_or(Ok(()), |active| active.runtime.close());
        self.host.close_companions();
        closed
    }

    pub fn release(&self) {
        let lock = self.inner.lock().lock.take();
        if let Some(Err(error)) = lock.map(WorkspaceLock::release) {
            self.diagnostics.failure(Phase::Lock, &error);
        }
    }

    fn lock(&self, dir: &Path) -> Result<Acquire> {
        acquire_workspace_lock(dir, self.paths.user_data_dir.to_str())
    }

    fn open_runtime(&self, lock: &WorkspaceLock) -> Result<Opened> {
        let live = Arc::new(AtomicBool::new(false));
        let root = self.host.upgrade_backup_root();
        let options = Options {
            lock: Some(lock),
            on_mirror_status: Some(self.watch_mirror(Arc::clone(&live))),
            upgrade_backup: Some(UpgradeBackup { root: &root, app_version: &self.app_version, io: &RealIo }),
            ..Options::new(lock.canonical_dir(), &self.paths.assets_dir, &self.paths.migrations_dir)
        };
        let runtime = Runtime::open(options)?;
        // 配套资料也必须能加载，之后才能保存新设置并对外提供工作区。
        if let Err(error) = self.host.load_companions(lock.canonical_dir()) {
            let _ = runtime.close();
            return Err(error);
        }
        Ok(Opened { runtime, live })
    }

    /// 镜像出问题和恢复各记一次，并提醒页面刷新状态。
    fn watch_mirror(&self, live: Arc<AtomicBool>) -> OnMirrorStatus {
        let host = Arc::clone(&self.host);
        let diagnostics = Arc::clone(&self.diagnostics);
        let issue = Mutex::new(None::<String>);
        Arc::new(move |status: &MirrorStatus| {
            let code = status.error_code.or((!status.conflicts.is_empty()).then_some("MIRROR_CONFLICT"));
            let mut issue = issue.lock();
            match (code, issue.as_deref()) {
                (Some(code), None) => {
                    let id = js::random_uuid();
                    diagnostics.record(Phase::Mirror, Status::Pending, Some(code), Some(&id));
                    *issue = Some(id);
                }
                (None, Some(id)) => {
                    diagnostics.record(Phase::Mirror, Status::Recovered, None, Some(id));
                    *issue = None;
                }
                _ => {}
            }
            if live.load(Ordering::Relaxed) {
                host.mirror_changed();
            }
        })
    }

    fn activate(&self, opened: Opened, lock: WorkspaceLock, configured: bool) -> Startup {
        let data_dir = lock.canonical_dir().to_owned();
        let active = Arc::new(Active { runtime: opened.runtime, data_dir: data_dir.clone() });
        let startup = Startup::Ready {
            location: Location { data_dir, configured },
            workspace_id: active.runtime.workspace_id().to_owned(),
            directory_ownership: ownership_name(active.runtime.directory_ownership()),
        };
        let purge = start_purge(Arc::clone(&active), Arc::clone(&self.diagnostics));
        {
            let mut inner = self.inner.lock();
            inner.active = Some(active);
            inner.lock = Some(lock);
            inner.startup = Some(startup.clone());
            inner.purge = purge;
        }
        opened.live.store(true, Ordering::Relaxed);
        self.host.start_backup_schedule();
        startup
    }

    fn try_open(&self, data_dir: &Path, configured: bool) -> std::result::Result<Startup, (Phase, Box<Failure>)> {
        let made = if configured { Ok(()) } else { std::fs::create_dir_all(data_dir) };
        let lock = match made.map_err(AppError::from).and_then(|()| self.lock(data_dir)) {
            Ok(Acquire::Acquired(lock)) => lock,
            Ok(Acquire::Locked { holder, .. }) => {
                let message = "检测到另一进程正在使用此工作区目录。请先关闭对应实例，再点击重试打开。";
                let failure = Failure::new(Reason::Locked, "当前目录已被另一实例占用", message);
                return Err((Phase::Lock, Box::new(Failure { lock_holder: Some(holder), ..failure })));
            }
            Err(error) => return Err((Phase::Lock, Box::new(self.open_failure(&error)))),
        };
        match self.open_runtime(&lock) {
            Ok(opened) => Ok(self.activate(opened, lock, configured)),
            Err(error) => {
                let _ = lock.release();
                Err((Phase::Open, Box::new(self.open_failure(&error))))
            }
        }
    }

    /// 切换失败后回到原来的工作区。
    fn reopen(&self, previous: Location) -> std::result::Result<(), String> {
        let lock = self.inner.lock().lock.take();
        let Some(lock) = lock else { return Err(UNAVAILABLE.into()) };
        let error = match self.open_runtime(&lock) {
            Ok(opened) => {
                self.activate(opened, lock, previous.configured);
                return Ok(());
            }
            Err(error) => error,
        };
        if let Err(error) = lock.release() {
            self.diagnostics.failure(Phase::Lock, &error);
        }
        let failure = self.open_failure(&error);
        let title = failure.title.to_owned();
        self.recover(Phase::Rollback, previous.configured.then_some(previous.data_dir), failure);
        self.host.lost();
        Err(title)
    }

    fn note(&self, phase: Phase, failure: &Failure) {
        let id = self.inner.lock().recovery_id.get_or_insert_with(js::random_uuid).clone();
        self.diagnostics.record(phase, Status::Failed, Some(failure.reason.code()), Some(&id));
    }

    fn recover(&self, phase: Phase, configured_path: Option<PathBuf>, failure: impl Into<Box<Failure>>) -> Startup {
        let failure = failure.into();
        self.note(phase, &failure);
        let log = self.diagnostics.recent(RECENT_LINES);
        let startup = Startup::Recovery(Recovery {
            failure,
            configured_path,
            pointer_preserved: true,
            log_path: log.log_path,
            recent_log_lines: log.lines,
        });
        self.inner.lock().startup = Some(startup.clone());
        startup
    }

    fn recovered(&self) {
        let id = self.inner.lock().recovery_id.take();
        if let Some(id) = id {
            self.diagnostics.record(Phase::Open, Status::Recovered, None, Some(&id));
        }
    }

    /// 打不开工作区时，给用户的原因和下一步。
    fn open_failure(&self, error: &AppError) -> Failure {
        match error {
            AppError::Workspace(Fault::SchemaTooNew { unknown_migrations, user_version }, _) => Failure {
                unknown_migrations: Some(unknown_migrations.clone()),
                found_version: user_version.map(|version| version as f64),
                ..Failure::new(Reason::VersionTooNew, "数据库版本高于当前程序", "请使用更新版本的程序打开此数据库。")
            },
            AppError::Workspace(Fault::WorkspaceTooNew { found }, _) => Failure {
                found_version: Some(*found),
                ..Failure::new(Reason::VersionTooNew, "工作区版本高于当前程序", "请使用更新版本的程序打开此工作区。")
            },
            AppError::Workspace(Fault::UpgradeBackup(cause), _) => {
                let message = format!("数据库尚未升级，原资料没有改动。{}", self.diagnostics.failure(Phase::Backup, cause));
                Failure::new(Reason::OpenFailed, "升级前备份失败", message)
            }
            AppError::Workspace(Fault::CorruptDatabase, _) => {
                Failure::new(Reason::CorruptDb, "数据库文件损坏", "数据库未通过完整性检查，请选择可用的备份目录。")
            }
            _ => match error.code() {
                Some("ENOSPC" | "EDQUOT") => Failure::new(Reason::OpenFailed, "磁盘空间不足", "请释放空间后重试打开原库。"),
                Some("EBUSY") => Failure::new(Reason::Locked, "工作区文件正在使用中", "请关闭占用文件的程序后重试。"),
                Some("ENOENT" | "ENOTDIR" | "ENODEV" | "EIO") => {
                    Failure::new(Reason::MissingOffline, "工作区目录离线或缺失", "数据目录不存在或所在磁盘离线")
                }
                Some("EACCES" | "EPERM" | "EROFS") => {
                    Failure::new(Reason::PermissionDenied, "没有目录读写权限", "没有该数据目录的读写权限")
                }
                _ => Failure::new(Reason::OpenFailed, "无法打开工作区", "请检查工作区目录和磁盘状态后重试。"),
            },
        }
    }
}

pub fn ownership_name(ownership: DirectoryOwnership) -> &'static str {
    match ownership {
        DirectoryOwnership::Empty => "empty",
        DirectoryOwnership::Workbench => "workbench",
        DirectoryOwnership::StrangerNonEmpty => "stranger-non-empty",
    }
}

/// 定期清空回收站里过期的内容，直到返回的发送端被丢弃。线程起不来时只记录，不影响使用。
fn start_purge(active: Arc<Active>, diagnostics: Arc<Diagnostics>) -> Option<Sender<()>> {
    let (stop, stopped) = mpsc::channel::<()>();
    let reports = Arc::clone(&diagnostics);
    let started = std::thread::Builder::new().name("purge".into()).spawn(move || {
        let mut wait = PURGE_DELAY;
        while stopped.recv_timeout(wait) == Err(RecvTimeoutError::Timeout) {
            if let Err(error) = active.runtime.run_scheduled(js::now_ms()) {
                reports.failure(Phase::Purge, &error);
            }
            wait = PURGE_INTERVAL;
        }
    });
    match started {
        Ok(_) => Some(stop),
        Err(error) => {
            diagnostics.failure(Phase::Purge, &error.into());
            None
        }
    }
}
