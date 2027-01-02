//! 页面能调用的全部桌面能力。这里只管选择框、参数校验和窗口，工作区怎么更换由 `Workspace` 决定。

use crate::app::App;
use crate::shell::{Host, Zoom};
use serde::Serialize;
use std::path::{Path, PathBuf};
use workbench_core::js::{Object, Value, to_json};
use workbench_core::runtime::externals::BackupKind;
use workbench_desktop::backups::{ActionResult, ExternalKind};
use workbench_desktop::data_dir::validate_data_dir;
use workbench_desktop::diagnostics::Phase;
use workbench_desktop::editor::{PageId, Saved};
use workbench_desktop::kaoyan::{BridgeOptions, BridgeResult, KaoyanBridge, Method, SaveKaoyanConfigResult, validate_config};
use workbench_desktop::workspace::{Location, PickResult, RECENT_LINES, Startup, UNAVAILABLE};

/// JSON 文本，或给用户看的原因。
type Answer = Result<String, String>;

macro_rules! calls {
    ($($variant:ident = $name:literal),+ $(,)?) => {
        /// 和 `packages/desktop-contract/src/bridge.ts` 的 `DesktopCalls` 一一对应。
        #[derive(Clone, Copy)]
        pub enum Call { $($variant),+ }

        impl Call {
            pub const NAMES: &[&str] = &[$($name),+];

            fn parse(name: &str) -> Option<Self> {
                match name { $($name => Some(Self::$variant),)+ _ => None }
            }
        }
    };
}

calls! {
    QuickSetup = "quickSetup",
    AgentAccess = "agentAccess",
    ReadDiagnostics = "readDiagnostics",
    GetStartupState = "getStartupState",
    RecoveryRetry = "recoveryRetry",
    RecoveryRelocate = "recoveryRelocate",
    RecoveryCreateNew = "recoveryCreateNew",
    RecoveryOpenLogDir = "recoveryOpenLogDir",
    GetBackupStatus = "getBackupStatus",
    CreateBackup = "createBackup",
    PickBackupDir = "pickBackupDir",
    OpenBackupDir = "openBackupDir",
    RestoreBackup = "restoreBackup",
    OpenRestored = "openRestored",
    ConfirmRestoredExternal = "confirmRestoredExternal",
    GetDataDir = "getDataDir",
    ConfirmDefaultDataDir = "confirmDefaultDataDir",
    PickDataDir = "pickDataDir",
    PickHtmlFile = "pickHtmlFile",
    PickHtmlAssetFiles = "pickHtmlAssetFiles",
    PickHtmlDirectory = "pickHtmlDirectory",
    RevealHtmlEntry = "revealHtmlEntry",
    PickKaoyanProfile = "pickKaoyanProfile",
    PickKaoyanSkillsRoot = "pickKaoyanSkillsRoot",
    PickKaoyanPython = "pickKaoyanPython",
    GetKaoyanConfig = "getKaoyanConfig",
    PreviewKaoyanConfig = "previewKaoyanConfig",
    SaveKaoyanConfig = "saveKaoyanConfig",
    ClearKaoyanConfig = "clearKaoyanConfig",
}

fn json<T: Serialize + ?Sized>(value: &T) -> Answer {
    Ok(to_json(value))
}

fn message(error: impl ToString) -> String {
    error.to_string()
}

fn fields<const N: usize>(fields: [(&'static str, Value); N]) -> Answer {
    json(&Object::from_iter(fields))
}

fn text(path: &Path) -> Value {
    Value::String(path.to_string_lossy().into_owned())
}

fn cancelled() -> Answer {
    fields([("status", "cancelled".into())])
}

fn rejected(message: &str) -> Answer {
    fields([("status", "rejected".into()), ("message", message.into())])
}

fn picked(path: Option<PathBuf>) -> Answer {
    path.map_or_else(cancelled, |path| fields([("status", "picked".into()), ("path", text(&path))]))
}

fn flag(options: Option<&Value>, key: &str) -> bool {
    options.and_then(|options| options.get(key)).and_then(Value::as_bool) == Some(true)
}

impl App {
    pub fn answer(&self, page: PageId, name: &str, args: &[Value]) -> Answer {
        const DONE: &str = "null";
        match name {
            "saveReady" => self.parts.editor.ready(page),
            "saveNoticed" => self.parts.editor.noticed(page, args.first().and_then(Value::as_str).unwrap_or_default()),
            "saveResult" => {
                if let [nonce, ok] = args {
                    self.parts.editor.result(page, nonce.as_str().unwrap_or_default(), ok.as_bool() == Some(true));
                }
            }
            "reload" => self.reload(),
            "fullscreen" => self.parts.ui.toggle_fullscreen(page),
            "zoomReset" => self.parts.ui.zoom(page, Zoom::Reset),
            "zoomIn" => self.parts.ui.zoom(page, Zoom::In),
            "zoomOut" => self.parts.ui.zoom(page, Zoom::Out),
            _ => return self.desktop_call(page, Call::parse(name).ok_or("Unknown call")?, args),
        }
        Ok(DONE.into())
    }

    /// 先保存再重新载入，用户的更改没处理完就不动。
    fn reload(&self) {
        // 正在退出时不用刷新。
        let _ = self.workspace.enqueue(|| {
            if self.parts.editor.save() == Saved::Yes {
                self.parts.ui.reload();
            }
        });
    }

    fn desktop_call(&self, page: PageId, call: Call, args: &[Value]) -> Answer {
        let first = args.first();
        let dialog = || self.parts.ui.file_dialog(page);
        match call {
            Call::QuickSetup => {
                self.require_main(page)?;
                json(&self.assistant.setup())
            }
            Call::AgentAccess => {
                self.require_main(page)?;
                let action = first.and_then(Value::as_str).unwrap_or_default();
                let state = self.workspace.enqueue_current(|_| self.assistant.access(action)).map_err(message)?;
                json(&state.ok_or(UNAVAILABLE)?.map_err(message)?)
            }
            Call::ReadDiagnostics => json(&self.parts.diagnostics.recent(RECENT_LINES).lines),

            Call::GetStartupState => {
                self.workspace.settled();
                json(&self.workspace.startup().map(|startup| match startup {
                    Startup::Recovery(mut recovery) => {
                        recovery.recent_log_lines = self.parts.diagnostics.recent(RECENT_LINES).lines;
                        Startup::Recovery(recovery)
                    }
                    ready => ready,
                }))
            }
            Call::RecoveryRetry => self.queued(|| {
                let state = match self.workspace.startup() {
                    Some(ready @ Startup::Ready { .. }) => ready,
                    _ => {
                        let state = self.workspace.open();
                        if self.workspace.is_ready() {
                            self.parts.ui.leave_recovery();
                        }
                        state
                    }
                };
                let status = if matches!(state, Startup::Ready { .. }) { "ready" } else { "recovery" };
                Ok(format!("{{\"status\":\"{status}\",\"state\":{}}}", to_json(&state)))
            }),
            Call::RecoveryRelocate => self.queued(|| self.pick_instead(page, false)),
            Call::RecoveryCreateNew if !flag(first, "confirmed") => rejected("请先确认创建或切换新目录"),
            Call::RecoveryCreateNew => self.queued(|| self.pick_instead(page, true)),
            Call::RecoveryOpenLogDir => {
                std::fs::create_dir_all(&self.user_data).map_err(message)?;
                let log = self.parts.diagnostics.log_path();
                // 打不开文件管理器时，页面上仍有日志位置。
                let _ = opener::reveal(if log.exists() { &log } else { &self.user_data });
                fields([("ok", true.into()), ("logPath", text(&log))])
            }

            Call::GetBackupStatus => json(&self.backups.status()),
            Call::CreateBackup => json(&self.backups.create(BackupKind::Manual, None)),
            Call::PickBackupDir => self.pick_folder(page, "选择备份位置").map_or_else(cancelled, |dir| json(&self.backups.set_root(&dir))),
            Call::OpenBackupDir => {
                let root = self.backups.root();
                if root.is_dir() && opener::open(&root).is_ok() {
                    json(&ActionResult::Done)
                } else {
                    rejected("备份位置还不存在或暂时无法打开")
                }
            }
            Call::RestoreBackup => {
                let source = match first.and_then(Value::as_str) {
                    Some(id) => match self.backups.find_backup(id).map_err(message)? {
                        Some(source) => source,
                        None => return rejected("这份备份已不存在"),
                    },
                    None => match self.pick_folder(page, "选择一份备份（包含 manifest.json 的文件夹）") {
                        Some(source) => source,
                        None => return cancelled(),
                    },
                };
                let target = self.pick_folder(page, "选择用于恢复的空文件夹");
                target.map_or_else(cancelled, |target| json(&self.backups.restore(&source, &target)))
            }
            Call::OpenRestored => self.queued(|| {
                let Some(dir) = self.backups.restored_dir().and_then(|dir| validate_data_dir(&dir.to_string_lossy())) else {
                    return rejected("恢复目录已不可用");
                };
                if self.workspace.in_recovery() {
                    return self.open_instead(&dir, false);
                }
                self.switch_to(page, &dir, false).map_or_else(|message| rejected(&message), switched)
            }),
            Call::ConfirmRestoredExternal => {
                let kind = match first.and_then(Value::as_str) {
                    Some("html") => Some(ExternalKind::Html),
                    Some("kaoyan") => Some(ExternalKind::Kaoyan),
                    _ => None,
                };
                match (kind, args.get(1).and_then(Value::as_bool)) {
                    (Some(kind), Some(enable)) => json(&self.backups.confirm_external(kind, enable)),
                    _ => rejected("无效的外部资料设置"),
                }
            }

            Call::GetDataDir => json(&self.workspace.location()),
            Call::ConfirmDefaultDataDir => self.queued(|| json(&self.switch_to(page, &self.user_data, false)?)),
            Call::PickDataDir => {
                let migrate = flag(first, "migrate");
                let Some(chosen) = dialog().pick_folder() else { return cancelled() };
                let Some(valid) = validate_data_dir(&chosen.to_string_lossy()) else {
                    return rejected("所选位置不是可用的目录");
                };
                let moved = self.workspace.enqueue(|| self.switch_to(page, &valid, migrate)).map_err(message).and_then(|moved| moved);
                moved.map_or_else(|message| rejected(&message), switched)
            }

            Call::PickHtmlFile => picked(dialog().add_filter("HTML 文件", &["html", "htm"]).pick_file()),
            Call::PickHtmlAssetFiles => dialog().pick_files().map_or_else(cancelled, |paths| {
                fields([("status", "picked".into()), ("paths", Value::Array(paths.iter().map(|path| text(path)).collect()))])
            }),
            Call::PickHtmlDirectory | Call::PickKaoyanSkillsRoot => picked(dialog().pick_folder()),
            Call::RevealHtmlEntry => match first.and_then(Value::as_str).and_then(|id| self.parts.html.get(id)) {
                Some(entry) => {
                    // 文件已经不在时，页面自己会显示失效。
                    let _ = opener::reveal(&entry.path);
                    fields([("status", "revealed".into()), ("path", entry.path.into())])
                }
                None => fields([("status", "not-found".into())]),
            },

            Call::PickKaoyanProfile => picked(dialog().add_filter("profile.json", &["json"]).pick_file()),
            Call::PickKaoyanPython if cfg!(windows) => {
                picked(dialog().add_filter("Python", &["exe"]).add_filter("All Files", &["*"]).pick_file())
            }
            Call::PickKaoyanPython => picked(dialog().pick_file()),
            Call::GetKaoyanConfig => json(&self.parts.kaoyan.config_state()),
            Call::PreviewKaoyanConfig => self.queued(|| self.preview_kaoyan(first.unwrap_or(&Value::Null))),
            // 保存即用户确认：校验通过后写入当前数据目录，并结束旧桥，下次请求按新配置启动。
            Call::SaveKaoyanConfig => {
                let input = first.unwrap_or(&Value::Null);
                let saved = self.workspace.enqueue_current(|_| {
                    self.parts.kaoyan.save_config(input).unwrap_or_else(|error| SaveKaoyanConfigResult::Rejected {
                        message: format!("考研配置未保存。{}", self.parts.diagnostics.failure(Phase::KaoyanConfig, &error)),
                    })
                });
                saved.map_err(message)?.map_or_else(|| rejected(UNAVAILABLE), |saved| json(&saved))
            }
            Call::ClearKaoyanConfig => {
                let cleared = self.workspace.enqueue_current(|_| self.parts.kaoyan.clear_config()).map_err(message)?;
                cleared
                    .ok_or(UNAVAILABLE)?
                    .map_err(|error| format!("未清除考研配置。{}", self.parts.diagnostics.failure(Phase::KaoyanConfig, &error)))?;
                fields([("status", "cleared".into())])
            }
        }
    }

    fn queued(&self, task: impl FnOnce() -> Answer) -> Answer {
        self.workspace.enqueue(task).map_err(message)?
    }

    /// 快速设置和 Agent 授权只能从主窗口发起，恢复窗口不行。
    fn require_main(&self, page: PageId) -> Result<(), String> {
        if self.parts.ui.is_main(page) { Ok(()) } else { Err("Forbidden sender".into()) }
    }

    fn pick_folder(&self, page: PageId, title: &str) -> Option<PathBuf> {
        self.parts.ui.file_dialog(page).set_title(title).pick_folder().filter(|_| !self.quitting())
    }

    fn open_instead(&self, dir: &Path, existing: bool) -> Answer {
        let result = self.workspace.open_instead(dir, existing);
        if matches!(result, PickResult::Switched { .. }) {
            self.parts.ui.leave_recovery();
        }
        json(&result)
    }

    fn pick_instead(&self, page: PageId, create: bool) -> Answer {
        if !self.workspace.in_recovery() {
            return rejected("当前不在恢复模式");
        }
        let Some(chosen) = self.parts.ui.file_dialog(page).pick_folder().filter(|_| !self.quitting()) else { return cancelled() };
        match validate_data_dir(&chosen.to_string_lossy()) {
            Some(valid) => self.open_instead(&valid, !create),
            None => rejected("所选位置不是可用的目录"),
        }
    }

    /// 换好后让发起的窗口从头载入，页面里不留旧工作区的内容。
    fn switch_to(&self, page: PageId, dir: &Path, migrate: bool) -> Result<Location, String> {
        if self.workspace.switch_to(dir, migrate)? {
            self.parts.ui.load_entry(page);
        }
        Ok(self.workspace.location())
    }

    fn preview_kaoyan(&self, input: &Value) -> Answer {
        let problem = |message: &str| fields([("message", message.into())]);
        if self.workspace.current().is_none() {
            return problem(UNAVAILABLE);
        }
        let config = match validate_config(input) {
            Ok(config) => config,
            Err(message) => return problem(&message),
        };
        let bridge = KaoyanBridge::new(self.parts.kaoyan_setup.clone());
        let result = bridge.request(Method::Inspect, &config, &BridgeOptions::default());
        bridge.close();
        match result {
            BridgeResult::Ok(snapshot) => fields([("paths", snapshot.workspace.get("paths").cloned().unwrap_or(Value::Null))]),
            BridgeResult::PythonMissing(message) | BridgeResult::Error(message) => problem(&message),
        }
    }
}

fn switched(location: Location) -> Answer {
    json(&PickResult::Switched { data_dir: location.data_dir })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_calls_match_the_page_contract() {
        let contract = include_str!("../../../packages/desktop-contract/src/bridge.ts");
        let table = contract.split_once("const CALLS").unwrap().1.split_once("};").unwrap().0;
        let names: Vec<_> = table.lines().filter_map(|line| line.trim().strip_suffix(": true,")).collect();
        assert_eq!(names, Call::NAMES);
        assert!(Call::NAMES.iter().all(|name| Call::parse(name).is_some()));
    }
}
