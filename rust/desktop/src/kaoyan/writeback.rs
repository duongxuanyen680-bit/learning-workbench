//! 写回的次序：核对快照，先落盘待核对记录，执行一次命令行，回读核对，再删记录。
//! 只在 `KaoyanService` 的串行队列里使用，生命周期与当前配置一致。

use super::actions::{Action, CliInvocation, CliRun, ParsedAction, cli_failure, run_action};
use super::{BridgeOptions, BridgeResult, KaoyanBridge, KaoyanConfig, KaoyanSetup, Method, Snapshot};
use serde::Serialize;
use std::collections::BTreeMap;
use std::fs::{self, OpenOptions};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use workbench_core::dal::sha256_hex;
use workbench_core::http::Response;
use workbench_core::js::{self, Object, Value};
use workbench_core::runtime::data_files::KAOYAN_PENDING_FILE;

const UNREADABLE_PENDING: &str = "无法读取待核对记录，请检查工作台数据目录";

fn failure(status: u16, code: &str, message: &str, request_id: Option<&str>, cli: Option<&CliInvocation>) -> Response {
    #[derive(Serialize)]
    struct Detail<'a> {
        code: &'a str,
        message: &'a str,
    }
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Body<'a> {
        error: Detail<'a>,
        outcome: &'a str,
        #[serde(skip_serializing_if = "Option::is_none")]
        request_id: Option<&'a str>,
        #[serde(skip_serializing_if = "Option::is_none")]
        cli: Option<&'a CliInvocation>,
    }
    let outcome = match (code, status) {
        ("UNCERTAIN", _) => "uncertain",
        (_, 409) => "conflict",
        _ => "failed",
    };
    Response::json_with(status, &Body { error: Detail { code, message }, outcome, request_id, cli })
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Done<'a> {
    ok: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    action: Option<&'a str>,
    request_id: &'a str,
    outcome: &'a str,
    #[serde(skip_serializing_if = "Option::is_none")]
    cli: Option<CliInvocation>,
    model: Object,
}

fn stale() -> Response {
    failure(409, "STALE_WORKSPACE", "工作区或路径已变化，请刷新并重新核对目标", None, None)
}

fn uncertain(id: &str, cli: Option<&CliInvocation>) -> Response {
    let message = format!("结果待核对，已暂停写回。到设置里点「核对原题库」，操作编号 {id}");
    failure(409, "UNCERTAIN", &message, Some(id), cli)
}

fn date_changed() -> Response {
    failure(409, "DATE_CHANGED", "业务日期已变化，请刷新并重新确认", None, None)
}

fn bridge_failure(result: BridgeResult) -> Response {
    let (code, message) = match result {
        BridgeResult::PythonMissing(message) => ("PYTHON_MISSING", message),
        BridgeResult::Error(message) => ("BAD_REQUEST", message),
        BridgeResult::Ok(_) => return stale(),
    };
    failure(400, code, &message, None, None)
}

/// 读一次快照，读不到时直接给出响应。
fn read(bridge: &KaoyanBridge, method: Method, config: &KaoyanConfig, options: &BridgeOptions) -> Result<Box<Snapshot>, Response> {
    match bridge.request(method, config, options) {
        BridgeResult::Ok(snapshot) => Ok(snapshot),
        other => Err(bridge_failure(other)),
    }
}

fn text<'a>(object: &'a Object, key: &str) -> &'a str {
    object.get(key).and_then(Value::as_str).unwrap_or_default()
}

fn flag(evidence: Option<&Object>, key: &str) -> bool {
    evidence.and_then(|evidence| evidence.get(key)).and_then(Value::as_bool) == Some(true)
}

/// 待核对记录里的写回目标确实发生了。记录缺字段时为 None。
fn confirmed(record: &Object, snapshot: &Snapshot) -> Option<bool> {
    let proof = snapshot.evidence.as_ref();
    if !flag(proof, "matched")
        || record.get("fingerprint") != snapshot.workspace.get("fingerprint")
        || record.get("inputHash") == snapshot.inspect.get("input_hash")
    {
        return Some(false);
    }
    let check = record.get("check")?;
    if check.get("action").and_then(Value::as_str) != Some(Action::VocabGrade.as_str()) {
        return Some(true);
    }
    // 只核对计次，评分与排程仍完全交给官方脚本。
    let records = check.get("body")?.get("records")?.as_array()?;
    let count =
        |counts: Option<&Value>, i: usize| counts.and_then(Value::as_array).and_then(|counts| counts.get(i)).and_then(Value::as_f64);
    Some(records.iter().enumerate().all(|(i, item)| {
        let added = if item.get("phase").and_then(Value::as_str) == Some("repair") { 0.0 } else { 1.0 };
        count(record.get("counts"), i).is_some_and(|before| count(proof.and_then(|proof| proof.get("counts")), i) == Some(before + added))
    }))
}

/// 独占创建并落盘，记录已经存在时失败。
fn create_pending(path: &Path, record: &Object) -> io::Result<()> {
    let mut options = OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    let mut file = options.open(path)?;
    file.write_all(js::to_json(record).as_bytes())?;
    file.sync_all()
}

pub(super) struct Writeback {
    file: PathBuf,
    session: String,
    verified: String,
    /// 本次会话已核对过的操作编号和它的内容摘要。
    completed: BTreeMap<String, String>,
}

impl Writeback {
    pub fn new(data_dir: &Path) -> Self {
        let (verified, completed) = Default::default();
        Self { file: data_dir.join(KAOYAN_PENDING_FILE), session: js::random_uuid(), verified, completed }
    }

    fn id(&self, snapshot: &Snapshot) -> String {
        sha256_hex(&js::to_json(&[self.session.as_str(), text(&snapshot.workspace, "fingerprint")]))
    }

    fn pending(&self) -> io::Result<Option<Object>> {
        let bytes = match fs::read(&self.file) {
            Ok(bytes) => bytes,
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(None),
            Err(error) => return Err(error),
        };
        let filled = |value: Option<&Value>| value.and_then(Value::as_str).is_some_and(|text| !text.is_empty());
        match js::parse_json(&String::from_utf8_lossy(&bytes)) {
            Some(Value::Object(record))
                if filled(record.get("requestId"))
                    && filled(record.get("check").and_then(|check| check.get("action")))
                    && filled(record.get("fingerprint")) =>
            {
                Ok(Some(record))
            }
            _ => Err(io::Error::other("待核对记录损坏")),
        }
    }

    pub fn binding(&self, snapshot: &Snapshot) -> Object {
        let id = self.id(snapshot);
        let pending = match self.pending() {
            Ok(record) => record.map(|record| text(&record, "requestId").to_owned()),
            Err(_) => Some(UNREADABLE_PENDING.to_owned()),
        };
        let mut binding = snapshot.workspace.clone();
        let writable = self.verified == id && pending.is_none();
        binding.set("id", id);
        binding.set("writable", writable);
        if let Some(pending) = pending {
            binding.set("pending", pending);
        }
        binding
    }

    /// 页面用的模型：看板模型加上当前绑定。
    pub fn model(&self, snapshot: Snapshot) -> Object {
        let binding = self.binding(&snapshot);
        let mut model = match snapshot.model {
            Value::Object(model) => model,
            _ => Object::new(),
        };
        model.set("binding", binding);
        model
    }

    pub fn verify(&mut self, bridge: &KaoyanBridge, config: &KaoyanConfig, id: &str, backup: &str) -> io::Result<Response> {
        if js::trim(backup).is_empty() {
            return Ok(failure(400, "BAD_REQUEST", "选择一份题库备份里的 profile.json", None, None));
        }
        let options = BridgeOptions { backup: Some(backup), ..Default::default() };
        let snapshot = match read(bridge, Method::Inspect, config, &options) {
            Ok(snapshot) => snapshot,
            Err(response) => return Ok(response),
        };
        if id != self.id(&snapshot) {
            return Ok(stale());
        }
        if self.pending()?.is_some() {
            return Ok(failure(409, "PENDING", "有待核对的写回，先到设置里核对原题库", None, None));
        }
        self.verified = id.to_owned();
        #[derive(Serialize)]
        struct Verified {
            ok: bool,
        }
        Ok(Response::json(&Verified { ok: true }))
    }

    /// 仅回读，不重放。即使重启了应用也必须在原工作区找到目标结果。
    pub fn reconcile(&mut self, bridge: &KaoyanBridge, config: &KaoyanConfig, id: &str, request_id: &str) -> io::Result<Response> {
        let Some(pending) = self.pending()?.filter(|pending| text(pending, "requestId") == request_id) else {
            return Ok(stale());
        };
        let current = match read(bridge, Method::Inspect, config, &BridgeOptions::default()) {
            Ok(snapshot) => snapshot,
            Err(response) => return Ok(response),
        };
        if id != self.id(&current) || current.workspace.get("fingerprint") != pending.get("fingerprint") {
            return Ok(stale());
        }
        let options = BridgeOptions { check: pending.get("check"), ..Default::default() };
        let BridgeResult::Ok(result) = bridge.request(Method::Refresh, config, &options) else {
            return Ok(uncertain(request_id, None));
        };
        let corrupt = || io::Error::other("待核对记录损坏");
        if self.id(&result) != id || !confirmed(&pending, &result).ok_or_else(corrupt)? {
            return Ok(uncertain(request_id, None));
        }
        fs::remove_file(&self.file)?;
        let check = pending.get("check").map(js::to_json).unwrap_or_default();
        self.completed.insert(request_id.to_owned(), sha256_hex(&check));
        let model = self.model(*result);
        Ok(Response::json(&Done { ok: true, action: None, request_id, outcome: "already_processed", cli: None, model }))
    }

    pub fn execute(
        &mut self,
        bridge: &KaoyanBridge,
        config: &KaoyanConfig,
        setup: &KaoyanSetup,
        parsed: ParsedAction,
    ) -> io::Result<Response> {
        let ParsedAction { action, mut body } = parsed;
        let operation = body.remove("operation").unwrap_or(Value::Null);
        let current = match read(bridge, Method::Inspect, config, &BridgeOptions::default()) {
            Ok(snapshot) => snapshot,
            Err(response) => return Ok(response),
        };
        if let Some(subject) = action.subject() {
            let enabled = current.inspect.get("enabled_subjects").and_then(Value::as_array).unwrap_or_default();
            if !enabled.iter().any(|item| item.as_str() == Some(subject)) {
                let message = format!("科目 {subject} 未在 profile.json 的 enabled_subjects 中启用");
                return Ok(failure(403, "SUBJECT_DISABLED", &message, None, None));
            }
        }
        let id = self.id(&current);
        // `/^[a-zA-Z0-9_-]{1,100}$/`
        let well_formed = |request: &&str| {
            (1..=100).contains(&request.len()) && request.bytes().all(|byte| byte.is_ascii_alphanumeric() || byte == b'_' || byte == b'-')
        };
        let request_id = operation.get("requestId").and_then(Value::as_str).filter(well_formed);
        let Some(request_id) = request_id.filter(|_| operation.get("workspaceId").and_then(Value::as_str) == Some(&id)) else {
            return Ok(stale());
        };
        if let Some(pending) = self.pending()? {
            return Ok(uncertain(text(&pending, "requestId"), None));
        }
        if id != self.verified {
            return Ok(failure(403, "READ_ONLY", "当前只读，先到设置里核验题库备份", None, None));
        }
        let as_of = operation.get("asOf");
        if as_of != current.inspect.get("as_of") {
            return Ok(date_changed());
        }
        if action == Action::WeeklyBuild && body.get("now").is_none_or(Value::is_null) {
            body.set("now", current.inspect.get("as_of").cloned().unwrap_or(Value::Null));
        }
        let parsed = ParsedAction { action, body };
        let check: Object = [("action", Value::from(action.as_str())), ("body", Value::from(parsed.body.clone()))].into_iter().collect();
        let check = Value::from(check);
        let options = BridgeOptions { check: Some(&check), ..Default::default() };
        let before = match read(bridge, Method::Model, config, &options) {
            Ok(snapshot) => snapshot,
            Err(response) => return Ok(response),
        };
        let Some(evidence) = before.evidence.as_ref().filter(|_| self.id(&before) == id) else {
            return Ok(stale());
        };
        if as_of != before.inspect.get("as_of") {
            return Ok(date_changed());
        }
        let matched = flag(Some(evidence), "matched");
        let digest = sha256_hex(&js::to_json(&check));
        let seen = self.completed.get(request_id);
        if seen.is_some_and(|seen| *seen != digest || !matched) {
            return Ok(failure(409, "REQUEST_CONFLICT", "该操作编号已使用，请核对原记录", None, None));
        }
        let repeatable = matches!(action, Action::WeeklyBuild | Action::ReadingRedo | Action::VocabGrade | Action::VocabUpsert);
        if seen.is_some() || (matched && repeatable) {
            let model = self.model(*before);
            let done = Done { ok: true, action: Some(action.as_str()), request_id, outcome: "already_processed", cli: None, model };
            return Ok(Response::json(&done));
        }
        if operation.get("inputHash") != before.inspect.get("input_hash") {
            return Ok(if flag(Some(evidence), "missing") {
                failure(409, "RECORD_COUNT", "目标记录数量应为 1，请刷新并重新选择", None, None)
            } else if action == Action::MajorFeedback {
                failure(409, "VERSION_CONFLICT", "答案版本已变化或题库已更新，刷新后重新确认", None, None)
            } else {
                failure(409, "VERSION_CONFLICT", "题库已更新，刷新后重新确认", None, None)
            });
        }
        // 先落盘再启动 CLI。未能完成核对时保留原请求，禁止再次执行。
        let mut record: Object = [("requestId", Value::from(request_id)), ("check", check.clone())].into_iter().collect();
        for (key, value) in [("fingerprint", before.workspace.get("fingerprint")), ("inputHash", before.inspect.get("input_hash"))] {
            record.set(key, value.cloned().unwrap_or(Value::Null));
        }
        if let Some(counts) = evidence.get("counts") {
            record.set("counts", counts.clone());
        }
        let prepare_failed =
            |message: String| failure(500, "PREPARE_FAILED", &format!("未启动写回：Error: {message}"), Some(request_id), None);
        let mut started = false;
        let run = run_action(&parsed, config, &before.workspace, setup, || {
            create_pending(&self.file, &record)?;
            started = true;
            Ok(())
        });
        let cli = match run {
            Ok(CliRun::Done(cli)) => cli,
            // 解释器在启动前就找不到时记录还没写，删除失败按未启动处理。
            Ok(CliRun::Missing(message)) => {
                return Ok(match fs::remove_file(&self.file) {
                    Ok(()) => failure(400, "PYTHON_MISSING", &message, Some(request_id), None),
                    Err(error) if started => {
                        eprintln!("{error}");
                        uncertain(request_id, None)
                    }
                    Err(error) => prepare_failed(error.to_string()),
                });
            }
            Err(message) if !started => return Ok(prepare_failed(message)),
            Err(_) => return Ok(uncertain(request_id, None)),
        };
        let unsure = uncertain(request_id, Some(&cli));
        let options = BridgeOptions { check: Some(&check), ..Default::default() };
        let after = bridge.request(Method::Refresh, config, &options);
        let BridgeResult::Ok(after) = after else { return Ok(unsure) };
        if cli.timed_out == Some(true)
            || cli.exit_code < 0
            || self.id(&after) != id
            || after.inspect.get("as_of") != as_of
            || after.evidence.is_none()
        {
            return Ok(unsure);
        }
        let changed = after.inspect.get("input_hash") != before.inspect.get("input_hash");
        if cli.exit_code != 0 {
            let (status, code, message) = cli_failure(&cli);
            // 命令行像是中途崩了时不能当作没写过。
            let crashed = code == "CLI_REJECTED" && ["Traceback", "Error:", "中断", "未完成"].iter().any(|sign| cli.stderr.contains(sign));
            if changed || crashed || fs::remove_file(&self.file).is_err() {
                return Ok(unsure);
            }
            return Ok(failure(status, code, &message, Some(request_id), Some(&cli)));
        }
        if !flag(after.evidence.as_ref(), "matched") || (!matched && confirmed(&record, &after) != Some(true)) {
            return Ok(unsure);
        }
        self.completed.insert(request_id.to_owned(), digest);
        if fs::remove_file(&self.file).is_err() {
            return Ok(unsure);
        }
        let outcome = if matched { "already_processed" } else { "written" };
        let model = self.model(*after);
        Ok(Response::json(&Done { ok: true, action: Some(action.as_str()), request_id, outcome, cli: Some(cli), model }))
    }
}
