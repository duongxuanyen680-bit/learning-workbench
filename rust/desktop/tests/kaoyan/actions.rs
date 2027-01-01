//! 受控写回：成功、冲突、超时、崩溃和对账。

use crate::*;
use std::thread;
use std::time::{Duration, Instant};
use workbench_desktop::kaoyan::{KaoyanService, SaveKaoyanConfigResult};

const GRADE: &str = r#"{"records":[{"word":"obscure","result":"uncertain","session_id":"wo07","phase":"first"}]}"#;
const REDO: &str = r#"{"exam":"en2","year":"2024","module":"新题型","unit":"新题型","variant":"多项对应","item":41,"status":"重做已对"}"#;
const POLITICS: &str = r#"{"confirmed":true,"batch_id":"m3-pol-1","source_version":"2027","source":"自编习题集","source_chapter":"第一章","subject":"马原","qtype":"单选","mapped_unit":"导论","confirmed_concept":"实践观","performance":"单选误选","root_cause":"概念混淆","my_answer":"A","correct_answer":"C","lesson":"区分实践与认识","seen_date":"2026-12-25","attempt_type":"initial","question_no":2,"evidence_paths":"p.jpg"}"#;
const MAIN: &str = "    raise SystemExit(main())";

/// 一道数学错题的写回清单，哈希按看板的规则算好。
fn math_manifest(before: &str, mastery: &str) -> String {
    let code = r"import hashlib, json, sys
day = '2026-12-25'
manifest = {'protocol': 'kaoyan-math-write-manifest-v3', 'batch_id': 'batch-m3', 'operations': [{'kind': 'row', 'stable_key': 'm3|第3题',
    'before': json.loads(sys.argv[1]), 'expected': {'properties': {'题目': '新题', '题号': '3', '题目标识': 'm3|第3题', '卷种': '数学二', '模块': '高等数学',
    '章节': '极限', '错误类型': '计算错误', '掌握等级': sys.argv[2], 'date:首次复盘:start': day, 'date:最近复盘:start': day, '复盘次数': 1},
    'body': '### 作答记录｜' + day + '\n测试'}}]}
text = json.dumps(manifest, ensure_ascii=False, sort_keys=True, separators=(',', ':'))
manifest['manifest_hash'] = hashlib.sha256(text.encode()).hexdigest()
print(json.dumps(manifest, ensure_ascii=False))
";
    python(code, &[before, mastery]).trim().to_owned()
}

fn model(service: &KaoyanService) -> Value {
    get(service, "/api/kaoyan/model")
}

fn post(service: &KaoyanService, action: &str, body: &str) -> (u16, Value) {
    call(service, "POST", &format!("/api/kaoyan/actions/{action}"), body)
}

/// 给请求体加上当前看板的绑定。
fn bound(service: &KaoyanService, body: &str, request_id: &str) -> String {
    let model = model(service);
    let mut operation = Object::new();
    for (key, path) in [("workspaceId", "binding.id"), ("asOf", "as_of"), ("inputHash", "input_hash")] {
        operation.set(key, text(&model, path));
    }
    operation.set("requestId", request_id);
    let mut body = object(&parse(body));
    body.set("operation", operation);
    js::to_json(&body)
}

fn next_id() -> String {
    js::random_uuid()
}

fn post_bound(service: &KaoyanService, action: &str, body: &str) -> (u16, Value) {
    let body = bound(service, body, &next_id());
    post(service, action, &body)
}

fn verify(service: &KaoyanService, profile: &Path) -> (u16, Value) {
    let id = text(&model(service), "binding.id").to_owned();
    call(service, "POST", "/api/kaoyan/verify-backup", &format!(r#"{{"workspaceId":"{id}","backup":{}}}"#, quoted(path_text(profile))))
}

fn reconcile(service: &KaoyanService, request_id: &str) -> (u16, Value) {
    let id = text(&model(service), "binding.id").to_owned();
    call(service, "POST", "/api/kaoyan/reconcile", &format!(r#"{{"workspaceId":"{id}","requestId":"{request_id}"}}"#))
}

/// 复制一份工作区当备份并核验，之后才允许写回。
fn enable_writes(service: &KaoyanService, workspace: &Path, backup: &Path) {
    assert_eq!(at(&model(service), "binding.writable"), Some(&Value::Bool(false)));
    copy_tree(workspace, backup);
    let (status, body) = verify(service, &backup.join("profile.json"));
    assert_eq!((status, js::to_json(&body)), (200, r#"{"ok":true}"#.to_owned()));
    assert_eq!(at(&model(service), "binding.writable"), Some(&Value::Bool(true)));
}

#[track_caller]
fn refused(response: (u16, Value), status: u16, code: &str) -> Value {
    let (actual, body) = response;
    assert_eq!((actual, text(&body, "error.code")), (status, code), "{}", js::to_json(&body));
    body
}

#[track_caller]
fn succeeded(response: (u16, Value), outcome: &str) -> Value {
    let (status, body) = response;
    assert_eq!(status, 200, "{}", js::to_json(&body));
    assert_eq!(text(&body, "outcome"), outcome, "{}", js::to_json(&body));
    body
}

/// 一个工作区、数据目录和已经放行写回的服务。
struct Bench {
    tmp: tempfile::TempDir,
    workspace: PathBuf,
    data: PathBuf,
    skills: PathBuf,
    service: KaoyanService,
}

/// `prepare` 在建服务之前改技能库副本。
fn bench(enabled: &str, prepare: impl FnOnce(&Path, &Path) -> KaoyanSetup) -> Bench {
    let tmp = tempfile::tempdir().unwrap();
    let dir = real_path(tmp.path()).unwrap();
    let workspace = dir.join("ws");
    let profile = seed(&workspace, enabled, false);
    let skills_copy = dir.join("skills-copy");
    copy_tree(&skills(), &skills_copy);
    let setup = prepare(&dir, &skills_copy);
    let data = dir.join("desktop");
    write_binding(&data, &profile, &skills_copy);
    let service = service(setup, &data);
    enable_writes(&service, &workspace, &dir.join("backup"));
    Bench { tmp, workspace, data, skills: skills_copy, service }
}

fn vocab_cli(skills: &Path) -> PathBuf {
    skills.join("skills/kaoyan-vocab/scripts/review.py")
}

fn review_log(workspace: &Path) -> String {
    fs::read_to_string(workspace.join("data/vocab/review_log.csv")).unwrap()
}

#[test]
fn seven_actions_write_once_then_conflicts_leave_files_alone() {
    let repo = tree(&skills());
    let bench = bench(ALL_SUBJECTS, |dir, _| {
        let site = audit_site(dir);
        let log = dir.join("argv.log");
        setup(&[("PYTHONPATH", path_text(&site)), ("KAOYAN_ARGV_LOG", path_text(&log)), ("WORKBENCH_TEST_DATE", "2026-12-26")])
    });
    let (ws, service) = (&bench.workspace, &bench.service);
    let vocab_upsert = r#"{"records":[{"word":"tentative","meaning":"试探性的","pos":"adj.","source":"2024-T4"}]}"#;
    let major = r#"{"date":"2026-12-25","batch_id":"ui-major-1","entries":[{"id":"Q1","rating":"模糊","complete":true,"expected_version":2,"issue":"","raw":""}]}"#;
    let politics = format!(r#"{{"records":[{POLITICS}]}}"#);
    let math = format!(r#"{{"manifest":{}}}"#, math_manifest("null", "C｜被动理解"));
    let grade = r#"{"records":[{"word":"obscure","result":"uncertain","session_id":"ui-1","phase":"first","quiz_type":"meaning","answer":"","expected":"","error_type":""}]}"#;
    let actions: [(&str, &str, &[&str]); 7] = [
        ("vocab-grade", grade, &["data/vocab/vocab.csv", "data/vocab/review_log.csv"]),
        ("vocab-upsert", vocab_upsert, &["data/vocab/vocab.csv"]),
        ("major-feedback", major, &["data/major/recite-store.json"]),
        ("reading-redo", REDO, &["data/reading/errors.csv"]),
        ("politics-upsert", &politics, &["data/politics/data/questions.csv"]),
        ("math-manifest", &math, &["data/math/记录快照.json"]),
        (
            "weekly-build",
            r#"{"now":"2026-12-25"}"#,
            &["weekly-reviews/weekly-review-2026-12-25.md", "weekly-reviews/manifest-2026-12-25.json"],
        ),
    ];
    for (action, body, targets) in actions {
        let before = tree(ws);
        let old_hash = text(&model(service), "input_hash").to_owned();
        let done = succeeded(post_bound(service, action, body), "written");
        assert_eq!(object(&done).keys().collect::<Vec<_>>(), ["ok", "action", "requestId", "outcome", "cli", "model"]);
        assert_eq!(text(&done, "action"), action);
        assert_eq!(at(&done, "cli.exitCode").and_then(Value::as_f64), Some(0.0));
        let after = tree(ws);
        for target in targets {
            assert_ne!(after.get(Path::new(target)), before.get(Path::new(target)), "{action} 未改变 {target}");
        }
        assert_ne!(text(&done, "model.input_hash"), old_hash);
        assert_eq!(at(&done, "model"), Some(&model(service)));
        succeeded(post_bound(service, action, body), "already_processed");
        assert_eq!(tree(ws), after, "{action} 重复提交改了台账");
        assert!(!bench.data.join("kaoyan-pending.json").exists());
    }
    succeeded(post_bound(service, "weekly-build", "{}"), "written");
    assert!(ws.join("weekly-reviews/manifest-2026-12-26.json").exists());

    // 每次启动 Python 都带 -B 和固定的环境；临时输入目录用完即删。
    let argv_log = fs::read_to_string(ws.parent().unwrap().join("argv.log")).unwrap();
    let mut scripts = std::collections::BTreeSet::new();
    let mut inputs = 0;
    for line in argv_log.lines().map(parse) {
        assert_eq!(text(&line, "argv.0"), "-B");
        assert_eq!((text(&line, "noB"), text(&line, "utf8")), ("1", "1"));
        assert_eq!(text(&line, "profile"), path_text(&ws.join("profile.json")));
        scripts.extend(
            Path::new(text(&line, "argv.1")).strip_prefix(&bench.skills).ok().map(|path| path.display().to_string().replace('\\', "/")),
        );
        for arg in at(&line, "argv").and_then(Value::as_array).unwrap().iter().filter_map(Value::as_str) {
            if arg.contains("workbench-kaoyan-action-") {
                inputs += 1;
                assert!(!Path::new(arg).parent().unwrap().exists(), "{arg}");
            }
        }
    }
    assert!(inputs >= 7);
    let expected = ["major-recite/scripts/review.py", "math-review/scripts/local_store.py", "politics/scripts/politics.py"];
    let more = ["reading/scripts/stats.py", "vocab/scripts/review.py", "weekly-review/scripts/weekly_review.py"];
    assert_eq!(
        scripts.into_iter().collect::<Vec<_>>(),
        expected.iter().chain(&more).map(|s| format!("skills/kaoyan-{s}")).collect::<Vec<_>>()
    );

    // 请求边界。
    assert_eq!(call(service, "GET", "/api/kaoyan/actions/vocab-grade", "").0, 405);
    refused(post(service, "no-such-action", "{}"), 404, "NOT_FOUND");
    let bad = refused(post(service, "vocab-grade", "{not json"), 400, "BAD_REQUEST");
    assert_eq!(text(&bad, "error.message"), "请求体不是合法 JSON");
    let reading = tree(&ws.join("data/reading"));
    for key in ["module", "unit", "item"] {
        let mut body = object(&parse(REDO));
        body.remove(key);
        refused(post_bound(service, "reading-redo", &js::to_json(&body)), 400, "BAD_REQUEST");
    }
    assert_eq!(tree(&ws.join("data/reading")), reading);

    // 冲突时命令行拒绝，文件原样，也不留待核对记录。
    let conflict = |action: &str, body: &str, dir: &str, status: u16, code: &str, message: &str| {
        let before = tree(&ws.join(dir));
        let body = refused(post_bound(service, action, body), status, code);
        assert!(text(&body, "error.message").contains(message), "{}", js::to_json(&body));
        assert_eq!(tree(&ws.join(dir)), before, "{code}");
        assert!(!bench.data.join("kaoyan-pending.json").exists(), "{code}");
        body
    };
    let stale_version = major.replace("ui-major-1", "ui-major-conflict").replace("\"expected_version\":2", "\"expected_version\":99");
    conflict("major-feedback", &stale_version, "data/major", 409, "VERSION_CONFLICT", "答案版本已变化");
    fs::create_dir(ws.join("data/vocab/.grade-pending")).unwrap();
    conflict("vocab-grade", &grade.replace("ui-1", "ui-2"), "data/vocab", 409, "LOCK_CONFLICT", "存在未完成或正在执行的评分");
    fs::remove_dir(ws.join("data/vocab/.grade-pending")).unwrap();
    let absent = r#"{"exam":"en1","year":"2020","module":"阅读","unit":"Text 1","item":21,"status":"重做已对"}"#;
    conflict("reading-redo", absent, "data/reading", 409, "RECORD_COUNT", "目标记录数量应为 1");
    let unconfirmed = politics.replace("\"confirmed\":true", "\"confirmed\":false").replace("\"question_no\":2", "\"question_no\":3");
    conflict("politics-upsert", &unconfirmed, "data/politics", 400, "NOT_CONFIRMED", "confirmed=true");
    let old_base = math_manifest(r#"{"properties":{"题目":"旧基线"},"body":"旧"}"#, "B｜主动复述");
    conflict("math-manifest", &format!(r#"{{"manifest":{old_base}}}"#), "data/math", 409, "MANIFEST_CONFLICT", "CONFLICT:");
    let mut forged = object(&parse(&math_manifest("null", "C｜被动理解")));
    forged.set("manifest_hash", "0".repeat(64));
    let mut body = Object::new();
    body.set("manifest", forged);
    let (status, rejected) = post_bound(service, "math-manifest", &js::to_json(&body));
    assert!([400, 409].contains(&status) && text(&rejected, "error.message").contains("manifest_hash 校验失败"));
    // 写锁里是活着的进程号，官方脚本等 3 秒后放弃。
    let lock = ws.join("data/math/.store.lock");
    fs::write(&lock, format!("{{\"pid\": {}, \"created\": 1}}\n", std::process::id())).unwrap();
    let other = math_manifest("null", "B｜主动复述");
    let locked =
        conflict("math-manifest", &format!(r#"{{"manifest":{other}}}"#), "data/math", 409, "LOCK_CONFLICT", "无法获取本地错题库写锁");
    assert_eq!(object(&locked).keys().collect::<Vec<_>>(), ["error", "outcome", "requestId", "cli"]);
    fs::remove_file(lock).unwrap();

    assert!(tree(&bench.skills).keys().all(|path| !path.to_string_lossy().contains("__pycache__")));
    assert_eq!(tree(&skills()), repo);
}

#[test]
fn refuses_before_starting_a_command() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = real_path(tmp.path()).unwrap();
    let profile = seed(&dir.join("ws"), r#"["math","vocab","reading","writing","major"]"#, false);
    let disabled = under(&dir, "ws/data/politics");
    let (log, site) = (dir.join("audit.log"), audit_site(&dir));
    let extra = [("PYTHONPATH", path_text(&site)), ("KAOYAN_AUDIT_LOG", path_text(&log)), ("KAOYAN_DISABLED_DIR", path_text(&disabled))];
    let data = dir.join("desktop");
    let before = tree(&dir.join("ws"));
    let politics = format!(r#"{{"records":[{POLITICS}]}}"#);
    let unconfigured = service(setup(&extra), &data);
    let body = refused(post(&unconfigured, "politics-upsert", &politics), 400, "UNCONFIGURED");
    assert_eq!(text(&body, "error.message"), "尚未配置 kaoyan-skills 的 profile.json");

    write_binding(&data, &profile, &skills());
    unconfigured.reload(&data);
    refused(post(&unconfigured, "politics-upsert", &politics), 403, "SUBJECT_DISABLED");
    model(&unconfigured);
    assert_eq!(fs::read_to_string(&log).unwrap_or_default(), "");
    assert_eq!(tree(&dir.join("ws")), before);

    let mut no_python = setup(&[]);
    no_python.python = Some(path_text(&dir.join("no-such-python")).into());
    refused(post(&service(no_python, &data), "vocab-grade", GRADE), 400, "PYTHON_MISSING");

    // 坏的自定义路径不回落到 PATH。
    let bad = not_python(&dir);
    let text_of = format!(
        r#"{{"profilePath":{},"skillsRoot":{},"pythonPath":{}}}"#,
        quoted(path_text(&profile)),
        quoted(path_text(&skills())),
        quoted(path_text(&bad))
    );
    fs::write(data.join("kaoyan-config.json"), text_of).unwrap();
    let custom = service(setup(&[]), &data);
    let body = refused(post(&custom, "reading-redo", REDO), 400, "PYTHON_MISSING");
    assert!(text(&body, "error.message").contains(path_text(&bad)));
}

#[test]
fn a_host_environment_pointing_elsewhere_cannot_reach_the_other_workspace() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = real_path(tmp.path()).unwrap();
    let a = seed(&dir.join("A"), r#"["vocab"]"#, false);
    let b = seed(&dir.join("B"), r#"["vocab"]"#, false);
    let b_vocab = under(&dir, "B/data/vocab");
    patch(&b_vocab.join("vocab.csv"), "obscure", "other");
    let before_b = tree(&dir.join("B"));
    let env =
        [("KAOYAN_VOCAB_DATA_DIR", path_text(&b_vocab)), ("KAOYAN_PROFILE", path_text(&b)), ("WRITING_DATA_DIR", path_text(&b_vocab))];
    let data = dir.join("desktop");
    write_binding(&data, &a, &skills());
    let service = service(setup(&env), &data);

    assert_eq!(text(&model(&service), "tables.vocab.0.title"), "obscure");
    refused(post(&service, "vocab-grade", &bound(&service, GRADE, "r0")), 403, "READ_ONLY");
    // 原件和缺了内容的副本都不算备份。
    assert_ne!(verify(&service, &a).0, 200);
    let damaged = dir.join("damaged");
    copy_tree(&dir.join("A"), &damaged);
    fs::write(damaged.join("data/vocab/review_log.csv"), "").unwrap();
    assert_ne!(verify(&service, &damaged.join("profile.json")).0, 200);
    enable_writes(&service, &dir.join("A"), &dir.join("backup"));
    let stale = refused(post(&service, "vocab-grade", GRADE), 409, "STALE_WORKSPACE");
    assert_eq!(text(&stale, "error.message"), "工作区或路径已变化，请刷新并重新核对目标");

    // 同一请求同时点两次只写一次。
    let request = bound(&service, GRADE, "r1");
    let mut outcomes = thread::scope(|scope| {
        let twice = [(); 2].map(|()| scope.spawn(|| post(&service, "vocab-grade", &request)));
        twice.map(|thread| text(&thread.join().unwrap().1, "outcome").to_owned())
    });
    outcomes.sort();
    assert_eq!(outcomes, ["already_processed", "written"]);
    succeeded(post_bound(&service, "vocab-grade", GRADE), "already_processed");
    assert_eq!(review_log(&dir.join("A")).matches("wo07").count(), 1);
    // 同一编号换了内容。
    let other = bound(&service, &GRADE.replace("wo07", "wo08"), "r1");
    refused(post(&service, "vocab-grade", &other), 409, "REQUEST_CONFLICT");

    let old = bound(&service, GRADE, "r2");
    refused(post(&service, "vocab-grade", &old.replace("\"asOf\":\"2026-12-25\"", "\"asOf\":\"2000-01-01\"")), 409, "DATE_CHANGED");
    let hash = text(&model(&service), "input_hash").to_owned();
    service.close();
    service.reload(&data);
    assert_eq!(text(&model(&service), "input_hash"), hash);
    let to_b = format!(r#"{{"profilePath":{},"skillsRoot":{}}}"#, quoted(path_text(&b)), quoted(path_text(&skills())));
    assert!(matches!(service.save_config(&parse(&to_b)).unwrap(), SaveKaoyanConfigResult::Saved { .. }));
    refused(post(&service, "vocab-grade", &request), 409, "STALE_WORKSPACE");
    assert_eq!(tree(&dir.join("B")), before_b);
}

#[test]
fn a_timeout_after_the_write_is_reconciled_and_never_replayed() {
    let mut marker = PathBuf::new();
    let bench = bench(r#"["vocab"]"#, |dir, skills| {
        marker = dir.join("child-alive");
        let lines = [
            "    import subprocess, time".to_owned(),
            "    code = main()".to_owned(),
            format!(
                "    subprocess.Popen([sys.executable, '-B', '-c', 'import sys,time,pathlib;time.sleep(4);pathlib.Path(sys.argv[1]).touch()', {}])",
                quoted(path_text(&marker))
            ),
            "    sys.stdout.flush(); time.sleep(60)".to_owned(),
        ];
        patch(&vocab_cli(skills), MAIN, &lines.join("\n"));
        let mut setup = setup(&[]);
        setup.cli_timeout = Duration::from_millis(2500);
        setup
    });
    let service = &bench.service;
    let started = Instant::now();
    let body = refused(post(service, "vocab-grade", &bound(service, GRADE, "slow-1")), 409, "UNCERTAIN");
    assert_eq!(at(&body, "cli.timedOut"), Some(&Value::Bool(true)));
    assert_eq!((text(&body, "requestId"), at(&body, "ok")), ("slow-1", None));
    service.close();
    service.reload(&bench.data);
    let current = model(service);
    assert_eq!(text(&current, "binding.pending"), "slow-1");
    assert_eq!(at(&current, "binding.writable"), Some(&Value::Bool(false)));
    refused(post_bound(service, "vocab-grade", GRADE), 409, "UNCERTAIN");
    let fresh = bench.tmp.path().join("fresh-backup");
    copy_tree(&bench.workspace, &fresh);
    refused(verify(service, &fresh.join("profile.json")), 409, "PENDING");
    refused(reconcile(service, "someone-else"), 409, "STALE_WORKSPACE");
    let done = succeeded(reconcile(service, "slow-1"), "already_processed");
    assert_eq!(object(&done).keys().collect::<Vec<_>>(), ["ok", "requestId", "outcome", "model"]);
    assert_eq!(review_log(&bench.workspace).matches("wo07").count(), 1);
    assert_eq!(at(&model(service), "binding.pending"), None);
    thread::sleep(Duration::from_secs(5).saturating_sub(started.elapsed()));
    assert!(!marker.exists(), "超时后命令行启动的进程还在跑");
}

#[test]
fn a_crashed_command_keeps_the_pending_record() {
    // 异常退出但台账没变，以及被信号杀掉。Windows 没有信号，被结束的命令返回普通退出码，按命令拒绝处理。
    let killed = "    import os\n    os.kill(os.getpid(), 9)";
    for crash in ["    raise RuntimeError('boom')", killed].into_iter().take(if cfg!(windows) { 1 } else { 2 }) {
        let mut seen = PathBuf::new();
        let bench = bench(r#"["vocab"]"#, |dir, skills| {
            seen = dir.join("seen-pending.json");
            let pending = under(dir, "desktop/kaoyan-pending.json");
            let record =
                format!("    import shutil, os, sys\n    shutil.copy2({}, {})\n", quoted(path_text(&pending)), quoted(path_text(&seen)));
            patch(&vocab_cli(skills), MAIN, &format!("{record}{crash}"));
            setup(&[])
        });
        let service = &bench.service;
        let before = tree(&bench.workspace);
        let model_before = model(service);
        let body = refused(post(service, "vocab-grade", &bound(service, GRADE, "crash-1")), 409, "UNCERTAIN");
        assert_eq!(text(&body, "error.message"), "结果待核对，已暂停写回。到设置里点「核对原题库」，操作编号 crash-1");
        assert_eq!(tree(&bench.workspace), before);

        // 启动命令行之前记录已经完整落盘，键的次序固定，没有换行。
        let pending = bench.data.join("kaoyan-pending.json");
        let bytes = fs::read_to_string(&pending).unwrap();
        assert_eq!(bytes, fs::read_to_string(&seen).unwrap());
        let expected = format!(
            r#"{{"requestId":"crash-1","check":{{"action":"vocab-grade","body":{GRADE}}},"fingerprint":{},"inputHash":{},"counts":[0]}}"#,
            quoted(text(&model_before, "binding.fingerprint")),
            quoted(text(&model_before, "input_hash"))
        );
        let counts = at(&parse(&bytes), "counts").map(js::to_json).unwrap();
        assert_eq!(bytes, expected.replace("[0]", &counts));
        #[cfg(unix)]
        assert_eq!(std::os::unix::fs::PermissionsExt::mode(&fs::metadata(&pending).unwrap().permissions()) & 0o777, 0o600);

        refused(post_bound(service, "vocab-grade", GRADE), 409, "UNCERTAIN");
        refused(reconcile(service, "crash-1"), 409, "UNCERTAIN");
        assert!(pending.exists());
    }
}

#[test]
fn never_runs_the_command_without_a_readable_pending_record() {
    let mut ran = PathBuf::new();
    let bench = bench(r#"["vocab"]"#, |dir, skills| {
        ran = dir.join("ran");
        patch(&vocab_cli(skills), MAIN, &format!("    open({}, 'w').close()\n{MAIN}", quoted(path_text(&ran))));
        setup(&[])
    });
    let service = &bench.service;
    let pending = bench.data.join("kaoyan-pending.json");
    let before = tree(&bench.workspace);
    // 悬空链接：读起来不存在，独占创建会失败。
    #[cfg(unix)]
    use std::os::unix::fs::symlink;
    #[cfg(windows)]
    use std::os::windows::fs::symlink_file as symlink;
    symlink(bench.tmp.path().join("nowhere"), &pending).unwrap();
    let body = refused(post_bound(service, "vocab-grade", GRADE), 500, "PREPARE_FAILED");
    assert!(text(&body, "error.message").starts_with("未启动写回：Error: "));
    fs::remove_file(&pending).unwrap();

    fs::write(&pending, "{}").unwrap();
    let current = model(service);
    assert_eq!(text(&current, "binding.pending"), "无法读取待核对记录，请检查工作台数据目录");
    assert_eq!(at(&current, "binding.writable"), Some(&Value::Bool(false)));
    let body = refused(post_bound(service, "vocab-grade", GRADE), 500, "UNCERTAIN");
    assert_eq!(text(&body, "error.message"), "无法核对操作记录，已暂停写回，请检查工作台数据目录");
    refused(reconcile(service, "x"), 500, "UNCERTAIN");
    assert_eq!(fs::read_to_string(&pending).unwrap(), "{}");
    assert!(!ran.exists());
    assert_eq!(tree(&bench.workspace), before);
}

#[test]
fn a_switch_waits_for_the_write_that_is_running() {
    let mut started = PathBuf::new();
    let bench = bench(r#"["reading"]"#, |dir, skills| {
        started = dir.join("started");
        let cli = skills.join("skills/kaoyan-reading/scripts/stats.py");
        let slow = format!("    import time\n    open({}, 'w').close()\n    time.sleep(1)\n{MAIN}", quoted(path_text(&started)));
        patch(&cli, MAIN, &slow);
        setup(&[])
    });
    let (dir, service) = (real_path(bench.tmp.path()).unwrap(), &bench.service);
    let other = seed(&dir.join("B"), r#"["reading"]"#, false);
    let before_b = tree(&dir.join("B"));

    // 台账在别处被改过：旧绑定的请求拒绝。
    let stale = bound(service, REDO, "s1");
    let errors = bench.workspace.join("data/reading/errors.csv");
    let text_of = fs::read_to_string(&errors).unwrap();
    let mut lines: Vec<&str> = text_of.trim_end().lines().collect();
    lines[1..].reverse();
    fs::write(&errors, lines.join("\n") + "\n").unwrap();
    refused(post(service, "reading-redo", &stale), 409, "VERSION_CONFLICT");

    let id = text(&model(service), "binding.id").to_owned();
    let request = bound(service, REDO, "s2");
    let to_b = format!(r#"{{"profilePath":{},"skillsRoot":{}}}"#, quoted(path_text(&other)), quoted(path_text(&skills())));
    thread::scope(|scope| {
        let write = scope.spawn(|| post(service, "reading-redo", &request));
        while !started.exists() {
            thread::sleep(Duration::from_millis(10));
        }
        // 读配置状态不用排在写回后面，换库要排。
        let asked = Instant::now();
        service.config_state();
        assert!(asked.elapsed() < Duration::from_millis(200));
        assert!(matches!(service.save_config(&parse(&to_b)).unwrap(), SaveKaoyanConfigResult::Saved { .. }));
        let done = succeeded(write.join().unwrap(), "written");
        assert_eq!(text(&done, "model.binding.id"), id);
    });
    refused(post(service, "reading-redo", &request), 409, "STALE_WORKSPACE");
    assert_eq!(tree(&dir.join("B")), before_b);
}

#[test]
fn an_external_subject_uses_only_the_verified_path_and_empty_success_is_not_a_write() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = real_path(tmp.path()).unwrap();
    let profile = seed(&dir.join("A"), r#"["vocab"]"#, false);
    let external = dir.join("external");
    copy_tree(&dir.join("A/data/vocab"), &external);
    let backup = dir.join("backup");
    copy_tree(&dir.join("A"), &backup);
    let code = "import json, sys\nfrom pathlib import Path\nf = Path(sys.argv[1])\nd = json.loads(f.read_text(encoding='utf-8'))\nd.setdefault('paths', {})['vocab_dir'] = sys.argv[2]\nf.write_text(json.dumps(d), encoding='utf-8')";
    python(code, &[path_text(&profile), path_text(&external)]);
    let skills_copy = dir.join("skills-copy");
    copy_tree(&skills(), &skills_copy);
    // 命令行报告成功，实际只改了无关的词。
    let fake = [
        "    unrelated = Path(os.environ['KAOYAN_VOCAB_DATA_DIR']) / 'vocab.csv'",
        "    unrelated.write_bytes(unrelated.read_bytes().replace(b'yield', b'other'))",
        "    print('obscure: first uncertain; ok')",
    ];
    patch(&vocab_cli(&skills_copy), MAIN, &fake.join("\n"));
    let data = dir.join("desktop");
    write_binding(&data, &profile, &skills_copy);
    let service = service(setup(&[]), &data);
    let current = model(&service);
    assert_eq!(text(&current, "binding.paths.vocab"), path_text(&external));
    assert_eq!(verify(&service, &backup.join("profile.json")).0, 200);
    let body = refused(post_bound(&service, "vocab-grade", GRADE), 409, "UNCERTAIN");
    assert_eq!(at(&body, "cli.exitCode").and_then(Value::as_f64), Some(0.0));
    let next = model(&service);
    assert_ne!(text(&next, "input_hash"), text(&current, "input_hash"));
    assert_eq!(at(&next, "binding.writable"), Some(&Value::Bool(false)));
    refused(reconcile(&service, text(&next, "binding.pending")), 409, "UNCERTAIN");
    assert_eq!(fs::read(dir.join("A/data/vocab/vocab.csv")).unwrap(), fs::read(backup.join("data/vocab/vocab.csv")).unwrap());
}
