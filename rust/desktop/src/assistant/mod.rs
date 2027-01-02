//! 外部助手通道、命令配置和快速设置。

pub mod channel;
pub mod codex;
pub mod quick_setup;

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use workbench_core::Result;
use workbench_core::js::{self, Object, Value};
use workbench_core::runtime::backup::BackupState;
use workbench_core::runtime::externals::BackupKind;
use workbench_core::runtime::mirror::MirrorStatus;

use crate::backups::{ActiveWorkspace, BackupHost, BackupService, BackupStatus, ExternalKind, Location};
use crate::diagnostics::Diagnostics;
use channel::{Channel, Handler, Scope, SuggestedPaths, Tool};
use codex::{McpCommand, update_codex};
use quick_setup::{Kaoyan, KaoyanProbe, Locations, connect_kaoyan};

const GRANT_FILE: &str = "agent-access.json";

const PROMPT: &str = concat!(
    "请调用 learning_workbench 的 workbench_setup 配置学习工作台，再用 workbench_status 核对。保留现有资料库、备份和考研配置。\n",
    "若缺少考研环境，请先询问我是否需要，再协助准备 Python 3.10+ 和官方 https://github.com/duongxuanyen680-bit/kaoyan-skills（用户主目录下的 kaoyan-skills）。\n",
    "优先查找已有个人题库，必要时向 workbench_setup 同时提供 profilePath 和 skillsRoot。没有题库时先向我确认科目，再用官方 init_workspace.py 在用户主目录的 my-kaoyan-data 新建。不要覆盖已有文件或更改已有默认题库。\n",
    "准备好后再调用 workbench_setup。不要上传资料、启用写回或恢复备份。",
);

fn failure(message: &str) -> Object {
    Object::from_iter([("error", message)])
}

/// 需要本人在桌面回答的确认框。默认按钮和关闭窗口都算 `decline`。
pub struct Question {
    pub title: &'static str,
    pub message: String,
    pub detail: String,
    pub accept: &'static str,
    pub decline: &'static str,
}

pub type Workspace<H> = <<H as AssistantHost>::Backups as BackupHost>::Workspace;

/// 切换队列和备份走 `backups().host()`。
pub trait AssistantHost: Send + Sync + 'static {
    type Backups: BackupHost;

    fn backups(&self) -> &BackupService<Self::Backups>;
    /// 助手可以使用的资料库。还没确认位置的默认库不算。
    fn active(&self) -> Option<Arc<Workspace<Self>>>;
    fn kaoyan(&self) -> &dyn Kaoyan;
    fn mirror_status(&self, workspace: &Workspace<Self>) -> Option<MirrorStatus>;
    /// 没有窗口时返回 false。
    fn confirm(&self, question: &Question) -> bool;
    fn copy(&self, text: &str) -> Result<()>;
    /// 通知页面，没有窗口时什么都不做。
    fn setup_changed(&self, report: &Object);
}

pub struct AssistantDirs {
    pub user_data: PathBuf,
    pub home: PathBuf,
    pub documents: PathBuf,
    /// 应用程序所在目录。
    pub app: PathBuf,
    /// 随应用安装的 `workbench-mcp`。
    pub mcp_program: PathBuf,
    /// 启动时的环境变量，用来找 Codex 和考研资料。
    pub env: HashMap<String, String>,
}

/// 页面契约里的 `AgentState`。
#[derive(Debug, Serialize)]
pub struct AgentState {
    pub enabled: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub message: Option<&'static str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<&'static str>,
}

pub struct Assistant<H: AssistantHost> {
    host: H,
    dirs: AssistantDirs,
    diagnostics: Diagnostics,
    command: McpCommand,
    codex_file: PathBuf,
    channel: Channel,
    setting_up: AtomicBool,
}

impl<H: AssistantHost> Assistant<H> {
    pub fn new(host: H, dirs: AssistantDirs, app_version: &str) -> Arc<Self> {
        let grant = dirs.user_data.join(GRANT_FILE);
        let codex_home = dirs.env.get("CODEX_HOME").filter(|home| !home.is_empty());
        Arc::new(Self {
            host,
            diagnostics: Diagnostics::new(&dirs.user_data, app_version),
            command: McpCommand::new(&dirs.mcp_program, &grant),
            codex_file: codex_home.map_or_else(|| dirs.home.join(".codex"), PathBuf::from).join("config.toml"),
            channel: Channel::new(grant),
            setting_up: AtomicBool::new(false),
            dirs,
        })
    }

    fn enabled(&self) -> bool {
        self.channel.enabled(self.scope().as_ref())
    }

    /// 页面上「连接 AI 助手」的动作。复制指令时剪贴板失败按错误返回。
    pub fn access(self: &Arc<Self>, action: &str) -> Result<AgentState> {
        let state = |message, error| AgentState { enabled: self.enabled(), message, error };
        let done = |message| state(Some(message), None);
        let failed = |error| state(None, Some(error));
        Ok(match action {
            "status" => state(None, None),
            "prompt" => {
                self.host.copy(PROMPT)?;
                done("已复制配置指令。把它发给已接入工作台的 AI 助手。")
            }
            "disable" => {
                if self.channel.disable().is_err() {
                    return Ok(failed("连接已断开，但本地授权文件没能删除。检查文件夹权限后重试。"));
                }
                match update_codex(&self.codex_file, &self.command, true) {
                    Ok(()) => done("已关闭 MCP。如果曾把配置粘贴到其他软件，需要自己删除。"),
                    Err(_) => done("已关闭 MCP，但没能自动改写 Codex 配置。打开 config.toml 手动删掉 learning_workbench。"),
                }
            }
            "codex" | "copy" => {
                let was_enabled = self.enabled();
                let copy = action == "copy";
                let result = self.channel.enable(self.clone()).and_then(|()| {
                    if copy {
                        let servers = Object::from_iter([("learning_workbench", self.command.to_value())]);
                        self.host.copy(&js::to_json_pretty(&Object::from_iter([("mcpServers", servers)])))
                    } else {
                        update_codex(&self.codex_file, &self.command, false)
                    }
                });
                match result {
                    Ok(()) if copy => done("已开启并复制本机 MCP 配置。粘贴到其他 AI 软件的 MCP 设置里，保留原有项即可。"),
                    Ok(()) => done("已写入 Codex 的配置文件，接着做第 2 步。"),
                    Err(_) => {
                        if !was_enabled && self.enabled() {
                            self.channel.disable()?;
                        }
                        failed(if copy {
                            "没能开启 MCP。检查当前资料库权限和剪贴板后重试。"
                        } else {
                            "没能写入 Codex 配置。检查 config.toml 是否格式有误、只读，或已有自定义的 learning_workbench 项，也可以改用「开启并复制 MCP 配置」。"
                        })
                    }
                }
            }
            _ => failed("未知操作"),
        })
    }

    /// 页面上的一键配置。返回 `SetupReport`，或只含 `error`。
    pub fn setup(&self) -> Object {
        self.run(Tool::Setup, false, None)
    }

    /// 启动和切换资料库后调用。没有授权文件是常态。
    pub fn resume(self: &Arc<Self>) {
        let _ = self.channel.resume(self.clone());
    }

    pub fn stop(&self) {
        self.channel.stop();
    }

    fn run(&self, tool: Tool, from_agent: bool, paths: Option<SuggestedPaths>) -> Object {
        let changed = || failure("当前资料库或连接状态已变化，重新检查后再试。");
        let workspaces = self.host.backups().host();
        let Some(active) = self.host.active() else { return changed() };
        let valid = || self.host.active().is_some_and(|now| Arc::ptr_eq(&now, &active)) && (!from_agent || self.enabled());
        if !valid() {
            return changed();
        }
        let setup = tool == Tool::Setup;
        if setup && self.setting_up.swap(true, Ordering::SeqCst) {
            return failure("正在配置中，稍后再试。");
        }
        let mut result = workspaces.queued(|| {
            if !valid() {
                return changed();
            }
            match tool {
                Tool::Diagnostics => self.recent_records().unwrap_or_else(|| failure("检查未完成，确认资料库和备份位置正常后重试。")),
                Tool::StudySummary => match self.host.kaoyan().status() {
                    KaoyanProbe::Ready(inspect) => {
                        let keys = ["as_of", "enabled_subjects", "counts", "weekly_sheets"];
                        keys.into_iter().filter_map(|key| Some((key, inspect.get(key)?.clone()))).collect()
                    }
                    _ => failure("考研题库尚未连接或无法读取，先在设置里检查。"),
                },
                Tool::Status | Tool::Setup => {
                    let status = self.host.backups().status();
                    let mut report = self.health(&active, &status);
                    let kaoyan = if setup {
                        let environment = |name: &str| self.dirs.env.get(name).cloned();
                        let pending = status.restored.is_some_and(|restored| restored.pending.contains(&ExternalKind::Kaoyan));
                        let at = Locations {
                            data_dir: active.data_dir(),
                            home: &self.dirs.home,
                            documents: &self.dirs.documents,
                            app_dir: &self.dirs.app,
                            env: &environment,
                        };
                        let confirm = |paths: &SuggestedPaths| self.host.confirm(&question(from_agent, paths)) && valid();
                        connect_kaoyan(self.host.kaoyan(), &at, pending, confirm, paths).as_str()
                    } else {
                        self.host.kaoyan().config_state().as_str()
                    };
                    report.set("kaoyan", kaoyan);
                    report
                }
            }
        });
        if setup {
            // 备份服务自己排队创建快照，不能在工作区切换队列中等它。
            if !result.has("error") {
                result = self.finish_setup(result, &active, &valid).unwrap_or_else(changed);
            }
            self.setting_up.store(false, Ordering::SeqCst);
        }
        result
    }

    /// 从没备份过就补一次每日备份，再通知页面。资料库或连接变了返回 None。
    fn finish_setup(&self, mut report: Object, active: &Arc<Workspace<H>>, valid: &dyn Fn() -> bool) -> Option<Object> {
        if !valid() {
            return None;
        }
        if report.get("lastBackup").is_some_and(Value::is_null) && report.get("backup").and_then(Value::as_str) != Some("busy") {
            let backups = self.host.backups();
            // 结果从下面重新读到的状态里反映。
            backups.create(BackupKind::Daily, Some(active));
            let status = backups.status();
            if !valid() {
                return None;
            }
            for (key, value) in self.health(active, &status).iter() {
                report.set(key, value.clone());
            }
        }
        self.host.setup_changed(&report);
        Some(report)
    }

    fn health(&self, workspace: &Workspace<H>, status: &BackupStatus) -> Object {
        let latest = status.backups.iter().find_map(|item| {
            let details = item.details.as_ref()?;
            (item.state == BackupState::Ok && details.workspace_id == workspace.workspace_id()).then_some(details)
        });
        let mirror = match self.host.mirror_status(workspace) {
            Some(mirror) if mirror.last_error.is_none() && !mirror.legacy_detected && mirror.conflicts.is_empty() => {
                if mirror.body_pending { "pending" } else { "ready" }
            }
            _ => "attention",
        };
        let backup = if status.job.is_some() {
            "busy"
        } else if status.list_failed || status.last_error.is_some() || latest.is_some_and(|latest| latest.problems > 0) {
            "attention"
        } else if latest.is_some() {
            "ready"
        } else {
            "none"
        };
        Object::from_iter([
            ("workspace", Value::from("ready")),
            ("mirror", Value::from(mirror)),
            ("backup", Value::from(backup)),
            ("sameVolume", Value::from(status.location == Location::Same)),
            ("lastBackup", latest.map_or(Value::Null, |latest| Value::from(latest.created_at.as_str()))),
        ])
    }

    /// 最近十条诊断，只留时间、阶段、状态和错误码。
    fn recent_records(&self) -> Option<Object> {
        let log = self.diagnostics.recent(10);
        let records = log.lines.iter().map(|line| {
            let record = js::parse_json(line).filter(|record| !record.is_null())?;
            let keys = ["at", "phase", "status", "code"];
            Some(Value::Object(keys.into_iter().filter_map(|key| Some((key, record.get(key)?.clone()))).collect()))
        });
        Some(Object::from_iter([("records", Value::Array(records.collect::<Option<_>>()?))]))
    }
}

impl<H: AssistantHost> Handler for Assistant<H> {
    fn scope(&self) -> Option<Scope> {
        let active = self.host.active()?;
        Some(Scope { data_dir: active.data_dir().to_owned(), workspace_id: active.workspace_id().to_owned() })
    }

    fn call(&self, tool: Tool, paths: Option<SuggestedPaths>) -> Object {
        self.run(tool, true, paths)
    }
}

fn question(from_agent: bool, paths: &SuggestedPaths) -> Question {
    let who = if from_agent { "AI 助手请求连接" } else { "找到" };
    Question {
        title: "连接考研题库",
        message: format!("{who}以下考研题库，信任并连接吗？"),
        detail: format!(
            "题库配置（profile.json）\n{}\n\n脚本目录（kaoyan-skills）\n{}\n\n连接后，工作台会用本机 Python 运行这里的脚本，确认来源可信再连接。默认只读；以后要写回评分，还需核验一份题库备份。",
            paths.profile_path, paths.skills_root
        ),
        accept: "信任并连接",
        decline: "暂不连接",
    }
}

#[cfg(test)]
mod tests;
