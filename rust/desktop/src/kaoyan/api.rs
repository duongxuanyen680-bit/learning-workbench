//! 当前数据目录的配置和对应的 Python 桥，以及 `/api/kaoyan/*` 接口。
//!
//! 只读请求与受控写回共用一条串行队列，写回命令与随后的回读之间不会插入其他请求。

use super::config::{read_config, remove_config, validate_config, write_config};
use super::process::invalidate_launch_cache;
use super::writeback::Writeback;
use super::{
    BridgeOptions, BridgeResult, KaoyanBridge, KaoyanConfig, KaoyanConfigLoad, KaoyanSetup, Method, SaveKaoyanConfigResult, Snapshot,
    parse_action_request,
};
use parking_lot::Mutex;
use serde::Serialize;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use workbench_core::Result;
use workbench_core::http::{Request, Response};
use workbench_core::js::{self, Object, Value};

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "state", rename_all = "kebab-case")]
pub enum KaoyanStatus {
    Unconfigured,
    PythonMissing { message: String },
    Error { message: String },
    Ready { inspect: Object, binding: Object },
}

enum Read {
    Snapshot(Box<Snapshot>),
    Status(KaoyanStatus),
}

struct Session {
    bridge: Option<KaoyanBridge>,
    writes: Writeback,
}

#[derive(Default)]
struct Loaded {
    data_dir: PathBuf,
    config: KaoyanConfigLoad,
}

pub struct KaoyanService {
    setup: Arc<KaoyanSetup>,
    /// 单独一把锁，页面读配置状态不用排在写回后面。只有持有队列时才改。
    loaded: Mutex<Loaded>,
    queue: Mutex<Session>,
}

impl KaoyanService {
    pub fn new(setup: KaoyanSetup) -> Self {
        let session = Session { bridge: None, writes: Writeback::new(Path::new("")) };
        Self { setup: Arc::new(setup), loaded: Mutex::default(), queue: Mutex::new(session) }
    }

    pub fn config_state(&self) -> KaoyanConfigLoad {
        self.loaded.lock().config.clone()
    }

    fn data_dir(&self) -> PathBuf {
        self.loaded.lock().data_dir.clone()
    }

    pub fn bridge_pid(&self) -> Option<u32> {
        self.queue.lock().bridge.as_ref().and_then(KaoyanBridge::pid)
    }

    /// 换数据目录：先结束旧桥并等它退出，再读新目录的配置。
    pub fn reload(&self, data_dir: &Path) {
        let mut session = self.queue.lock();
        self.close_bridge(&mut session);
        let data_dir = std::path::absolute(data_dir).unwrap_or_else(|_| data_dir.to_owned());
        let config = read_config(&data_dir);
        session.writes = Writeback::new(&data_dir);
        *self.loaded.lock() = Loaded { data_dir, config };
    }

    /// 校验通过才写入，否则说明原因且不动已保存的配置。出错表示没写成。
    pub fn save_config(&self, input: &Value) -> Result<SaveKaoyanConfigResult> {
        let mut session = self.queue.lock();
        let config = match validate_config(input) {
            Ok(config) => config,
            Err(message) => return Ok(SaveKaoyanConfigResult::Rejected { message }),
        };
        write_config(&self.data_dir(), &config)?;
        self.loaded.lock().config = KaoyanConfigLoad::Configured { config: config.clone() };
        self.close_bridge(&mut session);
        Ok(SaveKaoyanConfigResult::Saved { config })
    }

    pub fn clear_config(&self) -> Result<()> {
        let mut session = self.queue.lock();
        remove_config(&self.data_dir())?;
        self.loaded.lock().config = KaoyanConfigLoad::Unconfigured;
        self.close_bridge(&mut session);
        Ok(())
    }

    /// 排在正在进行的请求和写回之后，返回时 Python 子进程已经结束。
    pub fn close(&self) {
        self.close_bridge(&mut self.queue.lock());
    }

    fn close_bridge(&self, session: &mut Session) {
        session.writes = Writeback::new(&self.data_dir());
        invalidate_launch_cache();
        if let Some(bridge) = session.bridge.take() {
            bridge.close();
        }
    }

    /// 读一次看板；读不到时给出页面要显示的状态。
    fn read(&self, session: &mut Session, method: Method, known_hash: Option<&str>) -> Read {
        let config = match self.config_state() {
            KaoyanConfigLoad::Unconfigured => return Read::Status(KaoyanStatus::Unconfigured),
            KaoyanConfigLoad::Invalid { message } => return Read::Status(KaoyanStatus::Error { message }),
            KaoyanConfigLoad::Configured { config } => config,
        };
        let bridge = session.bridge.get_or_insert_with(|| KaoyanBridge::new(self.setup.clone()));
        match bridge.request(method, &config, &BridgeOptions { known_hash, ..Default::default() }) {
            BridgeResult::Ok(snapshot) => Read::Snapshot(snapshot),
            BridgeResult::PythonMissing(message) => Read::Status(KaoyanStatus::PythonMissing { message }),
            BridgeResult::Error(message) => Read::Status(KaoyanStatus::Error { message }),
        }
    }

    pub fn status(&self) -> KaoyanStatus {
        let mut session = self.queue.lock();
        match self.read(&mut session, Method::Inspect, None) {
            Read::Snapshot(snapshot) => {
                let binding = session.writes.binding(&snapshot);
                KaoyanStatus::Ready { inspect: snapshot.inspect, binding }
            }
            Read::Status(status) => status,
        }
    }

    /// `model` 或 `refresh`。命中 `knownHash` 时只回摘要，省掉整包传输。
    pub fn model(&self, method: Method, known_hash: Option<&str>) -> Response {
        let mut session = self.queue.lock();
        match self.read(&mut session, method, known_hash) {
            Read::Snapshot(snapshot) if snapshot.unchanged => {
                #[derive(Serialize)]
                struct Unchanged {
                    unchanged: bool,
                    inspect: Object,
                    binding: Object,
                }
                let binding = session.writes.binding(&snapshot);
                Response::json(&Unchanged { unchanged: true, inspect: snapshot.inspect, binding })
            }
            Read::Snapshot(snapshot) => Response::json(&session.writes.model(*snapshot)),
            Read::Status(status) => Response::json(&status),
        }
    }

    fn with_workspace(&self, task: impl FnOnce(&KaoyanBridge, &KaoyanConfig, &mut Writeback) -> io::Result<Response>) -> Response {
        let mut session = self.queue.lock();
        let config = match self.config_state() {
            KaoyanConfigLoad::Configured { config } => config,
            KaoyanConfigLoad::Invalid { message } => return Response::error(400, "BAD_REQUEST", &message),
            KaoyanConfigLoad::Unconfigured => {
                return Response::error(400, "UNCONFIGURED", "尚未配置 kaoyan-skills 的 profile.json");
            }
        };
        let Session { bridge, writes } = &mut *session;
        let bridge = bridge.get_or_insert_with(|| KaoyanBridge::new(self.setup.clone()));
        task(bridge, &config, writes).unwrap_or_else(|error| {
            eprintln!("{error}");
            Response::error(500, "UNCERTAIN", "无法核对操作记录，已暂停写回，请检查工作台数据目录")
        })
    }

    pub fn verify_backup(&self, id: &str, backup: &str) -> Response {
        self.with_workspace(|bridge, config, writes| writes.verify(bridge, config, id, backup))
    }

    pub fn reconcile(&self, id: &str, request_id: &str) -> Response {
        self.with_workspace(|bridge, config, writes| writes.reconcile(bridge, config, id, request_id))
    }

    pub fn action(&self, segment: &str, body: &Value) -> Response {
        match parse_action_request(segment, body) {
            Ok(parsed) => self.with_workspace(|bridge, config, writes| writes.execute(bridge, config, &self.setup, parsed)),
            Err(no) => Response::error(no.status, no.code, &no.message),
        }
    }

    pub fn handle(&self, request: &mut Request) -> Response {
        let path = request.path().to_owned();
        let expected = match path.as_str() {
            "/api/kaoyan/status" | "/api/kaoyan/model" => "GET",
            "/api/kaoyan/refresh" | "/api/kaoyan/verify-backup" | "/api/kaoyan/reconcile" => "POST",
            _ if path.starts_with(ACTIONS_PREFIX) => "POST",
            _ => return Response::error(404, "NOT_FOUND", "Not Found"),
        };
        if request.method != expected {
            return Response::error(405, "METHOD_NOT_ALLOWED", "Method not allowed");
        }
        let trimmed = |text: &str| Some(js::trim(text)).filter(|text| !text.is_empty()).map(str::to_owned);
        let query = request.query("knownHash").and_then(|hash| trimmed(&hash));
        match path.as_str() {
            "/api/kaoyan/status" => Response::json(&self.status()),
            "/api/kaoyan/model" => self.model(Method::Model, query.as_deref()),
            "/api/kaoyan/refresh" => {
                let known = query.or_else(|| {
                    let body = read_json(request)?;
                    trimmed(body.get("knownHash")?.as_str()?)
                });
                self.model(Method::Refresh, known.as_deref())
            }
            "/api/kaoyan/verify-backup" | "/api/kaoyan/reconcile" => {
                let input = read_json(request).unwrap_or(Value::Null);
                let verify = path.ends_with("/verify-backup");
                let value = input.get(if verify { "backup" } else { "requestId" }).and_then(Value::as_str);
                match (input.get("workspaceId").and_then(Value::as_str), value) {
                    (Some(id), Some(backup)) if verify => self.verify_backup(id, backup),
                    (Some(id), Some(request_id)) => self.reconcile(id, request_id),
                    _ => Response::error(400, "BAD_REQUEST", "缺少工作区或核对信息"),
                }
            }
            _ => match read_json(request) {
                Some(body) => self.action(path.strip_prefix(ACTIONS_PREFIX).unwrap_or_default(), &body),
                None => Response::error(400, "BAD_REQUEST", "请求体不是合法 JSON"),
            },
        }
    }
}

const ACTIONS_PREFIX: &str = "/api/kaoyan/actions/";

/// 整个请求体，不是 JSON 时为 None。这几个接口不限大小。
fn read_json(request: &mut Request) -> Option<Value> {
    let mut bytes = Vec::new();
    request.body().read_to_end(&mut bytes).ok()?;
    js::parse_json(&js::decode_utf8(&bytes))
}
