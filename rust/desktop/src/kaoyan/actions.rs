//! 受控写回：7 个动作各自对应一个白名单内的 skill 原生命令行。
//! 工作台只在临时目录里写输入文件，用户工作区的 CSV/JSON/MD 只由这些命令行修改。

use super::process::{self, Event, Launch, pump, wait_closed};
use super::{KaoyanConfig, KaoyanSetup};
use parking_lot::Mutex;
use serde::Serialize;
use std::fs;
use std::io::{self, ErrorKind};
use std::path::{Path, PathBuf};
use std::process::{ExitStatus, Stdio};
use std::sync::Arc;
use std::sync::mpsc;
use std::time::{Duration, Instant};
use workbench_core::js::{self, Object, Value};
use workbench_core::runtime::paths::real_path;
use workbench_core::runtime::verified_copy::hash_file;

const VOCAB_FIELDS: [&str; 8] = ["word", "result", "session_id", "phase", "quiz_type", "answer", "expected", "error_type"];
/// 只录词条本身。掌握等级、次数和复习日期由官方脚本决定。
const VOCAB_ENTRY_FIELDS: [&str; 4] = ["word", "meaning", "pos", "source"];
const VOCAB_ENTRY_LIMIT: usize = 500;
const READING_STATUSES: [&str; 3] = ["重做已对", "重做仍错", "未重做"];
const READING_EXAMS: [&str; 3] = ["en1", "en2", "待确认"];
const READING_MODULES: [&str; 4] = ["阅读", "完型", "新题型", "翻译"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Action {
    VocabGrade,
    VocabUpsert,
    MajorFeedback,
    ReadingRedo,
    PoliticsUpsert,
    MathManifest,
    WeeklyBuild,
}

impl Action {
    const ALL: [Self; 7] = [
        Self::VocabGrade,
        Self::VocabUpsert,
        Self::MajorFeedback,
        Self::ReadingRedo,
        Self::PoliticsUpsert,
        Self::MathManifest,
        Self::WeeklyBuild,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            Self::VocabGrade => "vocab-grade",
            Self::VocabUpsert => "vocab-upsert",
            Self::MajorFeedback => "major-feedback",
            Self::ReadingRedo => "reading-redo",
            Self::PoliticsUpsert => "politics-upsert",
            Self::MathManifest => "math-manifest",
            Self::WeeklyBuild => "weekly-build",
        }
    }

    pub fn parse(text: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|action| action.as_str() == text)
    }

    /// 绑定的科目。周测由命令行按 profile 的启用科目自己抽题。
    pub fn subject(self) -> Option<&'static str> {
        match self {
            Self::VocabGrade | Self::VocabUpsert => Some("vocab"),
            Self::MajorFeedback => Some("major"),
            Self::ReadingRedo => Some("reading"),
            Self::PoliticsUpsert => Some("politics"),
            Self::MathManifest => Some("math"),
            Self::WeeklyBuild => None,
        }
    }

    /// 相对 skillsRoot 的脚本，白名单的唯一来源。
    fn script(self) -> &'static str {
        match self {
            Self::VocabGrade | Self::VocabUpsert => "skills/kaoyan-vocab/scripts/review.py",
            Self::MajorFeedback => "skills/kaoyan-major-recite/scripts/review.py",
            Self::ReadingRedo => "skills/kaoyan-reading/scripts/stats.py",
            Self::PoliticsUpsert => "skills/kaoyan-politics/scripts/politics.py",
            Self::MathManifest => "skills/kaoyan-math-review/scripts/local_store.py",
            Self::WeeklyBuild => "skills/kaoyan-weekly-review/scripts/weekly_review.py",
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub struct ParsedAction {
    pub action: Action,
    pub body: Object,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Rejection {
    pub status: u16,
    pub code: &'static str,
    pub message: String,
}

fn rejected(status: u16, code: &'static str, message: impl Into<String>) -> Rejection {
    Rejection { status, code, message: message.into() }
}

fn filled(value: Option<&Value>) -> bool {
    value.and_then(Value::as_str).is_some_and(|text| !js::trim(text).is_empty())
}

/// `/^\d{4}-\d{2}-\d{2}$/`
fn is_iso_date(text: &str) -> bool {
    text.len() == 10 && text.bytes().enumerate().all(|(i, byte)| if i == 4 || i == 7 { byte == b'-' } else { byte.is_ascii_digit() })
}

fn is_integer(value: Option<&Value>) -> bool {
    value.and_then(Value::as_f64).is_some_and(|number| number.is_finite() && number.fract() == 0.0)
}

/// 记录数组：每项含 `required` 里的非空文字，且只有 `allowed` 里的文字字段。
fn check_records(records: &[Value], required: &[&str], allowed: &[&str], missing: &str, label: &str) -> Result<(), Rejection> {
    for record in records {
        let record = record.as_object().filter(|record| required.iter().all(|key| filled(record.get(key))));
        let record = record.ok_or_else(|| rejected(400, "BAD_REQUEST", missing))?;
        if record.iter().any(|(key, value)| !allowed.contains(&key) || value.as_str().is_none()) {
            let message = format!("{label}只允许字段 {}，且值必须是字符串", allowed.join(", "));
            return Err(rejected(400, "BAD_REQUEST", message));
        }
    }
    Ok(())
}

/// 边界校验：路径段对应动作，请求体只接受该动作允许的形状。
pub fn parse_action_request(segment: &str, body: &Value) -> Result<ParsedAction, Rejection> {
    let action = Action::parse(segment).ok_or_else(|| rejected(404, "NOT_FOUND", "Not Found"))?;
    let bad = |message: &str| rejected(400, "BAD_REQUEST", message);
    let body = body.as_object().ok_or_else(|| bad("请求体必须是 JSON 对象"))?;
    let records = || body.get("records").and_then(Value::as_array).filter(|records| !records.is_empty());
    let mut year = None;
    match action {
        Action::VocabGrade => {
            let records = records().ok_or_else(|| bad("records 必须是非空数组"))?;
            let missing = "records 每项必须包含字符串 word、result 与 session_id";
            check_records(records, &["word", "result", "session_id"], &VOCAB_FIELDS, missing, "评分记录")?;
        }
        Action::VocabUpsert => {
            let records = records()
                .filter(|records| records.len() <= VOCAB_ENTRY_LIMIT)
                .ok_or_else(|| bad(&format!("records 必须是 1 到 {VOCAB_ENTRY_LIMIT} 项的数组")))?;
            let missing = "records 每项必须包含字符串 word 与 meaning";
            check_records(records, &["word", "meaning"], &VOCAB_ENTRY_FIELDS, missing, "难词录入")?;
        }
        Action::MajorFeedback => {
            if !body.get("date").and_then(Value::as_str).is_some_and(is_iso_date) {
                return Err(bad("date 必须是 YYYY-MM-DD"));
            }
            if !filled(body.get("batch_id")) {
                return Err(bad("batch_id 必须是非空字符串"));
            }
            if body.has("plan_id") && !filled(body.get("plan_id")) {
                return Err(bad("plan_id 必须是非空字符串"));
            }
            let entries = body.get("entries").and_then(Value::as_array).filter(|entries| !entries.is_empty());
            let valid = |entry: &Value| {
                filled(entry.get("id"))
                    && filled(entry.get("rating"))
                    && entry.get("expected_version").and_then(Value::as_f64).and_then(js::safe_integer).is_some_and(|version| version >= 1)
                    && entry.get("complete").and_then(Value::as_bool).is_some()
            };
            if !entries.ok_or_else(|| bad("entries 必须是非空数组"))?.iter().all(valid) {
                return Err(bad("entries 每项必须包含 id、rating、complete 与正整数 expected_version"));
            }
        }
        Action::ReadingRedo => {
            let listed = |key: &str, list: &[&str]| body.get(key).and_then(Value::as_str).is_some_and(|text| list.contains(&text));
            if !filled(body.get("year")) && !is_integer(body.get("year")) {
                return Err(bad("year 必须是非空字符串或整数"));
            }
            if !listed("status", &READING_STATUSES) {
                return Err(bad(&format!("status 必须是 {}", READING_STATUSES.join("、"))));
            }
            if body.has("exam") && !listed("exam", &READING_EXAMS) {
                return Err(bad("exam 必须是 en1、en2 或 待确认"));
            }
            if !listed("module", &READING_MODULES) {
                return Err(bad(&format!("module 必填，且必须是 {}", READING_MODULES.join("、"))));
            }
            if !filled(body.get("unit")) {
                return Err(bad("unit 必填，且必须是非空字符串"));
            }
            if body.get("variant").is_some_and(|variant| variant.as_str().is_none()) {
                return Err(bad("variant 必须是字符串"));
            }
            if !is_integer(body.get("item")) {
                return Err(bad("item 必填，且必须是整数"));
            }
            year = body.get("year").and_then(Value::as_f64).map(js::number_to_string);
        }
        Action::PoliticsUpsert => {
            let records = records().filter(|records| records.iter().all(|record| record.as_object().is_some()));
            let records = records.ok_or_else(|| bad("records 必须是非空对象数组"))?;
            if records.iter().any(|record| record.get("confirmed") != Some(&Value::Bool(true))) {
                return Err(rejected(400, "NOT_CONFIRMED", "记录未明确 confirmed=true；不得写入暂定诊断"));
            }
        }
        Action::MathManifest => {
            if body.get("manifest").and_then(Value::as_object).is_none() {
                return Err(bad("manifest 必须是 JSON 对象"));
            }
        }
        Action::WeeklyBuild => {
            if body.get("now").is_some_and(|now| !now.as_str().is_some_and(is_iso_date)) {
                return Err(bad("now 必须是 YYYY-MM-DD"));
            }
        }
    }
    let mut body = body.clone();
    if let Some(year) = year {
        body.set("year", year);
    }
    Ok(ParsedAction { action, body })
}

fn json_lines(records: Option<&Value>) -> String {
    let lines: Vec<_> = records.and_then(Value::as_array).unwrap_or_default().iter().map(js::to_json).collect();
    lines.join("\n") + "\n"
}

/// 脚本路径之后的业务参数，以及要写进输入文件的内容。
fn cli_input(parsed: &ParsedAction, input: &Path, workspace: &Object, env: &process::Env) -> (Vec<std::ffi::OsString>, Option<String>) {
    let ParsedAction { action, body } = parsed;
    let text = |key: &str| body.get(key).and_then(Value::as_str);
    let path_of = |key: &str| workspace.get("paths").and_then(|paths| paths.get(key)).and_then(Value::as_str);
    let mut args: Vec<std::ffi::OsString> = Vec::new();
    let mut push = |items: &[&std::ffi::OsStr]| args.extend(items.iter().map(|&item| item.to_owned()));
    let content = match action {
        Action::VocabGrade => {
            push(&["grade-batch".as_ref(), "--input".as_ref(), input.as_ref()]);
            Some(json_lines(body.get("records")))
        }
        Action::VocabUpsert | Action::PoliticsUpsert => {
            push(&["upsert".as_ref(), "--input".as_ref(), input.as_ref()]);
            Some(json_lines(body.get("records")))
        }
        Action::MajorFeedback => {
            #[derive(Serialize)]
            struct Feedback<'a> {
                op: &'a str,
                date: Option<&'a Value>,
                batch_id: Option<&'a Value>,
                #[serde(skip_serializing_if = "Option::is_none")]
                plan_id: Option<&'a str>,
                entries: Option<&'a Value>,
            }
            let plan_id = text("plan_id").map(js::trim).filter(|plan| !plan.is_empty());
            push(&["--input".as_ref(), input.as_ref()]);
            // major_store 可以是非默认文件名，不能用 KAOYAN_MAJOR_DATA_DIR 代替。
            push(&["--store".as_ref(), path_of("major").unwrap_or_default().as_ref()]);
            let (date, batch_id, entries) = (body.get("date"), body.get("batch_id"), body.get("entries"));
            Some(js::to_json(&Feedback { op: "feedback", date, batch_id, plan_id, entries }))
        }
        Action::ReadingRedo => {
            push(&["update-redo".as_ref()]);
            let item = body.get("item").and_then(Value::as_f64).map(js::number_to_string);
            let flags = [
                ("--exam", text("exam")),
                ("--year", text("year")),
                ("--module", text("module")),
                ("--unit", text("unit")),
                ("--variant", text("variant")),
                ("--item", item.as_deref()),
                ("--status", text("status")),
            ];
            for (flag, value) in flags {
                if let Some(value) = value {
                    push(&[flag.as_ref(), value.as_ref()]);
                }
            }
            None
        }
        Action::MathManifest => {
            push(&["--manifest".as_ref(), input.as_ref()]);
            body.get("manifest").map(js::to_json)
        }
        Action::WeeklyBuild => {
            let profile = workspace.get("profile").and_then(Value::as_str).unwrap_or_default();
            push(&["build".as_ref(), "--config".as_ref(), profile.as_ref()]);
            push(&["--output-dir".as_ref(), path_of("weekly").unwrap_or_default().as_ref()]);
            let test_date = (process::var(env, "WORKBENCH_ALLOW_TEST_CLOCK") == "1").then(|| process::var(env, "WORKBENCH_TEST_DATE"));
            if let Some(now) = text("now").or(test_date.filter(|date| is_iso_date(date))) {
                push(&["--now".as_ref(), now.as_ref()]);
            }
            if let Some(store) = path_of("major").filter(|store| !store.is_empty()) {
                push(&["--major-store".as_ref(), store.as_ref()]);
            }
            None
        }
    };
    (args, content)
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct CliInvocation {
    pub exit_code: i64,
    pub stdout: String,
    pub stderr: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub timed_out: Option<bool>,
}

/// CLI 非 0 退出对应的 HTTP 状态与错误码。消息保留 CLI 原文。
pub(super) fn cli_failure(cli: &CliInvocation) -> (u16, &'static str, String) {
    let text = [&cli.stderr, &cli.stdout].into_iter().map(|output| js::trim(output)).find(|output| !output.is_empty());
    let text = text.map_or_else(|| format!("CLI 退出码 {}", cli.exit_code), str::to_owned);
    let both = format!("{}\n{}", cli.stderr, cli.stdout);
    // `/无法获取[^：:\n]*写锁/`
    let lock_busy =
        both.split("无法获取").skip(1).any(|rest| rest.split(['：', ':', '\n']).next().is_some_and(|head| head.contains("写锁")));
    let (status, code) = if both.contains("答案版本已变化") {
        (409, "VERSION_CONFLICT")
    } else if lock_busy || both.contains("存在未完成或正在执行的评分") {
        (409, "LOCK_CONFLICT")
    } else if both.contains("目标记录数量应为 1") {
        (409, "RECORD_COUNT")
    } else if both.contains("confirmed=true") {
        (400, "NOT_CONFIRMED")
    } else if both.contains("CONFLICT:") {
        (409, "MANIFEST_CONFLICT")
    } else {
        (409, "CLI_REJECTED")
    };
    (status, code, text)
}

/// 白名单脚本必须就在 skillsRoot 里的固定位置，解开符号链接后也不能跑到别处。
fn resolve_script(skills_root: &str, action: Action) -> Option<PathBuf> {
    let root = real_path(Path::new(skills_root)).ok()?;
    let expected = action.script().split('/').fold(root, |path, part| path.join(part));
    let script = real_path(&expected).ok()?;
    (script == expected && script.is_file()).then_some(script)
}

pub(super) enum CliRun {
    Done(CliInvocation),
    /// 没有可用的解释器。
    Missing(String),
}

/// 只执行一次官方 CLI。调用方持有队列，负责写前检查、操作记录与写后核对。
/// 出错时返回的是错误文字；`before_launch` 成功之后命令可能已经运行过。
pub(super) fn run_action(
    parsed: &ParsedAction,
    config: &KaoyanConfig,
    workspace: &Object,
    setup: &KaoyanSetup,
    before_launch: impl FnOnce() -> io::Result<()>,
) -> Result<CliRun, String> {
    let script = resolve_script(&config.skills_root, parsed.action).ok_or("白名单脚本缺失或路径越界")?;
    let launch = match process::resolve_launch(setup.python.as_deref(), config.python_path.as_deref(), &setup.env) {
        Ok(launch) => launch,
        Err(message) => return Ok(CliRun::Missing(message)),
    };
    let mut builder = tempfile::Builder::new();
    builder.prefix("workbench-kaoyan-action-");
    #[cfg(unix)]
    builder.permissions(std::os::unix::fs::PermissionsExt::from_mode(0o700));
    let dir = builder.tempdir().map_err(|error| error.to_string())?;
    let has_records = parsed.body.get("records").and_then(Value::as_array).is_some();
    let input = dir.path().join(if has_records { "input.jsonl" } else { "input.json" });
    let (args, content) = cli_input(parsed, &input, workspace, &setup.env);
    if let Some(content) = content {
        fs::write(&input, content).map_err(|error| error.to_string())?;
    }
    let expected = workspace.get("scripts").and_then(|scripts| scripts.get(parsed.action.subject().unwrap_or("weekly")));
    let actual = hash_file(&script, None).map_err(|error| error.to_string())?.sha256;
    if expected.and_then(Value::as_str) != Some(actual.as_str()) {
        return Err("脚本版本已变化，请重新连接".into());
    }
    before_launch().map_err(|error| error.to_string())?;

    let profile = workspace.get("profile").and_then(Value::as_str);
    let env = process::python_env(&setup.env, profile, workspace.get("paths").and_then(Value::as_object));
    Ok(run_cli(&launch, &script, &args, dir.path(), &env, setup.cli_timeout))
}

fn run_cli(launch: &Launch, script: &Path, args: &[std::ffi::OsString], cwd: &Path, env: &process::Env, timeout: Duration) -> CliRun {
    let spawned = process::command(&launch.command, env)
        .args(launch.prefix_args)
        .arg("-B")
        .arg(script)
        .args(args)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn();
    let mut child = match spawned {
        Ok(child) => child,
        Err(error) if error.kind() == ErrorKind::NotFound => return CliRun::Missing(format!("未找到 Python 解释器：{}", launch.command)),
        Err(error) => {
            let stderr = format!("无法启动 Python 解释器：{error}");
            return CliRun::Done(CliInvocation { exit_code: -1, stdout: String::new(), stderr, timed_out: None });
        }
    };
    let (events, received) = mpsc::channel();
    let collect = |pipe: Option<Box<dyn io::Read + Send>>| {
        let (output, events) = (Arc::new(Mutex::new(Vec::new())), events.clone());
        let sink = output.clone();
        pump(pipe, move |chunk| match chunk {
            Some(chunk) => sink.lock().extend_from_slice(chunk),
            None => {
                let _ = events.send(Event::Closed);
            }
        });
        output
    };
    let stdout = collect(child.stdout.take().map(|pipe| Box::new(pipe) as _));
    let stderr = collect(child.stderr.take().map(|pipe| Box::new(pipe) as _));
    let mut open = 2;
    let mut status: Option<ExitStatus> = wait_closed(&mut child, &received, &mut open, Instant::now() + timeout);
    let timed_out = status.is_none();
    if timed_out {
        process::stop_tree(&mut child);
        status = wait_closed(&mut child, &received, &mut open, Instant::now() + Duration::from_secs(2));
    }
    let text = |output: &Mutex<Vec<u8>>| String::from_utf8_lossy(&output.lock()).into_owned();
    let (stdout, mut stderr) = (text(&stdout), text(&stderr));
    if let Some(signal) = status.and_then(process::signal_name) {
        stderr.push_str(&format!("\nCLI 被信号 {signal} 终止（可能超时 {}ms）", timeout.as_millis()));
    }
    let exit_code = status.and_then(process::exit_code).unwrap_or(-1);
    CliRun::Done(CliInvocation { exit_code, stdout, stderr, timed_out: Some(timed_out) })
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 数据由 `rust/cases/kaoyan-actions.mjs` 写出。
    #[test]
    fn parses_requests_like_the_fixture() {
        let cases = js::parse_json(include_str!("actions_cases.json")).unwrap();
        let cases = cases.get("cases").and_then(Value::as_array).unwrap();
        assert!(cases.len() > 400);
        for case in cases {
            let text = |key: &str| case.get(key).and_then(Value::as_str);
            let got = parse_action_request(text("segment").unwrap(), case.get("body").unwrap());
            let got = got
                .map(|parsed| (parsed.action.as_str(), js::to_json(&parsed.body)))
                .map_err(|no| (f64::from(no.status), no.code, no.message));
            let accepted = |body: String| Ok((text("segment").unwrap(), body));
            let expected = match case.get("ok") {
                Some(Value::Bool(true)) => accepted(js::to_json(case.get("body").unwrap())),
                Some(body) => accepted(body.as_str().unwrap().to_owned()),
                None => {
                    Err((case.get("status").and_then(Value::as_f64).unwrap(), text("code").unwrap(), text("message").unwrap().to_owned()))
                }
            };
            assert_eq!(got, expected, "{}", js::to_json(case));
        }
    }

    fn weekly_args(body: &str, env: &[(&str, &str)]) -> Vec<String> {
        let env = env.iter().map(|(key, value)| ((*key).into(), (*value).into())).collect();
        let parsed = parse_action_request("weekly-build", &js::parse_json(body).unwrap()).unwrap();
        let paths: Object = [("weekly", "weekly-reviews")].into_iter().collect();
        let workspace: Object = [("profile", Value::from("profile.json")), ("paths", Value::from(paths))].into_iter().collect();
        let (args, _) = cli_input(&parsed, Path::new("input.json"), &workspace, &env);
        args.into_iter().map(|arg| arg.into_string().unwrap()).collect()
    }

    #[test]
    fn the_test_date_only_applies_when_the_test_clock_is_allowed() {
        let date = ("WORKBENCH_TEST_DATE", "2000-01-01");
        let plain = ["build", "--config", "profile.json", "--output-dir", "weekly-reviews"];
        assert_eq!(weekly_args("{}", &[date]), plain);
        assert_eq!(weekly_args("{}", &[date, ("WORKBENCH_ALLOW_TEST_CLOCK", "0")]), plain);
        assert_eq!(weekly_args("{}", &[date, ("WORKBENCH_ALLOW_TEST_CLOCK", "1")]).get(5..).unwrap(), ["--now", "2000-01-01"]);
        assert_eq!(weekly_args(r#"{"now":"2026-12-25"}"#, &[]).get(5..).unwrap(), ["--now", "2026-12-25"]);
    }

    #[test]
    fn maps_cli_output_to_conflict_codes() {
        let code = |exit_code, stderr: &str, stdout: &str| {
            let cli = CliInvocation { exit_code, stdout: stdout.into(), stderr: stderr.into(), timed_out: None };
            cli_failure(&cli)
        };
        assert_eq!(code(1, "答案版本已变化\n", "").1, "VERSION_CONFLICT");
        assert_eq!(code(1, "无法获取本地错题库写锁", "").1, "LOCK_CONFLICT");
        assert_eq!(code(1, "无法获取：写锁", "").1, "CLI_REJECTED");
        assert_eq!(code(1, "", "存在未完成或正在执行的评分").1, "LOCK_CONFLICT");
        assert_eq!(code(1, "目标记录数量应为 1，实际 0", "").1, "RECORD_COUNT");
        assert_eq!(code(1, "需要 confirmed=true", "").0, 400);
        assert_eq!(code(1, "", "CONFLICT: 基线").1, "MANIFEST_CONFLICT");
        assert_eq!(code(3, "  ", " "), (409, "CLI_REJECTED", "CLI 退出码 3".to_owned()));
    }
}
