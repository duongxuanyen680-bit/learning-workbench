use std::collections::HashMap;
use std::fs;
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Instant;

use interprocess::local_socket::prelude::*;
use interprocess::local_socket::{GenericNamespaced, Stream};
use parking_lot::Mutex;
use workbench_core::js::{self, Object, Value};
use workbench_core::runtime::mirror::MirrorStatus;
use workbench_core::runtime::paths::real_path;

use super::channel::{BadArguments, call_desktop, parse_suggestion};
use super::codex::{McpCommand, edit_codex, update_codex};
use super::quick_setup::{ConfigState, Connection, discover_kaoyan};
use super::*;
use crate::backups::tests::{Host, Space};
use crate::diagnostics::{Phase, Status};

const BUILDER: &str = "kaoyan-skills/skills/kaoyan-dashboard/scripts/dashboard_core/builder.py";
const OTHER: &str = "# 我的配置\n[mcp_servers.other]\ncommand = \"keep\"\n";

fn write(path: &Path, text: &str) {
    fs::create_dir_all(path.parent().unwrap()).unwrap();
    fs::write(path, text).unwrap();
}

fn text(path: &Path) -> String {
    path.to_str().unwrap().to_owned()
}

#[test]
fn discovery_follows_pointer_and_explicit_paths() {
    let temp = tempfile::tempdir().unwrap();
    let home = real_path(temp.path()).unwrap().join("工作台 主目录");
    let (data_dir, documents, app_dir) = (home.join("workbench"), home.join("docs"), home.join("bin"));
    let repo = home.join("elsewhere").join("repo");
    write(&repo.join(BUILDER.strip_prefix("kaoyan-skills/").unwrap()), "");
    let env = Mutex::new(HashMap::from([("KAOYAN_SKILLS_REPO", text(&repo))]));
    let find = || {
        let lookup = |name: &str| env.lock().get(name).cloned();
        discover_kaoyan(&Locations { data_dir: &data_dir, home: &home, documents: &documents, app_dir: &app_dir, env: &lookup })
    };

    assert_eq!(find(), Err(Connection::MissingProfile));
    let profiles = ["my-kaoyan-data", "kaoyan-data"].map(|folder| home.join(folder).join("profile.json"));
    for profile in &profiles {
        write(profile, "{}");
    }
    assert_eq!(find(), Err(Connection::Ambiguous));
    let pointer = home.join(".config/kaoyan-skills/active-profile.json");
    write(&pointer, &format!("\u{feff}{{\"profile_path\":{}}}", js::to_json(&profiles[1])));
    assert_eq!(find().unwrap().profile_path, text(&profiles[1]));
    env.lock().insert("KAOYAN_PROFILE", text(&profiles[0]));
    assert_eq!(find().unwrap(), SuggestedPaths { profile_path: text(&profiles[0]), skills_root: text(&repo) });
    env.lock().insert("KAOYAN_PROFILE", text(&home.join("missing")));
    assert_eq!(find(), Err(Connection::Invalid));
    env.lock().clear();
    assert_eq!(find(), Err(Connection::MissingSkills));
    write(&home.join(".codex").join(BUILDER.strip_prefix("kaoyan-skills/").unwrap()), "");
    assert_eq!(find().unwrap().skills_root, text(&home.join(".codex")));
    write(&home.join(BUILDER), "");
    assert_eq!(find(), Err(Connection::Ambiguous));
    write(&pointer, "invalid");
    assert_eq!(find(), Err(Connection::Invalid));
}

/// 测试里的 Linux 绝对路径，在 Windows 上带盘符。`//host` 和相对路径不变。
fn here(path: &str) -> String {
    let rooted = path.starts_with('/') && !path[1..].starts_with(['/', '\\']);
    if cfg!(windows) && rooted { format!("C:{path}") } else { path.to_owned() }
}

/// 同上，再写成系统自己的分隔符。
fn native(path: &str) -> String {
    if cfg!(windows) { here(path).replace('/', "\\") } else { path.to_owned() }
}

#[test]
fn suggestions_must_be_two_local_paths() {
    let parse = |tool, args: &str| parse_suggestion(Some(tool), Some(&js::parse_json(args).unwrap()));
    assert_eq!(parse_suggestion(Some(Tool::Setup), None), Ok(None));
    assert_eq!(parse(Tool::Status, "{}"), Ok(None));
    let pair = |profile: &str, skills: &str| {
        format!("{{\"profilePath\":{},\"skillsRoot\":{}}}", js::to_json(&here(profile)), js::to_json(&here(skills)))
    };
    let found = parse(Tool::Setup, &pair("/a/./b/../profile.json", "/x/kaoyan-skills-main/")).unwrap().unwrap();
    assert_eq!((found.profile_path, found.skills_root), (native("/a/profile.json"), native("/x/kaoyan-skills-main")));
    assert_eq!(parse(Tool::Status, &pair("/a/profile.json", "/x/.claude")), Err(BadArguments));
    for args in ["null", "[]", "\"x\"", "{\"pythonPath\":\"/usr/bin/python3\"}", "{\"profilePath\":\"/a/profile.json\"}"] {
        assert_eq!(parse(Tool::Setup, args), Err(BadArguments), "{args}");
    }
    let long = format!("/{}/profile.json", "长".repeat(1024));
    for (profile, skills) in [
        ("a/profile.json", "/x/.codex"),
        ("//host/profile.json", "/x/.codex"),
        ("/\\host/profile.json", "/x/.codex"),
        ("/a/other.json", "/x/.codex"),
        ("/a/profile.json/.", "/x/.codex"),
        ("/a\u{202e}/profile.json", "/x/.codex"),
        ("/a\n/profile.json", "/x/.codex"),
        (long.as_str(), "/x/.codex"),
        ("/a/profile.json", "/x/skills"),
        ("/a/profile.json", "/x/.codex/.."),
    ] {
        assert_eq!(parse(Tool::Setup, &pair(profile, skills)), Err(BadArguments), "{profile:?} {skills:?}");
    }
}

#[test]
fn codex_edit_keeps_everything_else() {
    let temp = tempfile::tempdir().unwrap();
    let grant = temp.path().join("agent-access.json");
    let command = McpCommand::new(Path::new("C:\\学习 工作台\\workbench-mcp.exe"), &grant);
    let added = edit_codex(OTHER, &command, false).unwrap();
    assert!(added.starts_with(OTHER) && added.ends_with("# <<< learning-workbench MCP\n"));
    assert_eq!(edit_codex(&added, &command, false).unwrap(), added);
    let moved = McpCommand::new(Path::new("new"), &grant);
    let updated = edit_codex(&added, &moved, false).unwrap();
    assert!(updated.contains("command = \"new\"") && updated.starts_with(OTHER));
    assert_eq!(edit_codex(&updated, &moved, true).unwrap().trim(), OTHER.trim());
    assert_eq!(edit_codex(OTHER, &moved, true).unwrap(), OTHER);
    let windows = updated.replace('\n', "\r\n");
    assert_eq!(edit_codex(&windows, &command, true).unwrap(), format!("{}\r\n", OTHER.replace('\n', "\r\n")));

    let file = temp.path().join("config.toml");
    for conflict in [
        "[broken".to_owned(),
        "[mcp_servers.learning_workbench]\ncommand=\"manual\"\n".to_owned(),
        added.replace("args =", "# 保留\nargs ="),
        format!("{added}\n[mcp_servers.learning_workbench.extra]\nkey = 1\n"),
    ] {
        fs::write(&file, &conflict).unwrap();
        assert!(update_codex(&file, &moved, false).is_err(), "{conflict}");
        assert_eq!(fs::read_to_string(&file).unwrap(), conflict);
    }
    fs::write(&file, OTHER).unwrap();
    fs::hard_link(&file, temp.path().join("linked.toml")).unwrap();
    assert!(!cfg!(unix) || update_codex(&file, &moved, false).is_err());
    let fresh = temp.path().join("new/config.toml");
    update_codex(&fresh, &moved, false).unwrap();
    assert!(fs::read_to_string(&fresh).unwrap().starts_with("# >>> learning-workbench MCP\n"));
}

#[derive(Default)]
struct Study {
    configured: AtomicBool,
}

impl Kaoyan for Study {
    fn config_state(&self) -> ConfigState {
        if self.configured.load(Ordering::SeqCst) { ConfigState::Configured } else { ConfigState::Unconfigured }
    }

    fn status(&self) -> KaoyanProbe {
        match js::parse_json(
            r#"{"as_of":"2027-01-01","enabled_subjects":["vocab"],"counts":{"vocab":2},"weekly_sheets":1,"profile":"/秘密"}"#,
        ) {
            Some(Value::Object(inspect)) if self.configured.load(Ordering::SeqCst) => KaoyanProbe::Ready(inspect),
            _ => KaoyanProbe::Unavailable,
        }
    }

    fn validate(&self, paths: &SuggestedPaths) -> bool {
        Path::new(&paths.profile_path).is_file()
    }

    fn preview(&self, paths: &SuggestedPaths) -> std::result::Result<PathBuf, Connection> {
        Ok(PathBuf::from(&paths.profile_path))
    }

    fn reload(&self, _: &Path) {
        self.configured.store(true, Ordering::SeqCst);
    }
}

struct App {
    backups: BackupService<Arc<Host>>,
    study: Study,
    accept: AtomicBool,
    asked: Mutex<Vec<String>>,
    copied: Mutex<String>,
    reports: Mutex<usize>,
    unconfirmed: AtomicBool,
}

impl AssistantHost for Arc<App> {
    type Backups = Arc<Host>;

    fn backups(&self) -> &BackupService<Arc<Host>> {
        &self.backups
    }

    fn active(&self) -> Option<Arc<Space>> {
        (!self.unconfirmed.load(Ordering::SeqCst)).then(|| self.backups.host().active()).flatten()
    }

    fn kaoyan(&self) -> &dyn Kaoyan {
        &self.study
    }

    fn mirror_status(&self, _: &Space) -> Option<MirrorStatus> {
        None
    }

    fn confirm(&self, question: &Question) -> bool {
        self.asked.lock().push(format!("{}\n{}", question.message, question.detail));
        self.accept.load(Ordering::SeqCst)
    }

    fn copy(&self, text: &str) -> Result<()> {
        *self.copied.lock() = text.to_owned();
        Ok(())
    }

    fn setup_changed(&self, _: &Object) {
        *self.reports.lock() += 1;
    }
}

struct Fixture {
    _temp: tempfile::TempDir,
    root: PathBuf,
    host: Arc<Host>,
    app: Arc<App>,
    assistant: Arc<Assistant<Arc<App>>>,
}

impl Fixture {
    fn new() -> Self {
        let temp = tempfile::tempdir().unwrap();
        let root = real_path(temp.path()).unwrap();
        let (user_data, data) = (root.join("应用数据"), root.join("学习 资料"));
        for dir in [&user_data, &data, &root.join("codex")] {
            fs::create_dir(dir).unwrap();
        }
        write(&root.join("codex/config.toml"), OTHER);
        let host = Arc::new(Host::default());
        *host.space.lock() = Some(Space::open(&data));
        let app = Arc::new(App {
            backups: BackupService::new(Arc::clone(&host), &user_data, "1.0.0"),
            study: Study::default(),
            accept: AtomicBool::new(false),
            asked: Mutex::default(),
            copied: Mutex::default(),
            reports: Mutex::default(),
            unconfirmed: AtomicBool::new(false),
        });
        let dirs = AssistantDirs {
            user_data,
            home: root.clone(),
            documents: root.join("docs"),
            app: root.join("bin"),
            mcp_program: root.join("bin/workbench-mcp"),
            env: HashMap::from([("CODEX_HOME".to_owned(), text(&root.join("codex")))]),
        };
        let assistant = Assistant::new(Arc::clone(&app), dirs, "1.0.0");
        Self { _temp: temp, root, host, app, assistant }
    }

    fn grant(&self) -> PathBuf {
        self.root.join("应用数据/agent-access.json")
    }

    fn codex(&self) -> String {
        fs::read_to_string(self.root.join("codex/config.toml")).unwrap()
    }

    fn call(&self, tool: Tool, paths: Option<SuggestedPaths>) -> Object {
        call_desktop(&self.grant(), tool, paths)
    }

    fn offline(&self) -> bool {
        self.call(Tool::Status, None).get("error").and_then(Value::as_str).is_some_and(|error| error.starts_with("请打开学习工作台"))
    }

    fn connect(&self) -> Stream {
        let grant = js::parse_json(&fs::read_to_string(self.grant()).unwrap()).unwrap();
        let endpoint = grant.get("endpoint").and_then(Value::as_str).unwrap();
        Stream::connect(format!("learning-workbench-{endpoint}").to_ns_name::<GenericNamespaced>().unwrap()).unwrap()
    }
}

fn field<'a>(object: &'a Object, key: &str) -> Option<&'a str> {
    object.get(key).and_then(Value::as_str)
}

#[test]
fn agent_connects_reads_and_is_cut_off() {
    let app = Fixture::new();
    let state = |action| app.assistant.access(action).unwrap();
    assert!(!state("status").enabled && state("nope").error == Some("未知操作"));
    assert!(app.offline() && !app.grant().exists());

    assert_eq!(state("codex").message, Some("已写入 Codex 的配置文件，接着做第 2 步。"));
    assert!(state("status").enabled && app.codex().starts_with(OTHER));
    #[cfg(unix)]
    assert_eq!(std::os::unix::fs::PermissionsExt::mode(&fs::metadata(app.grant()).unwrap().permissions()) & 0o777, 0o600);
    let grant = fs::read_to_string(app.grant()).unwrap();
    assert!(grant.starts_with("{\"dataDir\":") && grant.contains("\"workspaceId\":\"ws\",\"endpoint\":\"") && grant.ends_with("\"}\n"));

    assert!(state("copy").message.is_some());
    let copied = js::parse_json(&app.app.copied.lock()).unwrap();
    let command = copied.get("mcpServers").and_then(|servers| servers.get("learning_workbench")).unwrap();
    assert_eq!(command.get("command").and_then(Value::as_str), Some(text(&app.root.join("bin/workbench-mcp")).as_str()));
    assert!(state("prompt").message.is_some() && app.app.copied.lock().contains("workbench_setup"));

    assert_eq!(field(&app.call(Tool::Status, None), "kaoyan"), Some("unconfigured"));
    let profile = app.root.join("个人题库").join("profile.json");
    write(&profile, "{}");
    write(&app.root.join(BUILDER), "");
    let paths = SuggestedPaths { profile_path: text(&profile), skills_root: text(&app.root.join("kaoyan-skills")) };
    let declined = app.call(Tool::Setup, Some(paths.clone()));
    assert_eq!((field(&declined, "kaoyan"), field(&declined, "backup")), (Some("cancelled"), Some("ready")));
    assert!(field(&declined, "lastBackup").is_some() && *app.app.reports.lock() == 1);
    assert!(app.app.asked.lock()[0].starts_with("AI 助手请求连接以下考研题库") && app.app.asked.lock()[0].contains("个人题库"));
    let config = app.root.join("学习 资料/kaoyan-config.json");
    assert!(!config.exists());

    app.app.accept.store(true, Ordering::SeqCst);
    let connected = app.call(Tool::Setup, Some(paths.clone()));
    assert_eq!(field(&connected, "kaoyan"), Some("connected"));
    let written = format!(
        "{{\n  \"profilePath\": {},\n  \"skillsRoot\": {}\n}}\n",
        js::to_json(&paths.profile_path),
        js::to_json(&paths.skills_root)
    );
    assert_eq!(fs::read_to_string(&config).unwrap(), written);
    assert_eq!(field(&app.assistant.setup(), "kaoyan"), Some("existing"));
    let summary = app.call(Tool::StudySummary, None);
    assert_eq!(summary.keys().collect::<Vec<_>>(), ["as_of", "enabled_subjects", "counts", "weekly_sheets"]);
    Diagnostics::new(app.root.join("应用数据"), "1.0.0").record(Phase::Backup, Status::Failed, Some("ENOSPC"), Some("op"));
    let diagnostics = app.call(Tool::Diagnostics, None);
    let record = &diagnostics.get("records").and_then(Value::as_array).unwrap()[0];
    assert_eq!(record.as_object().unwrap().keys().collect::<Vec<_>>(), ["at", "phase", "status", "code"]);
    let told = js::to_json(&Value::Array([connected, summary, diagnostics].map(Value::Object).into()));
    for secret in ["个人题库", "应用数据", "学习 资料", "profile.json", "secret"] {
        assert!(!told.contains(secret), "{secret}: {told}");
    }

    // 停掉再恢复，换新的端点和口令。
    app.assistant.stop();
    assert!(app.offline());
    app.assistant.resume();
    assert!(!app.offline() && fs::read_to_string(app.grant()).unwrap() != grant);

    // 换了资料库：旧授权失效，也不会自动授给新库。
    let other = app.root.join("另一个库");
    fs::create_dir(&other).unwrap();
    let first = app.host.space.lock().replace(Space::open(&other));
    assert!(app.offline() && !state("status").enabled);
    app.assistant.stop();
    app.assistant.resume();
    assert!(!state("status").enabled && app.offline());
    *app.host.space.lock() = first;
    app.assistant.resume();
    assert!(state("status").enabled && !app.offline());

    assert_eq!(state("disable").message, Some("已关闭 MCP。如果曾把配置粘贴到其他软件，需要自己删除。"));
    assert!(!app.grant().exists() && app.offline());
    assert_eq!(app.codex().trim(), OTHER.trim());
}

#[test]
fn an_unconfirmed_library_is_out_of_reach() {
    let app = Fixture::new();
    app.app.unconfirmed.store(true, Ordering::SeqCst);
    assert!(app.assistant.setup().has("error"));
    let refused = app.assistant.access("codex").unwrap();
    assert!(!refused.enabled && refused.error.is_some());
    assert!(!app.grant().exists() && app.codex() == OTHER);

    app.app.unconfirmed.store(false, Ordering::SeqCst);
    assert!(app.assistant.access("codex").unwrap().enabled);
    app.app.unconfirmed.store(true, Ordering::SeqCst);
    assert!(app.offline() && !app.assistant.access("status").unwrap().enabled);
}

/// 发一行，读到对端关闭为止。
fn exchange(mut stream: Stream, line: &[u8]) -> String {
    let _ = std::io::Write::write_all(&mut stream, line);
    let mut reply = String::new();
    let _ = stream.read_to_string(&mut reply);
    reply
}

#[test]
fn channel_refuses_strangers() {
    let app = Fixture::new();
    app.assistant.access("codex").unwrap();
    let grant = js::parse_json(&fs::read_to_string(app.grant()).unwrap()).unwrap();
    let secret = grant.get("secret").and_then(Value::as_str).unwrap();
    let send = |line: String| exchange(app.connect(), line.as_bytes());
    let request = |secret: &str, name: &str, rest: &str| format!("{{\"secret\":\"{secret}\",\"name\":\"{name}\"{rest}}}\n");

    assert!(send(request(secret, "workbench_status", "")).starts_with("{\"workspace\":\"ready\""));
    assert_eq!(send(request("guess", "workbench_status", "")), "");
    assert_eq!(send(request(secret, "toString", "")), "");
    assert_eq!(send(request(secret, "workbench_status", ",\"paths\":null")), "");
    assert_eq!(send("[]\n".into()), "");
    assert_eq!(send("null\n".into()), "{\"error\":\"操作未完成，请在工作台中查看当前资料库和配置状态。\"}\n");
    assert!(send("{\n".into()).starts_with("{\"error\""));
    assert_eq!(send(format!("{}{}", " ".repeat(8192), request(secret, "workbench_status", ""))), "");

    // 同时最多八个连接，一直不说话的五秒后断开。
    let started = Instant::now();
    let idle: Vec<_> = (0..8).map(|_| app.connect()).collect();
    assert_eq!(exchange(app.connect(), b""), "");
    assert!(started.elapsed().as_secs() < 4);
    for stream in idle {
        assert_eq!(exchange(stream, b""), "");
    }
    assert!(started.elapsed().as_secs() >= 4);
    assert!(!app.offline());
}

/// 两份答案都由旧版代码给出，Windows 那份按 Windows 的路径规则录制。
#[test]
fn matches_recorded_answers() {
    let recorded = if cfg!(windows) { include_str!("cases_windows.json") } else { include_str!("cases.json") };
    let cases = js::parse_json(recorded).unwrap();
    let list = |key| cases.get(key).and_then(Value::as_array).unwrap();
    for case in list("codex") {
        let of = |key| case.get(key).and_then(Value::as_str);
        let command = case.get("command").unwrap();
        let part = |key| command.get(key).and_then(Value::as_str).unwrap().to_owned();
        let command = McpCommand { command: part("command"), script: Some(part("script")), grant: part("grant") };
        let source = of("source").unwrap();
        let result = edit_codex(source, &command, case.get("remove").and_then(Value::as_bool).unwrap());
        match (result, of("next")) {
            (Ok(next), Some(expected)) => assert_eq!(next, expected, "{source:?}"),
            (Err(error), None) => {
                assert_eq!(error.to_string().contains("已存在自定义"), of("error") == Some("custom"), "{source:?}: {error}");
            }
            (result, expected) => panic!("{source:?}: {result:?} != {expected:?}"),
        }
    }
    for case in list("suggestions") {
        let name = case.get("name").and_then(Value::as_str).unwrap();
        let result = parse_suggestion(Tool::parse(name), case.get("args"));
        let found = match result {
            Err(BadArguments) => Value::Bool(false),
            Ok(None) => Value::Null,
            Ok(Some(paths)) => js::parse_json(&js::to_json(&paths)).unwrap(),
        };
        assert_eq!(js::to_json(&found), js::to_json(case.get("result").unwrap()), "{name} {:?}", case.get("args"));
    }
}

/// 旧安装写下的段落换成新的启动命令，撤销后只剩用户自己的内容。
#[test]
fn replaces_blocks_written_by_the_old_install() {
    let grant = PathBuf::from(native("/home/u/应用 数据/agent-access.json"));
    let installed = |script: &str| McpCommand { command: native("/opt/old/workbench"), script: Some(native(script)), grant: text(&grant) };
    let old = installed("/opt/old/resources/dist/mcp.cjs");
    let new = McpCommand::new(Path::new(&native("/opt/new/workbench-mcp")), &grant);
    let written = edit_codex(OTHER, &old, false).unwrap();
    let replaced = edit_codex(&written, &new, false).unwrap();
    assert!(replaced.starts_with(OTHER) && !replaced.contains("ELECTRON") && replaced.contains(&js::to_json(&new.command)));
    assert_eq!(edit_codex(&written, &new, true).unwrap().trim(), OTHER.trim());
    assert_eq!(edit_codex(&replaced, &new, true).unwrap().trim(), OTHER.trim());

    for changed in ["/opt/old//resources/dist/mcp.cjs", "/opt/old/./dist/mcp.cjs", "/opt/old/../dist/mcp.cjs"] {
        let edited = edit_codex(OTHER, &installed(changed), false).unwrap();
        assert!(edit_codex(&edited, &new, false).is_err() && edit_codex(&edited, &new, true).is_err(), "{changed}");
    }
}
