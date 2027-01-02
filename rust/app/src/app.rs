//! 应用本身：启动、退出，以及窗口发来的每一类请求交给谁。

use crate::bounds::Bounds;
use crate::links::{AssistantLink, BackupLink, Backups, Parts};
use crate::paths::{AppPaths, is_test_variable};
use crate::rehearsal;
use crate::shell::{EditorLink, Host, Mode, Ui};
use parking_lot::Mutex;
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;
use workbench_core::Result;
use workbench_core::http::{Request, Response};
use workbench_core::js::Value;
use workbench_core::runtime::mirror::MirrorStatus;
use workbench_desktop::assistant::{Assistant, AssistantDirs};
use workbench_desktop::backups::BackupService;
use workbench_desktop::diagnostics::{Diagnostics, Phase, Status};
use workbench_desktop::editor::{EditorHandshake, NOTICE_TIMEOUT, PageId, SAVE_TIMEOUT, Saved};
use workbench_desktop::html::api::{self as html_api, WorkspaceControl, WorkspaceStatus};
use workbench_desktop::html::protocol::{BlockReason, BlockedTracker, serve};
use workbench_desktop::html::registry::HtmlRegistry;
use workbench_desktop::kaoyan::{KaoyanService, KaoyanSetup};
use workbench_desktop::window_state::{WindowState, WorkArea};
use workbench_desktop::workspace::{Active, Paths, Startup, UNAVAILABLE, Workspace, WorkspaceHost, ownership_name};

const VERSION: &str = env!("CARGO_PKG_VERSION");
const FIRST_BACKUP_CHECK: Duration = Duration::from_secs(60);

pub fn show_error(message: &str) {
    rfd::MessageDialog::new().set_level(rfd::MessageLevel::Error).set_title("工作台启动失败").set_description(message).show();
}

#[derive(Clone)]
pub struct App {
    pub parts: Arc<Parts>,
    pub workspace: Arc<Workspace<Parts>>,
    pub backups: Arc<Backups>,
    pub assistant: Arc<Assistant<AssistantLink>>,
    pub user_data: PathBuf,
    bounds: Arc<Bounds>,
    restart_noted: Arc<AtomicBool>,
}

impl App {
    pub fn new(paths: &AppPaths, user_data: &Path, ui: Ui) -> std::result::Result<Self, String> {
        let home = dirs::home_dir().ok_or("找不到当前用户的主目录。")?;
        let env = || std::env::vars_os().filter(|(name, _)| !(paths.packaged && is_test_variable(name)));
        let test_delay = std::env::var("WORKBENCH_TEST_BACKUP_DELAY_MS").ok().filter(|_| !paths.packaged);
        let first_check = test_delay.and_then(|ms| ms.parse().ok()).filter(|&ms| ms > 0).map_or(FIRST_BACKUP_CHECK, Duration::from_millis);
        let diagnostics = Arc::new(Diagnostics::new(user_data, VERSION));
        let kaoyan_setup = Arc::new(KaoyanSetup::new(paths.bridge_script.clone(), env().collect()));
        let locations =
            || Paths { user_data_dir: user_data.to_owned(), assets_dir: paths.assets.clone(), migrations_dir: paths.migrations.clone() };

        let backups: Arc<Backups> = Arc::new_cyclic(|backups| {
            let parts = Arc::new(Parts {
                editor: EditorHandshake::new(Box::new(EditorLink(ui.clone())), NOTICE_TIMEOUT, SAVE_TIMEOUT),
                ui,
                html: HtmlRegistry::default(),
                blocked: BlockedTracker::default(),
                kaoyan: KaoyanService::new((*kaoyan_setup).clone()),
                kaoyan_setup,
                diagnostics: Arc::clone(&diagnostics),
                quitting: AtomicBool::new(false),
                backups: backups.clone(),
                first_check,
            });
            let workspace = Arc::new(Workspace::new(Arc::clone(&parts), locations(), VERSION, Arc::clone(&diagnostics)));
            BackupService::new(BackupLink { workspace, parts, paths: locations() }, user_data, VERSION)
        });
        let assistant_dirs = AssistantDirs {
            user_data: user_data.to_owned(),
            documents: dirs::document_dir().unwrap_or_else(|| home.join("Documents")),
            home,
            app: paths.program_dir.clone(),
            mcp_program: paths.program_dir.join(format!("workbench-mcp{}", std::env::consts::EXE_SUFFIX)),
            env: env().filter_map(|(name, value)| Some((name.into_string().ok()?, value.into_string().ok()?))).collect(),
        };
        let link = AssistantLink { backups: Arc::clone(&backups), clipboard: Mutex::default() };
        Ok(Self {
            parts: Arc::clone(&backups.host().parts),
            workspace: Arc::clone(&backups.host().workspace),
            assistant: Assistant::new(link, assistant_dirs, VERSION),
            backups,
            user_data: user_data.to_owned(),
            bounds: Arc::new(Bounds::load(user_data.to_owned(), diagnostics)),
            restart_noted: Arc::default(),
        })
    }

    pub fn into_host(self) -> Arc<dyn Host> {
        Arc::new(self)
    }

    /// 在后台打开工作区，好了再显示窗口。
    pub fn start(&self) {
        let app = self.clone();
        std::thread::spawn(move || {
            let opened = catch_unwind(AssertUnwindSafe(|| {
                app.workspace.in_turn(|| {
                    app.workspace.open();
                    if app.workspace.current().is_some() {
                        app.assistant.resume();
                    }
                });
            }));
            if opened.is_err() {
                app.parts.diagnostics.record(Phase::Startup, Status::Failed, Some("UNKNOWN"), None);
                show_error("请检查磁盘和目录后重试。程序将关闭并释放工作区锁。");
                app.quit();
            }
            app.parts.ui.reveal();
        });
    }

    /// 又启动了一份。正在退出时返回 false，让后来的那份等着接手。
    pub fn wake(&self) -> bool {
        if self.quitting() {
            if !self.restart_noted.swap(true, Ordering::SeqCst) {
                self.parts.diagnostics.record(Phase::Restart, Status::Scheduled, None, None);
            }
            return false;
        }
        self.parts.ui.reveal();
        true
    }

    /// 先存完编辑内容，再依次停后台任务、关库、释放目录锁。返回 false 表示用户还有没处理的更改。
    fn shut_down(&self) -> bool {
        self.workspace.settled();
        if self.parts.editor.save() == Saved::No {
            return false;
        }
        self.assistant.stop();
        self.backups.stop();
        self.bounds.flush();
        if let Err(error) = self.workspace.close() {
            self.parts.diagnostics.failure(Phase::Close, &error);
        }
        self.backups.settled();
        self.workspace.release();
        true
    }

    /// 写操作在解析请求体前排队，避免旧窗口的写操作落在切换后的新库。
    fn in_workspace(&self, run: impl FnOnce() -> Response) -> Response {
        match self.workspace.enqueue_current(|_: &Active| run()) {
            Ok(Some(response)) => response,
            Ok(None) => Response::new(409, "text/plain;charset=UTF-8", "Workspace changed"),
            Err(error) => error.into(),
        }
    }

    fn html_api(&self, request: &mut Request) -> Response {
        html_api::handle(request, &self.parts.html, &self.parts.blocked, self).unwrap_or_else(|error| {
            let advice = self.parts.diagnostics.failure(Phase::HtmlRegistry, &error);
            Response::error(500, "WRITE_FAILED", &format!("网页登记未保存。{advice}"))
        })
    }

    fn running(&self) -> Result<Arc<Active>> {
        self.workspace.current().ok_or_else(|| workbench_core::AppError::internal(UNAVAILABLE))
    }
}

impl WorkspaceControl for App {
    fn status(&self) -> Option<WorkspaceStatus> {
        let active = self.workspace.current()?;
        let location = self.workspace.location();
        Some(WorkspaceStatus {
            data_dir: location.data_dir.to_string_lossy().into_owned(),
            configured: location.configured,
            workspace_id: active.runtime.workspace_id().to_owned(),
            directory_ownership: ownership_name(active.runtime.directory_ownership()).to_owned(),
            mirror: active.runtime.mirror_status(),
        })
    }
    fn rebuild_mirror(&self) -> Result<Option<MirrorStatus>> {
        self.running()?.runtime.rebuild_mirror()
    }
    fn switch_mirror_dir(&self, name: &str) -> Result<Option<MirrorStatus>> {
        self.running()?.runtime.switch_mirror_dir(name).map(Some)
    }
}

impl Host for App {
    fn api(&self, request: &mut Request) -> Response {
        self.workspace.handle(request)
    }

    fn desktop_api(&self, request: &mut Request) -> Response {
        let kaoyan = request.path().starts_with("/api/kaoyan");
        if self.workspace.current().is_none() {
            // 恢复模式下只回答工作区状态。
            return if request.path() == "/api/desktop/workspace/status" { self.html_api(request) } else { self.workspace.handle(request) };
        }
        if kaoyan {
            self.in_workspace(|| self.parts.kaoyan.handle(request))
        } else if request.method == "GET" {
            self.html_api(request)
        } else {
            self.in_workspace(|| self.html_api(request))
        }
    }

    fn stand(&self, _id: &str, request: &mut Request) -> Response {
        serve(request, |id| self.workspace.current().and_then(|_| self.parts.html.get(id)), &self.parts.blocked)
    }

    fn stand_blocked(&self, id: &str, target: &str) {
        if self.has_stand(id) {
            self.parts.blocked.record(id, target, BlockReason::ExternalNetwork, None);
        }
    }

    fn has_stand(&self, id: &str) -> bool {
        self.workspace.current().is_some() && self.parts.html.get(id).is_some()
    }

    fn page_of(&self, token: &str) -> Option<PageId> {
        self.parts.ui.page_of(token)
    }

    fn call(&self, page: PageId, name: &str, args: &[Value]) -> std::result::Result<String, String> {
        self.answer(page, name, args)
    }

    fn page_gone(&self, page: PageId) {
        self.parts.editor.forget(page);
    }

    fn mode(&self) -> Option<Mode> {
        self.workspace.startup().map(|startup| match startup {
            Startup::Ready { .. } => Mode::Ready,
            Startup::Recovery(_) => Mode::Recovery,
        })
    }

    fn quitting(&self) -> bool {
        self.parts.quitting()
    }

    fn quit(&self) {
        if self.parts.quitting.swap(true, Ordering::SeqCst) {
            return;
        }
        let app = self.clone();
        std::thread::spawn(move || {
            // 收尾出错也要退出，否则窗口关不掉。
            if catch_unwind(AssertUnwindSafe(|| app.shut_down())).unwrap_or(true) {
                app.parts.ui.exit();
            } else {
                app.parts.quitting.store(false, Ordering::SeqCst);
            }
        });
    }

    fn bounds(&self, areas: &[WorkArea]) -> WindowState {
        self.bounds.fit(areas)
    }

    fn bounds_changed(&self, state: WindowState) {
        self.bounds.changed(state);
    }

    fn open_external(&self, url: &str) {
        if std::env::var_os("WORKBENCH_DISABLE_EXTERNAL_OPEN").is_none_or(|value| value != "1") {
            // 没有默认浏览器时没什么可做的。
            let _ = rehearsal::open(url);
        }
    }
}
