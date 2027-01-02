//! 备份与恢复的桌面一侧：备份位置、每日检查、进度，以及恢复后逐项确认外部资料。

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use parking_lot::{Condvar, Mutex};
use serde::{Deserialize, Serialize};
use workbench_core::js::{self, Object, Value};
use workbench_core::runtime::backup::{
    BackupOptions, BackupProgress, BackupResult, BackupSummary, Quiesce, Snapshot, has_daily_backup_on, list_backups, prune_daily_backups,
};
use workbench_core::runtime::data_files::{HTML_REGISTRY_FILE, KAOYAN_CONFIG_FILE, KAOYAN_PENDING_FILE};
use workbench_core::runtime::externals::{
    BackupKind, RestoreRecord, RestoreReport, config_fingerprint, read_restore_record, write_restore_record,
};
use workbench_core::runtime::paths::{compare_key, is_inside, real_path};
use workbench_core::runtime::restore::same_volume;
use workbench_core::runtime::workspace_files::{RealIo, replace_file};
use workbench_core::{AppError, Result};

use crate::diagnostics::{Diagnostics, Phase};

const BACKUP_SETTINGS_FILE: &str = "backup-settings.json";
const CHECK_INTERVAL: Duration = Duration::from_secs(60 * 60);

/// 打开着的工作区。
pub trait ActiveWorkspace {
    fn data_dir(&self) -> &Path;
    fn workspace_id(&self) -> &str;
    /// 数据库内容一变就跟着变，见 `Db::revision`。
    fn revision(&self) -> Result<(u64, i64)>;
    /// 做一次备份。快照要放在 `queue` 里执行（里面再停掉本工作区的写入），附件复制在队列外进行。
    fn create_backup(&self, options: &BackupOptions<'_>, queue: &Quiesce<'_>) -> Result<BackupResult>;
}

pub trait BackupHost {
    type Workspace: ActiveWorkspace;
    /// 网页登记里的一条，合并时只看编号和路径。
    type HtmlEntry;

    /// 恢复模式下为 None。不能去等 `queued` 的队列。
    fn active(&self) -> Option<Arc<Self::Workspace>>;
    /// 和切换工作区、保存页面排在同一个队里执行。
    fn queued<T>(&self, task: impl FnOnce() -> T) -> T;
    /// 恢复到空目录并实际打开一次。
    fn restore_workspace(
        &self,
        backup_dir: &Path,
        target_dir: &Path,
        cancel: &AtomicBool,
        on_progress: &dyn Fn(BackupProgress),
    ) -> Result<RestoreReport>;
    /// 读不了时给出可以显示的原因。
    fn read_html_registry(&self, data_dir: &Path) -> std::result::Result<Vec<Self::HtmlEntry>, String>;
    fn write_html_registry(&self, data_dir: &Path, entries: &[Self::HtmlEntry]) -> Result<()>;
    fn html_key(entry: &Self::HtmlEntry) -> (&str, &Path);
    fn reload_html(&self, data_dir: &Path) -> Result<()>;
    fn reload_kaoyan(&self, data_dir: &Path) -> Result<()>;
    fn has_kaoyan_config(&self) -> bool;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum JobKind {
    Backup,
    Restore,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct Job {
    pub kind: JobKind,
    #[serde(flatten)]
    pub progress: BackupProgress,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Location {
    Same,
    Other,
    Unknown,
}

/// 恢复后需要逐项确认才启用的外部资料。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ExternalKind {
    Html,
    Kaoyan,
}

#[derive(Debug, Serialize)]
pub struct Restored {
    pub report: RestoreReport,
    pub pending: Vec<ExternalKind>,
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupStatus {
    pub root: PathBuf,
    pub is_default: bool,
    pub location: Location,
    pub workspace_id: Option<String>,
    pub backups: Vec<BackupSummary>,
    pub list_failed: bool,
    /// `{at, backupId, targetDir}`，按保存的原样给出。
    pub last_restore: Option<Value>,
    pub last_error: Option<String>,
    pub job: Option<Job>,
    pub restored: Option<Restored>,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", rename_all = "lowercase")]
pub enum ActionResult {
    Created { backup: BackupSummary },
    Unchanged { backup: BackupSummary },
    Restored { report: Box<RestoreReport> },
    Done,
    Cancelled,
    Rejected { message: String },
}

fn rejected(message: impl Into<String>) -> ActionResult {
    ActionResult::Rejected { message: message.into() }
}

fn unavailable() -> AppError {
    AppError::refused("ENOENT", "当前工作区不可用")
}

#[derive(Default)]
struct Settings {
    root: Option<String>,
    last_restore: Option<Value>,
}

/// 上一次成功的每日检查看到的情况。
struct Checked<W> {
    workspace: Weak<W>,
    root: PathBuf,
    revision: (u64, i64),
    config: String,
}

pub struct BackupService<H: BackupHost> {
    host: H,
    user_data_dir: PathBuf,
    app_version: String,
    diagnostics: Diagnostics,
    job: Mutex<Option<Job>>,
    idle: Condvar,
    stopping: AtomicBool,
    last_error: Mutex<Option<String>>,
    checked: Mutex<Option<Checked<H::Workspace>>>,
    /// 每开始或停止一次定时检查加一。
    schedule: Mutex<u64>,
    rescheduled: Condvar,
}

impl<H: BackupHost> BackupService<H> {
    pub fn new(host: H, user_data_dir: impl Into<PathBuf>, app_version: impl Into<String>) -> Self {
        let (user_data_dir, app_version) = (user_data_dir.into(), app_version.into());
        Self {
            host,
            diagnostics: Diagnostics::new(&user_data_dir, &app_version),
            user_data_dir,
            app_version,
            job: Mutex::default(),
            idle: Condvar::new(),
            stopping: AtomicBool::new(false),
            last_error: Mutex::default(),
            checked: Mutex::default(),
            schedule: Mutex::default(),
            rescheduled: Condvar::new(),
        }
    }

    pub fn host(&self) -> &H {
        &self.host
    }

    pub fn default_root(&self) -> PathBuf {
        self.user_data_dir.join("backups")
    }

    fn settings(&self) -> Settings {
        let stored = fs::read(self.user_data_dir.join(BACKUP_SETTINGS_FILE)).ok();
        let Some(stored) = stored.and_then(|bytes| js::parse_json(&String::from_utf8_lossy(&bytes))) else {
            return Settings::default();
        };
        let root = stored.get("root").and_then(Value::as_str).filter(|root| Path::new(root).has_root());
        let complete = |last: &&Value| ["at", "backupId", "targetDir"].iter().all(|key| last.get(key).and_then(Value::as_str).is_some());
        Settings { root: root.map(str::to_owned), last_restore: stored.get("lastRestore").filter(complete).cloned() }
    }

    /// 只保留认识的两项，改动的一项覆盖原值。
    fn save_setting(&self, key: &str, value: Value) -> Result<()> {
        let Settings { root, last_restore } = self.settings();
        let mut stored = Object::new();
        if let Some(root) = root {
            stored.set("root", Value::String(root));
        }
        if let Some(last) = last_restore {
            stored.set("lastRestore", last);
        }
        stored.set(key, value);
        let text = format!("{}\n", js::to_json_pretty(&stored));
        replace_file(&self.user_data_dir.join(BACKUP_SETTINGS_FILE), text.as_bytes())
    }

    pub fn root(&self) -> PathBuf {
        self.settings().root.map_or_else(|| self.default_root(), PathBuf::from)
    }

    /// 选定的备份盘离线时改用默认目录，升级不会因此缺少备份或无法进行。
    pub fn upgrade_root(&self) -> PathBuf {
        let root = self.root();
        if root.exists() { root } else { self.default_root() }
    }

    pub fn status(&self) -> BackupStatus {
        let settings = self.settings();
        let is_default = settings.root.is_none();
        let root = settings.root.map_or_else(|| self.default_root(), PathBuf::from);
        let active = self.host.active();
        let listed = list_backups(&root);
        let list_failed = listed.is_err() || (!is_default && !root.exists());
        let same = active
            .as_ref()
            .and_then(|workspace| same_volume(workspace.data_dir(), if root.exists() { &root } else { &self.user_data_dir }));
        let restored = active.as_ref().and_then(|workspace| read_restore_record(workspace.data_dir())).map(|record| {
            let pending = [record.pending.html.map(|_| ExternalKind::Html), record.pending.kaoyan.map(|_| ExternalKind::Kaoyan)];
            Restored { report: record.report, pending: pending.into_iter().flatten().collect() }
        });
        BackupStatus {
            is_default,
            location: match same.filter(|_| !list_failed) {
                None => Location::Unknown,
                Some(true) => Location::Same,
                Some(false) => Location::Other,
            },
            workspace_id: active.map(|workspace| workspace.workspace_id().to_owned()),
            backups: listed.unwrap_or_default(),
            list_failed,
            last_restore: settings.last_restore,
            last_error: self.last_error.lock().clone(),
            job: *self.job.lock(),
            restored,
            root,
        }
    }

    pub fn set_root(&self, chosen: &Path) -> ActionResult {
        let save = || {
            let root = real_path(chosen)?;
            if let Some(workspace) = self.host.active()
                && is_inside(workspace.data_dir(), &root)
                && !is_inside(&self.default_root(), &root)
            {
                return Ok(rejected("备份不能保存在数据目录里面，请选择其他位置"));
            }
            self.save_setting("root", Value::String(root.to_string_lossy().into_owned()))?;
            Ok(ActionResult::Done)
        };
        save().unwrap_or_else(|error: AppError| {
            rejected(format!("无法使用所选的备份位置。{}", self.diagnostics.failure(Phase::Backup, &error)))
        })
    }

    /// 记录诊断日志，返回可显示的原因。本程序自己给出的拒绝原样显示。
    fn explain(&self, phase: Phase, error: &AppError) -> String {
        let reason = self.diagnostics.failure(phase, error);
        match error.code() {
            Some("BACKUP_DAMAGED" | "INVALID_TARGET" | "LOCKED" | "EEXIST" | "VERSION_TOO_NEW") => error.to_string(),
            _ => reason.to_owned(),
        }
    }

    /// 同一时间只做一次备份或恢复，避免互相占用磁盘和进度显示。
    fn exclusive(&self, kind: JobKind, task: impl FnOnce() -> Result<ActionResult>) -> ActionResult {
        {
            let mut job = self.job.lock();
            if job.is_some() {
                return rejected("已有备份或恢复正在进行，请等待完成");
            }
            if self.stopping.load(Ordering::SeqCst) {
                return rejected("程序正在退出");
            }
            *job = Some(Job { kind, progress: BackupProgress { done: 0, total: 0 } });
        }
        let outcome = task().unwrap_or_else(|error| {
            if self.stopping.load(Ordering::SeqCst) || error.code() == Some("CANCELLED") {
                return ActionResult::Cancelled;
            }
            let (phase, prefix) = match kind {
                JobKind::Backup => (Phase::Backup, "备份未完成。"),
                JobKind::Restore => (Phase::Restore, "恢复未完成，原资料没有改动。"),
            };
            rejected(format!("{prefix}{}", self.explain(phase, &error)))
        });
        *self.job.lock() = None;
        self.idle.notify_all();
        outcome
    }

    fn progress(&self, kind: JobKind) -> impl Fn(BackupProgress) {
        move |progress| *self.job.lock() = Some(Job { kind, progress })
    }

    /// `expected` 给出时，只在它仍是当前工作区时备份。
    pub fn create(&self, kind: BackupKind, expected: Option<&Arc<H::Workspace>>) -> ActionResult {
        let result = self.exclusive(JobKind::Backup, || {
            let settings = self.settings();
            if let Some(root) = &settings.root {
                fs::metadata(root)?;
            }
            let root = settings.root.map_or_else(|| self.default_root(), PathBuf::from);
            let workspace = self
                .host
                .queued(|| self.host.active())
                .filter(|active| expected.is_none_or(|expected| Arc::ptr_eq(expected, active)))
                .ok_or_else(unavailable)?;
            // 排队只等到快照完成，附件复制期间仍可切换页面和保存。
            let queue = |take: &mut dyn FnMut() -> Result<Snapshot>| {
                self.host.queued(|| match self.host.active() {
                    Some(now) if Arc::ptr_eq(&now, &workspace) => take(),
                    _ => Err(unavailable()),
                })
            };
            let progress = self.progress(JobKind::Backup);
            let options = BackupOptions {
                root: &root,
                kind,
                app_version: &self.app_version,
                cancel: Some(&self.stopping),
                skip_unchanged: kind != BackupKind::Manual,
                on_progress: Some(&progress),
                io: &RealIo,
            };
            Ok(match workspace.create_backup(&options, &queue)? {
                BackupResult::Created(backup) => {
                    if kind == BackupKind::Daily
                        && let Err(error) = prune_daily_backups(&root, workspace.workspace_id())
                    {
                        self.diagnostics.failure(Phase::Backup, &error);
                    }
                    ActionResult::Created { backup }
                }
                BackupResult::Unchanged(backup) => ActionResult::Unchanged { backup },
            })
        });
        match &result {
            ActionResult::Rejected { message } => *self.last_error.lock() = Some(message.clone()),
            ActionResult::Cancelled => {}
            _ => *self.last_error.lock() = None,
        }
        result
    }

    pub fn find_backup(&self, id: &str) -> Result<Option<PathBuf>> {
        Ok(list_backups(&self.root())?.into_iter().find(|item| item.id == id).map(|item| item.path))
    }

    pub fn restore(&self, backup_dir: &Path, target_dir: &Path) -> ActionResult {
        self.exclusive(JobKind::Restore, || {
            let target = real_path(target_dir)?;
            let in_data = self.host.active().is_some_and(|workspace| is_inside(workspace.data_dir(), &target));
            if in_data || is_inside(&self.root(), &target) {
                return Err(AppError::refused("INVALID_TARGET", "请选择当前数据目录和备份位置之外的空目录"));
            }
            let progress = self.progress(JobKind::Restore);
            let report = self.host.restore_workspace(backup_dir, &target, &self.stopping, &progress)?;
            let mut last = Object::new();
            last.set("at", Value::String(report.restored_at.clone()));
            last.set("backupId", Value::String(report.backup.id.clone()));
            last.set("targetDir", Value::String(report.target_dir.to_string_lossy().into_owned()));
            if let Err(error) = self.save_setting("lastRestore", Value::Object(last)) {
                self.diagnostics.failure(Phase::Restore, &error);
            }
            Ok(ActionResult::Restored { report: Box::new(report) })
        })
    }

    /// 只打开由本程序恢复并通过试打开的目录。
    pub fn restored_dir(&self) -> Option<PathBuf> {
        let last = self.settings().last_restore?;
        let target = PathBuf::from(last.get("targetDir").and_then(Value::as_str).filter(|dir| !dir.is_empty())?);
        read_restore_record(&target)?.report.opened.then_some(target)
    }

    /// 恢复后的外部连接须逐项确认。启用时合并网页登记，不覆盖恢复后新建的内容。
    pub fn confirm_external(&self, kind: ExternalKind, enable: bool) -> ActionResult {
        self.host.queued(|| {
            let found = self.host.active().and_then(|workspace| Some((read_restore_record(workspace.data_dir())?, workspace)));
            let Some((record, workspace)) = found else {
                return rejected("没有待确认的外部资料");
            };
            self.confirm(workspace.data_dir(), record, kind, enable)
                .unwrap_or_else(|error| rejected(format!("没有完成设置。{}", self.diagnostics.failure(Phase::Restore, &error))))
        })
    }

    fn confirm(&self, data_dir: &Path, mut record: RestoreRecord, kind: ExternalKind, enable: bool) -> Result<ActionResult> {
        let nothing = || Ok(rejected("没有待确认的外部资料"));
        match kind {
            ExternalKind::Html => {
                let Some(original) = record.pending.html.take() else { return nothing() };
                if enable {
                    if let Some(message) = self.merge_html(data_dir, &original)? {
                        return Ok(rejected(message));
                    }
                    self.host.reload_html(data_dir)?;
                }
            }
            ExternalKind::Kaoyan => {
                let Some(originals) = record.pending.kaoyan.take() else { return nothing() };
                if enable {
                    if self.host.has_kaoyan_config() {
                        return Ok(rejected("当前已有考研配置，请先清除，或选择不启用"));
                    }
                    if let Some(pending) = originals.pending {
                        replace_file(&data_dir.join(KAOYAN_PENDING_FILE), pending.as_bytes())?;
                    }
                    if let Some(config) = originals.config {
                        replace_file(&data_dir.join(KAOYAN_CONFIG_FILE), config.as_bytes())?;
                    }
                    self.host.reload_kaoyan(data_dir)?;
                }
            }
        }
        write_restore_record(data_dir, &record)?;
        Ok(ActionResult::Done)
    }

    /// 把恢复出的登记里当前没有的条目补进去。返回不能启用的原因。
    fn merge_html(&self, data_dir: &Path, original: &str) -> Result<Option<String>> {
        let mut builder = tempfile::Builder::new();
        builder.prefix("workbench-registry-");
        #[cfg(unix)]
        builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
        let temp = builder.tempdir()?;
        replace_file(&temp.path().join(HTML_REGISTRY_FILE), original.as_bytes())?;
        let Ok(restored) = self.host.read_html_registry(temp.path()) else {
            return Ok(Some("备份中的网页登记已损坏，无法启用".to_owned()));
        };
        let mut entries = match self.host.read_html_registry(data_dir) {
            Ok(entries) => entries,
            Err(message) => return Ok(Some(message)),
        };
        let known = |entry: &H::HtmlEntry| {
            let (id, path) = H::html_key(entry);
            entries.iter().any(|current| {
                let (current_id, current_path) = H::html_key(current);
                current_id == id || compare_key(current_path) == compare_key(path)
            })
        };
        let added: Vec<_> = restored.into_iter().filter(|entry| !known(entry)).collect();
        entries.extend(added);
        self.host.write_html_registry(data_dir, &entries)?;
        Ok(None)
    }

    /// 在专用线程上调用：过 `first_delay` 检查一次，之后从开始算起每小时一次。
    /// 直到 `stop_schedule`、`stop` 或另一次 `run_schedule` 才返回。
    pub fn run_schedule(&self, first_delay: Duration) {
        let started = Instant::now();
        let mut round = self.schedule.lock();
        *round += 1;
        let mine = *round;
        self.rescheduled.notify_all();
        let mut first = Some(started + first_delay);
        let mut hourly = started + CHECK_INTERVAL;
        while *round == mine && !self.stopping.load(Ordering::SeqCst) {
            let next = first.map_or(hourly, |first| first.min(hourly));
            if Instant::now() < next {
                self.rescheduled.wait_until(&mut round, next);
                continue;
            }
            if first == Some(next) {
                first = None;
            } else {
                hourly += CHECK_INTERVAL;
            }
            drop(round);
            if let Err(error) = self.check_daily(js::now_ms()) {
                self.diagnostics.failure(Phase::Backup, &error);
            }
            round = self.schedule.lock();
        }
    }

    pub fn stop_schedule(&self) {
        *self.schedule.lock() += 1;
        self.rescheduled.notify_all();
    }

    /// 每天首次检查时与最近备份比较，之后仅在数据库、配置文件或备份位置有变化时再查。
    pub fn check_daily(&self, now_ms: i64) -> Result<()> {
        let Some(workspace) = self.host.active() else { return Ok(()) };
        if self.job.lock().is_some() {
            return Ok(());
        }
        let revision = workspace.revision()?;
        let config = config_fingerprint(workspace.data_dir())?;
        let root = self.root();
        let unchanged = self.checked.lock().as_ref().is_some_and(|seen| {
            Weak::ptr_eq(&seen.workspace, &Arc::downgrade(&workspace))
                && seen.root == root
                && seen.revision == revision
                && seen.config == config
        });
        if unchanged || has_daily_backup_on(&list_backups(&root).unwrap_or_default(), workspace.workspace_id(), now_ms) {
            return Ok(());
        }
        if let ActionResult::Created { .. } | ActionResult::Unchanged { .. } = self.create(BackupKind::Daily, Some(&workspace)) {
            let workspace = Arc::downgrade(&workspace);
            *self.checked.lock() = Some(Checked { workspace, root, revision, config });
        }
        Ok(())
    }

    /// 退出前取消未完成的备份或恢复。
    pub fn stop(&self) {
        self.stopping.store(true, Ordering::SeqCst);
        self.stop_schedule();
    }

    /// 等进行中的备份或恢复清理完自己的文件。
    pub fn settled(&self) {
        let mut job = self.job.lock();
        while job.is_some() {
            self.idle.wait(&mut job);
        }
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use workbench_core::dal::db::Db;
    use workbench_core::runtime::backup::{BackupSource, create_backup};
    use workbench_core::runtime::data_files::DATABASE_FILE;
    use workbench_core::runtime::migrate::apply_migrations;
    use workbench_core::runtime::restore::{RestoreOptions, restore_backup};

    use super::*;

    fn migrations() -> PathBuf {
        Path::new(env!("CARGO_MANIFEST_DIR")).join("../../worker/migrations")
    }

    pub(crate) struct Space {
        dir: PathBuf,
        db: Db,
    }

    impl Space {
        pub(crate) fn open(dir: &Path) -> Arc<Self> {
            let db = Db::open(&dir.join(DATABASE_FILE)).unwrap();
            apply_migrations(&db, &migrations()).unwrap();
            Arc::new(Self { dir: dir.to_owned(), db })
        }

        fn add_page(&self, id: &str) {
            let sql = format!("INSERT INTO pages (user_id, id, position, title) VALUES ('usr_default', '{id}', 0, '页')");
            self.db.run(&sql, Vec::new()).unwrap();
        }
    }

    impl ActiveWorkspace for Space {
        fn data_dir(&self) -> &Path {
            &self.dir
        }

        fn workspace_id(&self) -> &str {
            "ws"
        }

        fn revision(&self) -> Result<(u64, i64)> {
            self.db.revision()
        }

        fn create_backup(&self, options: &BackupOptions<'_>, queue: &Quiesce<'_>) -> Result<BackupResult> {
            create_backup(&BackupSource { db: &self.db, data_dir: &self.dir, workspace_id: "ws", quiesce: queue }, options)
        }
    }

    type Entry = (String, PathBuf);

    #[derive(Default)]
    pub(crate) struct Host {
        pub(crate) space: Mutex<Option<Arc<Space>>>,
        queue: Mutex<()>,
        reloaded: Mutex<Vec<&'static str>>,
        configured: AtomicBool,
    }

    impl BackupHost for Arc<Host> {
        type Workspace = Space;
        type HtmlEntry = Entry;

        fn active(&self) -> Option<Arc<Space>> {
            self.space.lock().clone()
        }

        fn queued<T>(&self, task: impl FnOnce() -> T) -> T {
            let _turn = self.queue.lock();
            task()
        }

        fn restore_workspace(
            &self,
            backup_dir: &Path,
            target_dir: &Path,
            cancel: &AtomicBool,
            on_progress: &dyn Fn(BackupProgress),
        ) -> Result<RestoreReport> {
            let options = RestoreOptions {
                backup_dir,
                target_dir,
                migrations_dir: &migrations(),
                cancel: Some(cancel),
                on_progress: Some(on_progress),
                io: &RealIo,
            };
            let record = restore_backup(&options, |lock| {
                let mut record = read_restore_record(lock.canonical_dir()).unwrap();
                record.report.opened = true;
                write_restore_record(lock.canonical_dir(), &record)?;
                Ok(record)
            })?;
            Ok(record.report)
        }

        fn read_html_registry(&self, data_dir: &Path) -> std::result::Result<Vec<Entry>, String> {
            let Ok(text) = fs::read_to_string(data_dir.join(HTML_REGISTRY_FILE)) else { return Ok(Vec::new()) };
            let parsed = js::parse_json(&text).ok_or("清单损坏")?;
            let entries = parsed.get("entries").and_then(Value::as_array).ok_or("清单损坏")?;
            let field = |entry: &Value, key| entry.get(key).and_then(Value::as_str).unwrap().to_owned();
            Ok(entries.iter().map(|entry| (field(entry, "id"), field(entry, "path").into())).collect())
        }

        fn write_html_registry(&self, data_dir: &Path, entries: &[Entry]) -> Result<()> {
            fs::write(data_dir.join(HTML_REGISTRY_FILE), registry(entries))?;
            Ok(())
        }

        fn html_key(entry: &Entry) -> (&str, &Path) {
            (&entry.0, &entry.1)
        }

        fn reload_html(&self, _: &Path) -> Result<()> {
            self.reloaded.lock().push("html");
            Ok(())
        }

        fn reload_kaoyan(&self, _: &Path) -> Result<()> {
            self.reloaded.lock().push("kaoyan");
            Ok(())
        }

        fn has_kaoyan_config(&self) -> bool {
            self.configured.load(Ordering::SeqCst)
        }
    }

    fn registry(entries: &[Entry]) -> String {
        let entries: Vec<_> = entries.iter().map(|(id, path)| format!(r#"{{"id":"{id}","path":{}}}"#, js::to_json(path))).collect();
        format!(r#"{{"version":2,"entries":[{}]}}"#, entries.join(","))
    }

    struct Fixture {
        temp: tempfile::TempDir,
        host: Arc<Host>,
        space: Arc<Space>,
        service: BackupService<Arc<Host>>,
    }

    impl Fixture {
        fn dir(&self, name: &str) -> PathBuf {
            let dir = real_path(self.temp.path()).unwrap().join(name);
            fs::create_dir_all(&dir).unwrap();
            dir
        }

        fn newest(&self, root: &Path) -> BackupSummary {
            list_backups(root).unwrap().swap_remove(0)
        }

        fn check(&self, days: i64) -> String {
            self.service.check_daily(js::now_ms() + days * 86_400_000).unwrap();
            self.newest(&self.service.root()).id
        }
    }

    fn fixture() -> Fixture {
        let temp = tempfile::tempdir().unwrap();
        let root = real_path(temp.path()).unwrap();
        let (data, user) = (root.join("data"), root.join("user"));
        fs::create_dir(&data).unwrap();
        fs::create_dir(&user).unwrap();
        let space = Space::open(&data);
        space.add_page("p1");
        let host = Arc::new(Host::default());
        *host.space.lock() = Some(space.clone());
        let service = BackupService::new(host.clone(), user, "1.2.3");
        Fixture { temp, host, space, service }
    }

    fn message(result: ActionResult) -> String {
        match result {
            ActionResult::Rejected { message } => message,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn daily_backups_follow_changes() {
        let f = fixture();
        let first = f.check(0);
        assert!(f.service.default_root().join(&first).is_dir());
        assert_eq!(f.check(1), first, "没有变化时不重复备份");
        fs::write(f.space.dir.join(HTML_REGISTRY_FILE), registry(&[])).unwrap();
        let second = f.check(1);
        assert_ne!(second, first);
        assert!(f.newest(&f.service.root()).path.join("data").join(HTML_REGISTRY_FILE).exists());
        fs::write(f.space.dir.join(KAOYAN_CONFIG_FILE), r#"{"profilePath":"p","skillsRoot":"s"}"#).unwrap();
        let third = f.check(2);
        assert_ne!(third, second);
        f.space.add_page("p2");
        assert_ne!(f.check(3), third, "数据库写入后再备份");

        let before = f.newest(&f.service.root()).id;
        let moved = f.dir("moved");
        assert!(matches!(f.service.set_root(&moved), ActionResult::Done));
        let there = f.check(4);
        assert!(moved.join(&there).is_dir(), "换了位置，资料没变也要备份");
        assert_eq!(f.newest(&f.service.default_root()).id, before);
        assert_eq!(f.check(5), there);
    }

    #[test]
    fn the_same_day_is_not_backed_up_twice() {
        let f = fixture();
        let first = f.check(0);
        f.space.add_page("p2");
        assert_eq!(f.check(0), first);
    }

    #[test]
    fn an_offline_root_falls_back_only_for_upgrades() {
        let f = fixture();
        let away = f.dir("away");
        f.service.set_root(&away);
        assert_eq!(f.service.upgrade_root(), away);
        fs::remove_dir(&away).unwrap();
        assert_eq!(f.service.upgrade_root(), f.service.default_root());
        assert_eq!(message(f.service.create(BackupKind::Manual, None)), "备份未完成。请检查磁盘连接和目录是否可用。");
        let status = f.service.status();
        assert!(status.list_failed && !status.is_default && status.location == Location::Unknown);
        assert_eq!(status.last_error.as_deref(), Some("备份未完成。请检查磁盘连接和目录是否可用。"));
        assert!(!away.exists());
    }

    #[test]
    fn one_job_at_a_time_and_none_after_stop() {
        let f = fixture();
        let outcome = f.service.exclusive(JobKind::Restore, || {
            assert_eq!(message(f.service.create(BackupKind::Manual, None)), "已有备份或恢复正在进行，请等待完成");
            let job = js::to_json(&f.service.status().job);
            assert_eq!(job, r#"{"kind":"restore","done":0,"total":0}"#);
            f.service.check_daily(js::now_ms())?;
            Ok(ActionResult::Done)
        });
        assert!(matches!(outcome, ActionResult::Done));
        assert!(list_backups(&f.service.root()).unwrap().is_empty());
        let other = Space::open(&f.dir("other"));
        assert!(message(f.service.create(BackupKind::Daily, Some(&other))).starts_with("备份未完成。"));
        f.service.stop();
        f.service.settled();
        assert_eq!(message(f.service.create(BackupKind::Manual, None)), "程序正在退出");
    }

    #[test]
    fn the_schedule_checks_after_the_delay_until_stopped() {
        let f = fixture();
        std::thread::scope(|scope| {
            let running = scope.spawn(|| f.service.run_schedule(Duration::from_millis(20)));
            let deadline = Instant::now() + Duration::from_secs(20);
            while list_backups(&f.service.default_root()).unwrap_or_default().is_empty() {
                assert!(Instant::now() < deadline);
                std::thread::sleep(Duration::from_millis(20));
            }
            f.service.stop_schedule();
            running.join().unwrap();
        });
    }

    #[test]
    fn restores_then_confirms_external_material() {
        let f = fixture();
        let entry = |id: &str| (id.to_owned(), f.temp.path().join(format!("{id}.html")));
        f.host.write_html_registry(&f.space.dir, &[entry("old")]).unwrap();
        fs::write(f.space.dir.join(KAOYAN_CONFIG_FILE), r#"{"profilePath":"p","skillsRoot":"s"}"#).unwrap();
        let inside = f.dir("data/inside");
        assert_eq!(message(f.service.set_root(&inside)), "备份不能保存在数据目录里面，请选择其他位置");
        let ActionResult::Created { backup } = f.service.create(BackupKind::Manual, None) else { panic!("没有备份") };
        assert_eq!(f.service.find_backup(&backup.id).unwrap(), Some(backup.path.clone()));
        assert_eq!(f.service.find_backup("nope").unwrap(), None);
        assert_eq!(
            message(f.service.restore(&backup.path, &inside)),
            "恢复未完成，原资料没有改动。请选择当前数据目录和备份位置之外的空目录"
        );

        let target = f.dir("restored");
        assert!(matches!(f.service.restore(&backup.path, &target), ActionResult::Restored { .. }));
        assert_eq!(f.service.restored_dir(), Some(target.clone()));
        assert_eq!(f.service.status().last_restore.unwrap().get("backupId").and_then(Value::as_str), Some(backup.id.as_str()));
        assert_eq!(message(f.service.confirm_external(ExternalKind::Html, true)), "没有待确认的外部资料");

        *f.host.space.lock() = Some(Space::open(&target));
        f.host.write_html_registry(&target, &[entry("new")]).unwrap();
        let pending = f.service.status().restored.unwrap().pending;
        assert_eq!(pending, [ExternalKind::Html, ExternalKind::Kaoyan]);
        assert!(matches!(f.service.confirm_external(ExternalKind::Html, true), ActionResult::Done));
        let merged = f.host.read_html_registry(&target).unwrap();
        assert_eq!(merged, [entry("new"), entry("old")]);

        f.host.configured.store(true, Ordering::SeqCst);
        assert_eq!(message(f.service.confirm_external(ExternalKind::Kaoyan, true)), "当前已有考研配置，请先清除，或选择不启用");
        assert!(matches!(f.service.confirm_external(ExternalKind::Kaoyan, false), ActionResult::Done));
        assert!(!target.join(KAOYAN_CONFIG_FILE).exists());
        assert!(f.service.status().restored.unwrap().pending.is_empty());
        assert_eq!(*f.host.reloaded.lock(), ["html"]);
    }

    #[test]
    fn settings_match_the_recorded_files() {
        let cases = js::parse_json(include_str!("backups_cases.json")).unwrap();
        let temp = tempfile::tempdir().unwrap();
        let service = BackupService::new(Arc::new(Host::default()), temp.path(), "1.2.3");
        let file = temp.path().join(BACKUP_SETTINGS_FILE);
        for case in cases.as_array().unwrap() {
            let text = |key| case.get(key).and_then(Value::as_str).unwrap();
            fs::write(&file, text("stored")).unwrap();
            let settings = service.settings();
            let last = settings.last_restore.as_ref().map_or_else(|| "null".to_owned(), js::to_json);
            assert_eq!(settings.root.as_deref(), case.get("root").and_then(Value::as_str), "{case:?}");
            assert_eq!(last, text("last"), "{case:?}");
            service.save_setting(text("key"), case.get("value").unwrap().clone()).unwrap();
            assert_eq!(fs::read_to_string(&file).unwrap(), text("written"), "{case:?}");
        }
    }
}
