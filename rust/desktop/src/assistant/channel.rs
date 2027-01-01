//! 外部助手和桌面之间的本地通道：固定的几个工具，一次连接只收一条指令。
//! Windows 使用命名管道，Linux 使用抽象 Unix 套接字，均不监听网络端口。

use std::fs;
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use interprocess::local_socket::prelude::*;
use interprocess::local_socket::{GenericNamespaced, Listener, ListenerOptions, Name, Stream};
use parking_lot::Mutex;
use serde::Serialize;
use workbench_core::js::{self, Object, Value};
use workbench_core::runtime::paths::absolute;
use workbench_core::runtime::workspace_files::replace_file;
use workbench_core::{AppError, Result};

use super::failure;

const OFFLINE: &str = "请打开学习工作台，在「设置 → 连接 AI 助手」中为当前资料库开启 MCP。";
const FAILED: &str = "操作未完成，请在工作台中查看当前资料库和配置状态。";
const MAX_CONNECTIONS: usize = 8;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Tool {
    Status,
    Setup,
    StudySummary,
    Diagnostics,
}

impl Tool {
    pub const ALL: [Self; 4] = [Self::Status, Self::Setup, Self::StudySummary, Self::Diagnostics];

    pub fn name(self) -> &'static str {
        match self {
            Self::Status => "workbench_status",
            Self::Setup => "workbench_setup",
            Self::StudySummary => "workbench_study_summary",
            Self::Diagnostics => "workbench_diagnostics",
        }
    }

    pub fn description(self) -> &'static str {
        match self {
            Self::Status => "检查学习工作台的资料库、镜像、备份和考研连接状态。不会返回本地路径。",
            Self::Setup => {
                "一键配置当前工作台。保留已有设置，检查每日备份，查找考研台账。优先不传参数。已有题库不在常用位置时，可同时建议 profile.json 和 kaoyan-skills 的本机绝对路径。须由本人在桌面确认后才会读取并运行。"
            }
            Self::StudySummary => "读取已连接考研台账的科目、题量和周练数量。没有题目正文或答案。",
            Self::Diagnostics => "获取最近十条本地诊断的时间、阶段、状态及错误码。",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|tool| tool.name() == name)
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuggestedPaths {
    pub profile_path: String,
    pub skills_root: String,
}

#[derive(Debug, PartialEq, Eq)]
pub struct BadArguments;

/// 两端共用同一份校验。只接受成对的本机路径，禁止指定解释器、命令或网络共享。
pub fn parse_suggestion(tool: Option<Tool>, args: Option<&Value>) -> std::result::Result<Option<SuggestedPaths>, BadArguments> {
    let Some(args) = args else { return Ok(None) };
    let args = args.as_object().ok_or(BadArguments)?;
    if args.is_empty() {
        return Ok(None);
    }
    if tool != Some(Tool::Setup) || args.len() != 2 {
        return Err(BadArguments);
    }
    let separator = |c: char| c == '/' || (cfg!(windows) && c == '\\');
    let checked = |key: &str| {
        let path = args.get(key).and_then(Value::as_str).ok_or(BadArguments)?;
        let control = |c| matches!(c, '\0'..='\x1f' | '\x7f' | '\u{2028}'..='\u{202e}' | '\u{2066}'..='\u{2069}');
        let share = path.chars().take(2).filter(|c| matches!(c, '/' | '\\')).count() == 2;
        // Windows 上只认带盘符、没有其他冒号的写法。
        let drive = !cfg!(windows)
            || matches!(path.as_bytes(), [letter, b':', b'\\' | b'/', rest @ ..] if letter.is_ascii_alphabetic() && !rest.contains(&b':'));
        if js::utf16_len(path) > 1024 || !Path::new(path).is_absolute() || path.contains(control) || share || !drive {
            return Err(BadArguments);
        }
        let name = path.trim_end_matches(separator).rsplit(separator).next().unwrap_or_default();
        let resolved = absolute(Path::new(path)).map_err(|_| BadArguments)?;
        Ok((name, resolved.to_string_lossy().into_owned()))
    };
    let (profile, profile_path) = checked("profilePath")?;
    let (skills, skills_root) = checked("skillsRoot")?;
    if profile != "profile.json" || !matches!(skills, "kaoyan-skills" | "kaoyan-skills-main" | ".codex" | ".agents" | ".claude") {
        return Err(BadArguments);
    }
    Ok(Some(SuggestedPaths { profile_path, skills_root }))
}

/// 授权只对开启时的那个资料库有效。
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Scope {
    pub data_dir: PathBuf,
    pub workspace_id: String,
}

pub trait Handler: Send + Sync + 'static {
    /// 当前打开的资料库。
    fn scope(&self) -> Option<Scope>;
    fn call(&self, tool: Tool, paths: Option<SuggestedPaths>) -> Object;
}

fn endpoint_name(id: &str) -> io::Result<Name<'static>> {
    format!("learning-workbench-{id}").to_ns_name::<GenericNamespaced>()
}

struct Session {
    scope: Scope,
    secret: String,
    live: AtomicBool,
    open: AtomicUsize,
    handler: Arc<dyn Handler>,
}

impl Session {
    fn accept(self: &Arc<Self>, listener: &Listener) {
        for stream in listener.incoming() {
            if !self.live.load(Ordering::SeqCst) {
                break;
            }
            let Ok(stream) = stream else {
                thread::sleep(Duration::from_millis(50));
                continue;
            };
            // 超出上限的连接直接关掉。
            if self.open.fetch_add(1, Ordering::SeqCst) >= MAX_CONNECTIONS {
                self.open.fetch_sub(1, Ordering::SeqCst);
                continue;
            }
            let session = Arc::clone(self);
            thread::spawn(move || {
                session.serve(stream);
                session.open.fetch_sub(1, Ordering::SeqCst);
            });
        }
    }

    /// 不合规矩的请求不回话，直接断开。
    fn serve(&self, mut stream: Stream) {
        let Some(line) = receive(&mut stream, 8192, Some(Duration::from_secs(5))) else { return };
        let request = match js::parse_json(&line) {
            None | Some(Value::Null) => return send(stream, &failure(FAILED)),
            Some(request) => request,
        };
        let field = |key| request.get(key).and_then(Value::as_str);
        if !self.live.load(Ordering::SeqCst) || self.handler.scope().as_ref() != Some(&self.scope) || field("secret") != Some(&self.secret)
        {
            return;
        }
        let Some(tool) = field("name").and_then(Tool::parse) else { return };
        let Ok(paths) = parse_suggestion(Some(tool), request.get("paths")) else { return };
        send(stream, &self.handler.call(tool, paths));
    }
}

fn send(mut stream: Stream, reply: &Object) {
    // 对端可能已经断开，这时没有人可以告知。
    let _ = stream.set_nonblocking(false);
    let _ = stream.write_all(format!("{}\n", js::to_json(reply)).as_bytes());
}

/// 读一行，超过 `limit` 个字符就放弃。给了 `idle` 时轮询读取，静默这么久就放弃：
/// Windows 的命名管道没有读超时。
fn receive(stream: &mut Stream, limit: usize, idle: Option<Duration>) -> Option<String> {
    if idle.is_some() {
        stream.set_nonblocking(true).ok()?;
    }
    let mut data = Vec::new();
    let mut chunk = [0; 4096];
    let mut heard = Instant::now();
    loop {
        match stream.read(&mut chunk) {
            // Windows 的非阻塞管道没有数据时也返回 0。
            Ok(0) if idle.is_none() || !cfg!(windows) => return None,
            Ok(0) => {}
            Ok(read) => {
                data.extend(chunk.iter().take(read));
                let text = String::from_utf8_lossy(&data);
                if js::utf16_len(&text) > limit {
                    return None;
                }
                if let Some((line, _)) = text.split_once('\n') {
                    return Some(line.to_owned());
                }
                heard = Instant::now();
                continue;
            }
            Err(error) if error.kind() == ErrorKind::Interrupted => {}
            Err(error) if idle.is_some() && error.kind() == ErrorKind::WouldBlock => {}
            Err(_) => return None,
        }
        if idle.is_some_and(|idle| heard.elapsed() >= idle) {
            return None;
        }
        thread::sleep(Duration::from_millis(10));
    }
}

/// 把一次工具调用交给打开着的工作台。
pub fn call_desktop(grant_file: &Path, tool: Tool, paths: Option<SuggestedPaths>) -> Object {
    let (sender, reply) = mpsc::channel();
    let grant_file = grant_file.to_owned();
    // 等待放在这里计时，命名管道本身不能设超时。
    thread::spawn(move || sender.send(request(&grant_file, tool, paths.as_ref())));
    reply.recv_timeout(Duration::from_secs(120)).ok().flatten().unwrap_or_else(|| failure(OFFLINE))
}

fn request(grant_file: &Path, tool: Tool, paths: Option<&SuggestedPaths>) -> Option<Object> {
    let grant = js::parse_json(&String::from_utf8_lossy(&fs::read(grant_file).ok()?))?;
    let endpoint = grant.get("endpoint")?.as_str()?;
    if endpoint.len() != 36 || !endpoint.bytes().all(|byte| matches!(byte, b'a'..=b'f' | b'0'..=b'9' | b'-')) {
        return None;
    }
    let mut stream = Stream::connect(endpoint_name(endpoint).ok()?).ok()?;
    let mut message = Object::new();
    if let Some(secret) = grant.get("secret") {
        message.set("secret", secret.clone());
    }
    message.set("name", tool.name());
    if let Some(paths) = paths {
        let paths = [("profilePath", paths.profile_path.as_str()), ("skillsRoot", &paths.skills_root)];
        message.set("paths", Object::from_iter(paths));
    }
    stream.write_all(format!("{}\n", js::to_json(&message)).as_bytes()).ok()?;
    match js::parse_json(&receive(&mut stream, 65536, None)?)? {
        Value::Object(reply) => Some(reply),
        _ => None,
    }
}

struct Server {
    endpoint: String,
    session: Arc<Session>,
}

impl Drop for Server {
    fn drop(&mut self) {
        self.session.live.store(false, Ordering::SeqCst);
        // 连一次自己，让等在 accept 上的线程退出。连不上说明它已经不在了。
        drop(endpoint_name(&self.endpoint).and_then(Stream::connect));
    }
}

/// `file` 是给客户端读的授权文件，只有本人可读写。
pub struct Channel {
    file: PathBuf,
    server: Mutex<Option<Server>>,
}

impl Channel {
    pub fn new(file: PathBuf) -> Self {
        Self { file, server: Mutex::new(None) }
    }

    pub fn enabled(&self, current: Option<&Scope>) -> bool {
        current.is_some_and(|current| self.server.lock().as_ref().is_some_and(|server| server.session.scope == *current))
    }

    /// 上次开启时授权的资料库仍是当前这个，才重新开启。
    pub fn resume(&self, handler: Arc<dyn Handler>) -> Result<()> {
        let saved =
            js::parse_json(&String::from_utf8_lossy(&fs::read(&self.file)?)).ok_or_else(|| AppError::internal("授权文件不是 JSON"))?;
        let field = |key| saved.get(key).and_then(Value::as_str);
        if field("secret").is_none() || field("endpoint").is_none() {
            return Ok(());
        }
        let same = handler.scope().is_some_and(|scope| {
            field("workspaceId") == Some(&scope.workspace_id) && field("dataDir") == Some(&scope.data_dir.to_string_lossy())
        });
        if same { self.enable(handler) } else { Ok(()) }
    }

    pub fn enable(&self, handler: Arc<dyn Handler>) -> Result<()> {
        let scope = handler.scope().ok_or_else(|| AppError::internal("当前资料库不可用"))?;
        let mut server = self.server.lock();
        if server.as_ref().is_some_and(|server| server.session.scope == scope) {
            return Ok(());
        }
        let (endpoint, secret) = (js::random_uuid(), js::random_uuid());
        let listener = ListenerOptions::new().name(endpoint_name(&endpoint)?).create_sync()?;
        let data_dir = scope.data_dir.to_string_lossy();
        let grant = Object::from_iter([
            ("dataDir", data_dir.as_ref()),
            ("workspaceId", &scope.workspace_id),
            ("endpoint", &endpoint),
            ("secret", &secret),
        ]);
        replace_file(&self.file, format!("{}\n", js::to_json(&grant)).as_bytes())?;
        let session = Arc::new(Session { scope, secret, live: AtomicBool::new(true), open: AtomicUsize::new(0), handler });
        let accepting = Arc::clone(&session);
        thread::spawn(move || accepting.accept(&listener));
        *server = Some(Server { endpoint, session });
        Ok(())
    }

    pub fn stop(&self) {
        let server = self.server.lock().take();
        drop(server);
    }

    /// 断开并删掉授权文件。
    pub fn disable(&self) -> Result<()> {
        self.stop();
        match fs::remove_file(&self.file) {
            Err(error) if error.kind() != ErrorKind::NotFound => Err(error.into()),
            _ => Ok(()),
        }
    }
}
