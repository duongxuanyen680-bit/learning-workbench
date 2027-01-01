//! 工作区、备份和外部助手互相需要对方，在这里接到一起。

use crate::shell::Ui;
use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Weak};
use std::time::Duration;
use workbench_core::js::{self, Object, Value};
use workbench_core::runtime::backup::BackupProgress;
use workbench_core::runtime::externals::RestoreReport;
use workbench_core::runtime::mirror::MirrorStatus;
use workbench_core::runtime::open::restore_workspace;
use workbench_core::runtime::restore::RestoreOptions;
use workbench_core::runtime::workspace_files::RealIo;
use workbench_core::{AppError, Result};
use workbench_desktop::assistant::channel::SuggestedPaths;
use workbench_desktop::assistant::quick_setup::{ConfigState, Connection, Kaoyan, KaoyanProbe};
use workbench_desktop::assistant::{AssistantHost, Question};
use workbench_desktop::backups::{BackupHost, BackupService};
use workbench_desktop::diagnostics::Diagnostics;
use workbench_desktop::editor::{EditorHandshake, Saved};
use workbench_desktop::html::protocol::BlockedTracker;
use workbench_desktop::html::registry::{HtmlEntry, HtmlRegistry, read_registry, write_registry};
use workbench_desktop::kaoyan::{
    BridgeOptions, BridgeResult, KaoyanBridge, KaoyanConfigLoad, KaoyanService, KaoyanSetup, KaoyanStatus, Method, validate_config,
};
use workbench_desktop::workspace::{Active, Paths, Workspace, WorkspaceHost};

pub type Backups = BackupService<BackupLink>;

/// 跟着工作区打开、关闭的部分，以及窗口和编辑器。
pub struct Parts {
    pub ui: Ui,
    pub editor: EditorHandshake,
    pub html: HtmlRegistry,
    pub blocked: BlockedTracker,
    pub kaoyan: KaoyanService,
    pub kaoyan_setup: Arc<KaoyanSetup>,
    pub diagnostics: Arc<Diagnostics>,
    pub quitting: AtomicBool,
    pub backups: Weak<Backups>,
    /// 打开工作区后过多久检查一次当天的备份。
    pub first_check: Duration,
}

impl WorkspaceHost for Parts {
    fn quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }
    fn save_edits(&self) -> bool {
        self.editor.save() == Saved::Yes
    }
    fn resume_edits(&self) {
        self.editor.resume();
    }
    fn mirror_changed(&self) {
        self.ui.notify("mirrorChanged", "null".into());
    }
    fn lost(&self) {
        self.ui.enter_recovery();
    }
    fn load_companions(&self, data_dir: &Path) -> Result<()> {
        self.html.load(data_dir);
        self.kaoyan.reload(data_dir);
        Ok(())
    }
    fn close_companions(&self) {
        self.kaoyan.close();
    }
    fn upgrade_backup_root(&self) -> PathBuf {
        // 备份服务和程序同寿命，只有退出后才取不到。
        self.backups.upgrade().map_or_else(PathBuf::new, |backups| backups.upgrade_root())
    }
    fn start_backup_schedule(&self) {
        if let Some(backups) = self.backups.upgrade() {
            let first_check = self.first_check;
            std::thread::spawn(move || backups.run_schedule(first_check));
        }
    }
    fn stop_backup_schedule(&self) {
        if let Some(backups) = self.backups.upgrade() {
            backups.stop_schedule();
        }
    }
}

impl Kaoyan for Parts {
    fn config_state(&self) -> ConfigState {
        match self.kaoyan.config_state() {
            KaoyanConfigLoad::Unconfigured => ConfigState::Unconfigured,
            KaoyanConfigLoad::Invalid { .. } => ConfigState::Invalid,
            KaoyanConfigLoad::Configured { .. } => ConfigState::Configured,
        }
    }
    fn status(&self) -> KaoyanProbe {
        match self.kaoyan.status() {
            KaoyanStatus::Ready { inspect, .. } => KaoyanProbe::Ready(inspect),
            KaoyanStatus::PythonMissing { .. } => KaoyanProbe::PythonMissing,
            KaoyanStatus::Unconfigured | KaoyanStatus::Error { .. } => KaoyanProbe::Unavailable,
        }
    }
    fn validate(&self, paths: &SuggestedPaths) -> bool {
        validate_config(&config_of(paths)).is_ok()
    }
    fn preview(&self, paths: &SuggestedPaths) -> std::result::Result<PathBuf, Connection> {
        let config = validate_config(&config_of(paths)).map_err(|_| Connection::Invalid)?;
        let bridge = KaoyanBridge::new(Arc::clone(&self.kaoyan_setup));
        let read = bridge.request(Method::Inspect, &config, &BridgeOptions::default());
        bridge.close();
        match read {
            BridgeResult::Ok(snapshot) => {
                snapshot.workspace.get("profile").and_then(Value::as_str).map(PathBuf::from).ok_or(Connection::Invalid)
            }
            BridgeResult::PythonMissing(_) => Err(Connection::PythonMissing),
            BridgeResult::Error(_) => Err(Connection::Invalid),
        }
    }
    fn reload(&self, data_dir: &Path) {
        self.kaoyan.reload(data_dir);
    }
}

fn config_of(paths: &SuggestedPaths) -> Value {
    Value::Object(Object::from_iter([("profilePath", paths.profile_path.as_str()), ("skillsRoot", paths.skills_root.as_str())]))
}

pub struct BackupLink {
    pub workspace: Arc<Workspace<Parts>>,
    pub parts: Arc<Parts>,
    pub paths: Paths,
}

impl BackupHost for BackupLink {
    type Workspace = Active;
    type HtmlEntry = HtmlEntry;

    fn active(&self) -> Option<Arc<Active>> {
        self.workspace.current()
    }
    fn queued<T>(&self, task: impl FnOnce() -> T) -> T {
        self.workspace.in_turn(task)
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
            migrations_dir: &self.paths.migrations_dir,
            cancel: Some(cancel),
            on_progress: Some(on_progress),
            io: &RealIo,
        };
        restore_workspace(&options, &self.paths.assets_dir).map(|record| record.report)
    }
    fn read_html_registry(&self, data_dir: &Path) -> std::result::Result<Vec<HtmlEntry>, String> {
        read_registry(data_dir).map_err(str::to_owned)
    }
    fn write_html_registry(&self, data_dir: &Path, entries: &[HtmlEntry]) -> Result<()> {
        write_registry(data_dir, entries)
    }
    fn html_key(entry: &HtmlEntry) -> (&str, &Path) {
        (&entry.id, Path::new(&entry.path))
    }
    fn reload_html(&self, data_dir: &Path) -> Result<()> {
        self.parts.html.load(data_dir);
        Ok(())
    }
    fn reload_kaoyan(&self, data_dir: &Path) -> Result<()> {
        self.parts.kaoyan.reload(data_dir);
        Ok(())
    }
    fn has_kaoyan_config(&self) -> bool {
        self.parts.kaoyan.config_state() != KaoyanConfigLoad::Unconfigured
    }
}

pub struct AssistantLink {
    pub backups: Arc<Backups>,
    /// 留着它，复制的内容在程序运行期间一直可以粘贴。
    pub clipboard: Mutex<Option<arboard::Clipboard>>,
}

impl AssistantHost for AssistantLink {
    type Backups = BackupLink;

    fn active(&self) -> Option<Arc<Active>> {
        let workspace = &self.backups.host().workspace;
        workspace.current().filter(|_| workspace.location().configured)
    }
    fn backups(&self) -> &Backups {
        &self.backups
    }
    fn kaoyan(&self) -> &dyn Kaoyan {
        &*self.backups.host().parts
    }
    fn mirror_status(&self, workspace: &Active) -> Option<MirrorStatus> {
        workspace.runtime.mirror_status()
    }
    fn confirm(&self, question: &Question) -> bool {
        self.backups.host().parts.ui.confirm(question)
    }
    fn copy(&self, text: &str) -> Result<()> {
        let failed = |error: arboard::Error| AppError::internal(format!("没能写入剪贴板。{error}"));
        let mut clipboard = self.clipboard.lock();
        if clipboard.is_none() {
            *clipboard = Some(arboard::Clipboard::new().map_err(failed)?);
        }
        clipboard.as_mut().map_or(Ok(()), |clipboard| clipboard.set_text(text)).map_err(failed)
    }
    fn setup_changed(&self, report: &Object) {
        self.backups.host().parts.ui.notify("setupChanged", js::to_json(report));
    }
}
