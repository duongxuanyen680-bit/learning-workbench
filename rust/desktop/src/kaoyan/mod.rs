//! 考研资料：连接 kaoyan-skills，读取学习状态，写回前先备份。
//!
//! 两个 Python 脚本（`kaoyan-bridge.py`、`kaoyan_verify.py`）和 kaoyan-skills 里的命令行由用户的
//! Python 运行；台账文件只由这些命令行修改。

mod actions;
mod api;
mod bridge;
mod config;
mod process;
mod writeback;

use std::path::PathBuf;
use std::time::Duration;

pub use actions::{Action, ParsedAction, Rejection, parse_action_request};
pub use api::{KaoyanService, KaoyanStatus};
pub use bridge::{BridgeOptions, BridgeResult, KaoyanBridge, Method, Snapshot};
pub use config::{KaoyanConfig, KaoyanConfigLoad, SaveKaoyanConfigResult, builder_relative, config_path, validate_config, write_config};
pub use process::Env;

/// 外壳交给考研模块的运行环境。
#[derive(Debug, Clone)]
pub struct KaoyanSetup {
    /// `kaoyan-bridge.py` 的位置，`kaoyan_verify.py` 和它放在一起。
    pub bridge_script: PathBuf,
    /// 子进程继承的环境变量。打包版由外壳先去掉测试时钟的两个变量。
    pub env: Env,
    /// 测试指定的解释器，跳过配置和探活。
    pub python: Option<String>,
    pub bridge_timeout: Duration,
    pub cli_timeout: Duration,
}

impl KaoyanSetup {
    pub fn new(bridge_script: PathBuf, env: Env) -> Self {
        Self { bridge_script, env, python: None, bridge_timeout: Duration::from_secs(30), cli_timeout: Duration::from_secs(120) }
    }
}
