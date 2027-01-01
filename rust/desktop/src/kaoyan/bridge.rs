//! 单个常驻 Python 子进程，按行收发 JSON，请求串行。绑定一份配置。

use super::process::{self, Event, invalidate_launch_cache, pump};
use super::{KaoyanConfig, KaoyanSetup};
use parking_lot::Mutex;
use serde::Serialize;
use std::io::{ErrorKind, Write};
use std::path::Path;
use std::process::{Child, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError, Sender};
use std::thread;
use std::time::{Duration, Instant};
use workbench_core::js::{self, Object, Value};

const STOP_GRACE: Duration = Duration::from_secs(2);
const STDERR_LIMIT: usize = 4096;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Method {
    Inspect,
    Model,
    Refresh,
}

#[derive(Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct BridgeOptions<'a> {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub known_hash: Option<&'a str>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub backup: Option<&'a str>,
    /// `{action, body}`：让回读附带这次写回的证据。
    #[serde(skip_serializing_if = "Option::is_none")]
    pub check: Option<&'a Value>,
}

/// 一次成功读取。各部分原样保留桥接给的 JSON。
#[derive(Debug, Clone)]
pub struct Snapshot {
    pub inspect: Object,
    /// `inspect` 方法和命中 `knownHash` 时是 null。
    pub model: Value,
    pub unchanged: bool,
    pub workspace: Object,
    pub evidence: Option<Object>,
}

#[derive(Debug, Clone)]
pub enum BridgeResult {
    Ok(Box<Snapshot>),
    PythonMissing(String),
    Error(String),
}

enum Failure {
    Missing(String),
    /// 子进程意外退出或写不进去。只读请求可以换一个进程再试一次。
    Exited(String),
    /// 超时、协议错误等，立即丢弃子进程。
    Other(String),
}

struct Process {
    child: Child,
    /// 丢掉它就关闭子进程的标准输入。
    writer: Option<Sender<Vec<u8>>>,
    events: Receiver<Event>,
    /// 还没读完的输出管道数。
    open: u8,
    stderr: Arc<Mutex<Vec<u8>>>,
    exchanging: Arc<AtomicBool>,
}

impl Drop for Process {
    fn drop(&mut self) {
        if self.open > 0 || !matches!(self.child.try_wait(), Ok(Some(_))) {
            process::stop_tree(&mut self.child);
            process::wait_closed(&mut self.child, &self.events, &mut self.open, Instant::now() + STOP_GRACE);
        }
    }
}

impl Process {
    /// 先关标准输入让它自己退出，不行再结束整个进程树。
    fn stop(mut self, force: bool) {
        if !force {
            self.writer = None;
            process::wait_closed(&mut self.child, &self.events, &mut self.open, Instant::now() + STOP_GRACE);
        }
    }

    fn with_stderr(&self, message: String) -> String {
        let tail = self.stderr.lock();
        // 截断处可能落在一个字符中间。
        let start = tail.iter().position(|byte| byte & 0xc0 != 0x80).unwrap_or(tail.len());
        let text = String::from_utf8_lossy(tail.get(start..).unwrap_or_default());
        match js::trim(&text) {
            "" => message,
            detail => format!("{message}\nstderr:\n{detail}"),
        }
    }

    fn exchange(&mut self, line: Vec<u8>, id: &str, timeout: Duration) -> Result<Object, Failure> {
        self.exchanging.store(true, Ordering::SeqCst);
        let result = self.receive(line, id, timeout);
        self.exchanging.store(false, Ordering::SeqCst);
        result
    }

    fn receive(&mut self, line: Vec<u8>, id: &str, timeout: Duration) -> Result<Object, Failure> {
        // 写线程已经退出时这里失败，原因在事件队列里。
        if let Some(writer) = &self.writer {
            let _ = writer.send(line);
        }
        let deadline = Instant::now() + timeout;
        let timed_out = || format!("Python 子进程响应超时（{}ms）", timeout.as_millis());
        let mut buffer = Vec::new();
        loop {
            let mut wait = deadline.saturating_duration_since(Instant::now());
            if self.open == 0 {
                if let Ok(Some(status)) = self.child.try_wait() {
                    let code = process::exit_code(status).map_or("null".into(), |code| code.to_string());
                    let signal = process::signal_name(status).unwrap_or("null".into());
                    return Err(Failure::Exited(self.with_stderr(format!("Python 子进程已退出（code={code}, signal={signal}）"))));
                }
                // 管道先关、进程稍后才退出，短暂轮询。
                wait = wait.min(Duration::from_millis(5));
            }
            match self.events.recv_timeout(wait) {
                Ok(Event::Data(chunk)) => {
                    let from = buffer.len();
                    buffer.extend(chunk);
                    if let Some(end) = buffer.iter().skip(from).position(|&byte| byte == b'\n') {
                        return parse_response(&buffer, from + end, id).map_err(Failure::Other);
                    }
                }
                Ok(Event::Closed) => self.open -= 1,
                Ok(Event::WriteFailed(error)) => {
                    return Err(Failure::Exited(self.with_stderr(format!("写入 Python 子进程失败：{error}"))));
                }
                Err(_) if Instant::now() >= deadline => return Err(Failure::Other(self.with_stderr(timed_out()))),
                Err(RecvTimeoutError::Timeout) => {}
                // 三个线程都结束了，接下来只等进程退出。
                Err(RecvTimeoutError::Disconnected) => {
                    self.open = 0;
                    thread::sleep(Duration::from_millis(5));
                }
            }
        }
    }
}

/// 一行响应之后不能再有别的输出。
fn parse_response(buffer: &[u8], newline: usize, id: &str) -> Result<Object, String> {
    let line = String::from_utf8_lossy(buffer.get(..newline).unwrap_or_default());
    let parsed = js::parse_json(&line).ok_or("考研桥接响应不是合法 JSON")?;
    match parsed {
        Value::Object(response)
            if newline + 1 == buffer.len()
                && response.get("id").and_then(Value::as_str) == Some(id)
                && response.get("ok").and_then(Value::as_bool).is_some() =>
        {
            Ok(response)
        }
        _ => Err("考研桥接响应格式无效".into()),
    }
}

#[derive(Default)]
struct State {
    process: Option<Process>,
    config: Option<KaoyanConfig>,
}

pub struct KaoyanBridge {
    setup: Arc<KaoyanSetup>,
    state: Mutex<State>,
    /// 当前子进程，没有时为 0。读它不用等正在进行的请求。
    pid: Arc<AtomicU32>,
    closed: AtomicBool,
}

impl KaoyanBridge {
    pub fn new(setup: Arc<KaoyanSetup>) -> Self {
        Self { setup, state: Mutex::default(), pid: Arc::default(), closed: AtomicBool::new(false) }
    }

    pub fn pid(&self) -> Option<u32> {
        Some(self.pid.load(Ordering::SeqCst)).filter(|&pid| pid != 0)
    }

    pub fn request(&self, method: Method, config: &KaoyanConfig, options: &BridgeOptions) -> BridgeResult {
        let mut state = self.state.lock();
        if self.closed.load(Ordering::SeqCst) {
            return BridgeResult::Error("考研桥接已关闭".into());
        }
        if state.config.as_ref() != Some(config) {
            self.stop(&mut state, false);
            state.config = Some(config.clone());
        }
        match self.run_once(&mut state, method, config, options) {
            Ok(result) => return result,
            Err(Failure::Missing(message)) => return BridgeResult::PythonMissing(message),
            Err(Failure::Other(message)) => {
                self.stop(&mut state, true);
                return BridgeResult::Error(format!("Error: {message}"));
            }
            Err(Failure::Exited(_)) => self.stop(&mut state, false),
        }
        match self.run_once(&mut state, method, config, options) {
            Ok(result) => result,
            Err(Failure::Missing(message)) => BridgeResult::PythonMissing(message),
            Err(Failure::Exited(message) | Failure::Other(message)) => {
                self.stop(&mut state, false);
                BridgeResult::Error(format!("考研 Python 桥接失败：{message}"))
            }
        }
    }

    /// 结束子进程并等它退出。正在进行的请求先做完，之后的请求一律拒绝。
    pub fn close(&self) {
        self.closed.store(true, Ordering::SeqCst);
        self.stop(&mut self.state.lock(), false);
    }

    fn stop(&self, state: &mut State, force: bool) {
        if let Some(process) = state.process.take() {
            process.stop(force);
            self.pid.store(0, Ordering::SeqCst);
        }
    }

    /// 两次请求之间退出了或多输出了内容的进程不再使用。
    fn discard_stale(&self, state: &mut State) {
        let Some(process) = &mut state.process else { return };
        let mut noisy = self.pid.load(Ordering::SeqCst) == 0;
        while let Ok(event) = process.events.try_recv() {
            match event {
                Event::Closed => process.open -= 1,
                _ => noisy = true,
            }
        }
        if noisy || (process.open == 0 && matches!(process.child.try_wait(), Ok(Some(_)))) {
            self.stop(state, true);
        }
    }

    fn run_once(&self, state: &mut State, method: Method, config: &KaoyanConfig, options: &BridgeOptions) -> Result<BridgeResult, Failure> {
        self.discard_stale(state);
        let process = match &mut state.process {
            Some(process) => process,
            empty => empty.insert(self.start(config)?),
        };
        #[derive(Serialize)]
        #[serde(rename_all = "camelCase")]
        struct Payload<'a> {
            #[serde(flatten)]
            options: &'a BridgeOptions<'a>,
            id: &'a str,
            method: Method,
            profile_path: &'a str,
        }
        let id = js::random_uuid();
        let mut line = js::to_json(&Payload { options, id: &id, method, profile_path: &config.profile_path }).into_bytes();
        line.push(b'\n');
        let response = process.exchange(line, &id, self.setup.bridge_timeout)?;
        snapshot(response, method)
    }

    fn start(&self, config: &KaoyanConfig) -> Result<Process, Failure> {
        let env = &self.setup.env;
        let launch = process::resolve_launch(self.setup.python.as_deref(), config.python_path.as_deref(), env).map_err(Failure::Missing)?;
        let scripts = Path::new(&config.skills_root).join("skills").join("kaoyan-dashboard").join("scripts");
        let mut python_path = scripts.into_os_string();
        let inherited = js::trim(process::var(env, "PYTHONPATH"));
        if !inherited.is_empty() {
            python_path.push(if cfg!(windows) { ";" } else { ":" });
            python_path.push(inherited);
        }
        let mut child_env = process::python_env(env, Some(&config.profile_path), None);
        child_env.insert("PYTHONPATH".into(), python_path);
        let spawned = process::command(&launch.command, &child_env)
            .args(launch.prefix_args)
            .arg("-B")
            .arg(&self.setup.bridge_script)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn();
        let mut child = match spawned {
            Ok(child) => child,
            Err(error) if error.kind() == ErrorKind::NotFound => {
                // 缓存的解释器可能刚被删掉。
                invalidate_launch_cache();
                return Err(Failure::Missing(format!("未找到 Python 解释器：{}", launch.command)));
            }
            Err(error) => return Err(Failure::Other(format!("无法启动 Python：{error}"))),
        };
        let (events, received) = mpsc::channel();
        let pid = child.id();
        self.pid.store(pid, Ordering::SeqCst);

        let exchanging = Arc::new(AtomicBool::new(false));
        let (out, busy, current) = (events.clone(), exchanging.clone(), self.pid.clone());
        pump(child.stdout.take(), move |chunk| {
            let event = chunk.map_or(Event::Closed, |chunk| Event::Data(chunk.to_vec()));
            // 两个请求之间的额外输出同样污染协议。
            if chunk.is_some()
                && !busy.load(Ordering::SeqCst)
                && current.compare_exchange(pid, 0, Ordering::SeqCst, Ordering::SeqCst).is_ok()
            {
                process::kill_tree(pid);
            }
            let _ = out.send(event);
        });

        let stderr = Arc::new(Mutex::new(Vec::new()));
        let (done, tail) = (events.clone(), stderr.clone());
        pump(child.stderr.take(), move |chunk| match chunk {
            Some(chunk) => {
                let mut tail = tail.lock();
                tail.extend_from_slice(chunk);
                let excess = tail.len().saturating_sub(STDERR_LIMIT);
                tail.drain(..excess);
            }
            None => {
                let _ = done.send(Event::Closed);
            }
        });

        // 单独的线程写入：子进程不读时写会卡住，超时仍要能生效。
        let (writer, lines) = mpsc::channel::<Vec<u8>>();
        let stdin = child.stdin.take();
        thread::spawn(move || {
            let Some(mut stdin) = stdin else { return };
            for line in lines {
                if let Err(error) = stdin.write_all(&line).and_then(|()| stdin.flush()) {
                    let _ = events.send(Event::WriteFailed(error.to_string()));
                    return;
                }
            }
        });
        Ok(Process { child, writer: Some(writer), events: received, open: 2, stderr, exchanging })
    }
}

fn snapshot(mut response: Object, method: Method) -> Result<BridgeResult, Failure> {
    if response.get("ok").and_then(Value::as_bool) != Some(true) {
        let message = response.get("error").and_then(Value::as_str).unwrap_or("考研题库读取失败");
        return Ok(BridgeResult::Error(message.to_owned()));
    }
    let unchanged = response.get("unchanged").and_then(Value::as_bool) == Some(true);
    let mut take = |key: &str| match response.remove(key) {
        Some(Value::Object(object)) => Some(object),
        _ => None,
    };
    let (inspect, workspace, evidence) = (take("inspect"), take("workspace"), take("evidence"));
    let model = response.remove("model").unwrap_or(Value::Null);
    let filled = |object: &Object, key: &str| object.get(key).and_then(Value::as_str).is_some_and(|text| !text.is_empty());
    // 模型必须和摘要出自同一次读取。
    let consistent = |inspect: &Object| {
        model
            .as_object()
            .is_some_and(|model| model.get("input_hash") == inspect.get("input_hash") && model.get("as_of") == inspect.get("as_of"))
    };
    match (inspect, workspace) {
        (Some(inspect), Some(workspace))
            if filled(&inspect, "input_hash")
                && filled(&workspace, "fingerprint")
                && workspace.get("paths").and_then(Value::as_object).is_some()
                && (method == Method::Inspect || unchanged || consistent(&inspect)) =>
        {
            Ok(BridgeResult::Ok(Box::new(Snapshot { inspect, model, unchanged, workspace, evidence })))
        }
        _ => Err(Failure::Other("考研桥接响应缺少工作区或版本不一致".into())),
    }
}
