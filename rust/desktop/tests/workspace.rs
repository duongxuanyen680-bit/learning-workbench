//! 更换工作区：先打开新库再改设置，任何一步失败都回到原库。
#![allow(clippy::unwrap_used)]

use parking_lot::Mutex;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, mpsc};
use std::time::Duration;
use workbench_core::http::Request;
use workbench_core::runtime::data_files::DATABASE_FILE;
use workbench_core::runtime::paths::real_path;
use workbench_core::{AppError, Result};
use workbench_desktop::diagnostics::Diagnostics;
use workbench_desktop::workspace::{Location, Paths, PickResult, Startup, Workspace, WorkspaceHost};

struct Host {
    root: PathBuf,
    calls: Mutex<Vec<&'static str>>,
    unsaved: AtomicBool,
    denied: AtomicBool,
    quitting: AtomicBool,
}

impl WorkspaceHost for Host {
    fn quitting(&self) -> bool {
        self.quitting.load(Ordering::SeqCst)
    }
    fn save_edits(&self) -> bool {
        !self.unsaved.load(Ordering::SeqCst)
    }
    fn resume_edits(&self) {
        self.calls.lock().push("resume");
    }
    fn mirror_changed(&self) {}
    fn lost(&self) {
        self.calls.lock().push("lost");
    }
    fn load_companions(&self, _data_dir: &Path) -> Result<()> {
        if self.denied.load(Ordering::SeqCst) { Err(AppError::refused("EACCES", "denied")) } else { Ok(()) }
    }
    fn close_companions(&self) {}
    fn upgrade_backup_root(&self) -> PathBuf {
        self.root.join("backups")
    }
    fn start_backup_schedule(&self) {}
    fn stop_backup_schedule(&self) {}
}

struct Case {
    root: PathBuf,
    host: Arc<Host>,
    workspace: Workspace<Host>,
    _dir: tempfile::TempDir,
}

impl Case {
    fn new() -> Self {
        let dir = tempfile::tempdir().unwrap();
        let root = real_path(dir.path()).unwrap();
        let user_data_dir = root.join("user");
        std::fs::create_dir(&user_data_dir).unwrap();
        let no = || AtomicBool::new(false);
        let host = Arc::new(Host { root: root.clone(), calls: Mutex::default(), unsaved: no(), denied: no(), quitting: no() });
        let diagnostics = Arc::new(Diagnostics::new(&user_data_dir, "1.2.3"));
        let migrations_dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../worker/migrations");
        let paths = Paths { user_data_dir, assets_dir: root.clone(), migrations_dir };
        Self { workspace: Workspace::new(Arc::clone(&host), paths, "1.2.3", diagnostics), host, root, _dir: dir }
    }

    /// 已经打开默认目录的工作区。
    fn opened() -> Self {
        let case = Self::new();
        assert!(matches!(case.workspace.open(), Startup::Ready { .. }));
        case
    }

    fn folder(&self, name: &str) -> PathBuf {
        let path = self.root.join(name);
        std::fs::create_dir(&path).unwrap();
        path
    }

    fn settings(&self) -> Option<String> {
        std::fs::read_to_string(self.root.join("user/desktop-settings.json")).ok()
    }

    fn modules(&self) -> u16 {
        let mut request = Request::new("GET", "/api/modules", Vec::new(), Box::new(std::io::empty())).unwrap();
        self.workspace.handle(&mut request).status
    }

    fn calls(&self) -> Vec<&'static str> {
        self.host.calls.lock().clone()
    }
}

impl Drop for Case {
    fn drop(&mut self) {
        let _ = self.workspace.close();
        self.workspace.release();
    }
}

#[test]
fn settings_change_only_after_the_new_library_opened() {
    let case = Case::opened();
    let first = case.workspace.current().unwrap();
    let next = case.folder("next");
    assert_eq!(case.workspace.switch_to(&next, false), Ok(true));
    assert!(!Arc::ptr_eq(&first, &case.workspace.current().unwrap()));
    assert_eq!(case.workspace.location(), Location { data_dir: next, configured: true });
    assert!(case.settings().unwrap().contains("next"));
    assert_eq!(case.modules(), 200);
}

#[test]
fn a_library_that_does_not_open_leaves_the_old_one_in_use() {
    let case = Case::opened();
    let before = case.workspace.location();
    let broken = case.folder("broken");
    std::fs::write(broken.join(DATABASE_FILE), "这不是数据库").unwrap();
    assert_eq!(case.workspace.switch_to(&broken, false), Err("数据库文件损坏".into()));
    assert_eq!(case.workspace.location(), before);
    assert_eq!(case.settings(), None);
    assert_eq!(case.modules(), 200);
    assert_eq!(case.calls(), ["resume"]);
}

#[test]
fn unsaved_edits_keep_the_current_library() {
    let case = Case::opened();
    let first = case.workspace.current().unwrap();
    case.host.unsaved.store(true, Ordering::SeqCst);
    let next = case.folder("next");
    assert_eq!(case.workspace.switch_to(&next, false), Err("请先处理未保存的更改，工作区没有切换。".into()));
    assert!(Arc::ptr_eq(&first, &case.workspace.current().unwrap()));
    // 目标目录的锁已经放开，处理完更改就能切换。
    case.host.unsaved.store(false, Ordering::SeqCst);
    assert_eq!(case.workspace.switch_to(&next, false), Ok(true));
}

#[test]
fn losing_both_libraries_enters_recovery_and_another_folder_recovers() {
    let case = Case::opened();
    case.host.denied.store(true, Ordering::SeqCst);
    assert_eq!(case.workspace.switch_to(&case.folder("next"), false), Err("没有目录读写权限".into()));
    assert_eq!(case.calls(), ["lost"]);
    assert!(case.workspace.in_recovery() && case.workspace.current().is_none());
    assert_eq!(case.workspace.location(), Location::default());
    assert_eq!(case.modules(), 503);

    case.host.denied.store(false, Ordering::SeqCst);
    let empty = case.folder("empty");
    let PickResult::Rejected { message } = case.workspace.open_instead(&empty, true) else { panic!("空目录不算已有资料库") };
    assert!(message.contains("不包含已有工作台数据库"));
    assert_eq!(case.workspace.open_instead(&empty, false), PickResult::Switched { data_dir: empty });
    assert!(case.workspace.is_ready());
}

#[test]
fn moving_a_library_copies_it_and_keeps_the_original() {
    let case = Case::opened();
    let old = case.workspace.location().data_dir;
    let next = case.folder("next");
    assert_eq!(case.workspace.switch_to(&old, true), Err("目标目录与当前数据目录相同".into()));
    assert_eq!(case.workspace.switch_to(&next, true), Ok(true));
    assert!(old.join(DATABASE_FILE).is_file() && next.join(DATABASE_FILE).is_file());
    assert_eq!(case.modules(), 200);
}

#[test]
fn work_queued_for_the_old_library_is_dropped_after_a_switch() {
    let case = Case::opened();
    let next = case.folder("queued");
    let (started, wait) = mpsc::channel();
    std::thread::scope(|scope| {
        let workspace = &case.workspace;
        let switching = scope.spawn(move || {
            workspace.enqueue(|| {
                started.send(()).unwrap();
                std::thread::sleep(Duration::from_millis(50));
                workspace.switch_to(&next, false)
            })
        });
        wait.recv().unwrap();
        assert!(matches!(workspace.enqueue_current(|_| ()), Ok(None)));
        assert_eq!(switching.join().unwrap().unwrap(), Ok(true));
    });
    assert!(matches!(case.workspace.enqueue_current(|_| "done"), Ok(Some("done"))));
    case.host.quitting.store(true, Ordering::SeqCst);
    assert!(case.workspace.enqueue(|| ()).is_err());
}

#[test]
fn startup_state_keeps_the_shape_the_page_reads() {
    let text = |startup| workbench_core::js::to_json(&startup);
    let ready = text(Case::opened().workspace.startup().unwrap());
    assert!(ready.starts_with("{\"mode\":\"ready\",\"dataDir\":") && ready.contains("\"configured\":false,\"workspaceId\":"), "{ready}");
    assert!(ready.ends_with("\"directoryOwnership\":\"empty\"}"), "{ready}");

    let other = Case::new();
    std::fs::write(other.root.join("user/desktop-settings.json"), "{").unwrap();
    let recovery = text(other.workspace.open());
    assert!(recovery.starts_with("{\"mode\":\"recovery\",\"reason\":\"corrupt-settings\",\"title\":\"数据目录设置损坏\""), "{recovery}");
    assert!(recovery.contains("\"configuredPath\":null,\"pointerPreserved\":true,\"logPath\":"), "{recovery}");
    assert!(!recovery.contains("lockHolder"), "{recovery}");
    assert_eq!(other.settings().unwrap(), "{");
}
