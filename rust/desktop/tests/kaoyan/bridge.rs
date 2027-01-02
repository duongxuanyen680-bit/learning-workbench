//! 只读桥接：看板、降级、崩溃恢复、超时、关闭和配置。

use crate::*;
use std::thread;
use std::time::{Duration, Instant};
use workbench_desktop::kaoyan::{
    BridgeResult, KaoyanBridge, KaoyanConfig, KaoyanConfigLoad, KaoyanStatus, Method, SaveKaoyanConfigResult, validate_config, write_config,
};

/// 停用政治的工作区，停用目录里放一个不该被读到的文件。
fn seed_without_politics(dir: &Path) -> PathBuf {
    let profile = seed(&dir.join("kaoyan-ws"), r#"["math","vocab","reading","writing","major"]"#, true);
    let disabled = profile.with_file_name("data").join("politics");
    fs::create_dir_all(&disabled).unwrap();
    fs::write(disabled.join("SENTINEL_DISABLED.txt"), "disabled subject sentinel\n").unwrap();
    profile
}

fn config_for(profile: &Path) -> KaoyanConfig {
    KaoyanConfig { profile_path: path_text(profile).into(), skills_root: path_text(&skills()).into(), python_path: None }
}

fn inspect(bridge: &KaoyanBridge, config: &KaoyanConfig) -> BridgeResult {
    bridge.request(Method::Inspect, config, &Default::default())
}

fn fake_bridge(dir: &Path, lines: &[&str]) -> KaoyanSetup {
    let file = dir.join("fake-bridge.py");
    fs::write(&file, lines.join("\n")).unwrap();
    KaoyanSetup::new(file, env_with(&[]))
}

fn wait_until(ready: impl Fn() -> bool) {
    let deadline = Instant::now() + Duration::from_secs(20);
    while !ready() {
        assert!(Instant::now() < deadline);
        thread::sleep(Duration::from_millis(10));
    }
}

/// 回一个完整的最小响应。
const ANSWER: &str =
    "print(json.dumps({'id':r['id'],'ok':True,'inspect':{'input_hash':'h'},'workspace':{'fingerprint':'f','paths':{}}}),flush=True)";

#[test]
fn ignores_the_test_date_unless_the_test_clock_is_allowed() {
    let tmp = tempfile::tempdir().unwrap();
    let profile = seed_without_politics(tmp.path());
    let mut setup = setup(&[("WORKBENCH_TEST_DATE", "2000-01-01")]);
    setup.env.remove(std::ffi::OsStr::new("WORKBENCH_ALLOW_TEST_CLOCK"));
    let bridge = KaoyanBridge::new(setup.into());
    let BridgeResult::Ok(snapshot) = inspect(&bridge, &config_for(&profile)) else { panic!() };
    let as_of = snapshot.inspect.get("as_of").and_then(Value::as_str).unwrap();
    assert!(as_of.len() == 10 && as_of != "2000-01-01", "{as_of}");
}

#[test]
fn dashboard_matches_the_cli_degrades_and_survives_a_crash() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = tmp.path();
    let profile = seed_without_politics(dir);
    let before = (tree(profile.parent().unwrap()), tree(&skills()));
    let dashboard = skills().join("skills/kaoyan-dashboard/scripts/dashboard.py");
    let code = "import runpy, sys\nsys.argv = sys.argv[1:]\nsys.path.insert(0, __import__('os').path.dirname(sys.argv[0]))\nrunpy.run_path(sys.argv[0], run_name='__main__')";
    let expected =
        parse(&python(code, &[path_text(&dashboard), "inspect", "--config", path_text(&profile), "--now", TODAY, "--format", "json"]));
    assert_eq!(js::to_json(at(&expected, "enabled_subjects").unwrap()), r#"["math","vocab","reading","writing","major"]"#);

    // 配置：缺失、损坏、非法路径。失败的保存不改写文件。
    let data = dir.join("data-a");
    let first = service(setup(&[]), &data);
    assert_eq!(first.config_state(), KaoyanConfigLoad::Unconfigured);
    assert_eq!(js::to_json(&get(&first, "/api/kaoyan/status")), r#"{"state":"unconfigured"}"#);
    assert_eq!(js::to_json(&get(&first, "/api/kaoyan/model")), r#"{"state":"unconfigured"}"#);
    assert_eq!(first.bridge_pid(), None);
    fs::write(data.join("kaoyan-config.json"), "{ broken").unwrap();
    first.reload(&data);
    assert_eq!(first.config_state(), KaoyanConfigLoad::Invalid { message: "kaoyan-config.json 不是合法 JSON".into() });
    assert_eq!(text(&get(&first, "/api/kaoyan/status"), "state"), "error");
    let rejected = |input: String| match first.save_config(&parse(&input)).unwrap() {
        SaveKaoyanConfigResult::Rejected { message } => message,
        SaveKaoyanConfigResult::Saved { .. } => panic!("{input}"),
    };
    let input = |profile: &str, root: &Path| format!(r#"{{"profilePath":{},"skillsRoot":{}}}"#, quoted(profile), quoted(path_text(root)));
    assert_eq!(rejected("null".into()), "考研配置必须是 JSON 对象");
    assert_eq!(rejected(input("relative/profile.json", &skills())), "profilePath 必须是绝对路径");
    assert_eq!(rejected(format!(r#"{{"profilePath":{}}}"#, quoted(path_text(&profile)))), "skillsRoot 必须是绝对路径");
    let absent = path_text(&dir.join("absent.json")).to_owned();
    assert_eq!(rejected(input(&absent, &skills())), format!("profile.json 不存在或不是文件：{absent}"));
    let absent_root = dir.join("absent-root");
    let message = format!("kaoyan-skills 根目录不存在：{}", absent_root.display());
    assert_eq!(rejected(input(path_text(&profile), &absent_root)), message);
    assert!(rejected(input(path_text(&profile), dir)).starts_with("所选目录不是完整的 kaoyan-skills（缺少 skills"));
    assert_eq!(fs::read_to_string(data.join("kaoyan-config.json")).unwrap(), "{ broken");
    assert!(matches!(first.save_config(&parse(&input(path_text(&profile), &skills()))).unwrap(), SaveKaoyanConfigResult::Saved { .. }));
    let saved =
        format!("{{\n  \"profilePath\": {},\n  \"skillsRoot\": {}\n}}\n", quoted(path_text(&profile)), quoted(path_text(&skills())));
    assert_eq!(fs::read_to_string(data.join("kaoyan-config.json")).unwrap(), saved);

    // 摘要和命令行逐项一致，连键的次序也一样。
    let status = get(&first, "/api/kaoyan/status");
    assert_eq!(text(&status, "state"), "ready", "{}", js::to_json(&status));
    assert_eq!(js::to_json(at(&status, "inspect").unwrap()), js::to_json(&expected));
    let pid = first.bridge_pid().unwrap();
    assert!(alive(pid));
    let model = get(&first, "/api/kaoyan/model");
    for key in ["as_of", "enabled_subjects", "subject_status", "quality_warnings", "input_hash"] {
        assert_eq!(at(&model, key), at(&expected, key), "{key}");
    }
    for (table, count) in object(at(&expected, "counts").unwrap()).iter() {
        let rows = at(&model, &format!("tables.{table}")).and_then(Value::as_array).unwrap();
        assert_eq!(Some(rows.len() as f64), count.as_f64(), "{table}");
    }
    let sheets = at(&model, "weekly.sheets").and_then(Value::as_array).unwrap();
    assert_eq!(Some(sheets.len() as f64), at(&expected, "weekly_sheets").and_then(Value::as_f64), "weekly.sheets");
    assert_eq!(at(&model, "binding.writable"), Some(&Value::Bool(false)));
    let (status_code, refreshed) = call(&first, "POST", "/api/kaoyan/refresh", "");
    assert_eq!((status_code, text(&refreshed, "input_hash")), (200, text(&expected, "input_hash")));
    let hash = text(&expected, "input_hash");
    let unchanged = get(&first, &format!("/api/kaoyan/model?knownHash=%20{hash}%20"));
    assert_eq!(object(&unchanged).keys().collect::<Vec<_>>(), ["unchanged", "inspect", "binding"]);
    let (_, unchanged) = call(&first, "POST", "/api/kaoyan/refresh", &format!(r#"{{"knownHash":"{hash}"}}"#));
    assert_eq!(at(&unchanged, "unchanged"), Some(&Value::Bool(true)));
    assert_eq!(first.bridge_pid(), Some(pid), "同一配置复用同一个子进程");

    for (method, path, code, body) in [
        ("POST", "/api/kaoyan/status", 405, r#"{"error":{"code":"METHOD_NOT_ALLOWED","message":"Method not allowed"}}"#),
        ("GET", "/api/kaoyan/refresh", 405, r#"{"error":{"code":"METHOD_NOT_ALLOWED","message":"Method not allowed"}}"#),
        ("GET", "/api/kaoyan/nope", 404, r#"{"error":{"code":"NOT_FOUND","message":"Not Found"}}"#),
        ("POST", "/api/kaoyan/reconcile", 400, r#"{"error":{"code":"BAD_REQUEST","message":"缺少工作区或核对信息"}}"#),
        ("POST", "/api/kaoyan/verify-backup", 400, r#"{"error":{"code":"BAD_REQUEST","message":"缺少工作区或核对信息"}}"#),
    ] {
        let (status, actual) = call(&first, method, path, "{}");
        assert_eq!((status, js::to_json(&actual)), (code, body.to_owned()), "{method} {path}");
    }

    // 子进程被杀后，下一次请求换一个进程。
    kill(pid);
    let after = get(&first, "/api/kaoyan/model");
    assert_eq!(text(&after, "input_hash"), hash);
    let restarted = first.bridge_pid().unwrap();
    assert!(restarted != pid && alive(restarted));

    // profile 丢失、内容非法、解释器缺失。
    let broken = dir.join("data-broken");
    write_binding(&broken, &dir.join("missing-profile.json"), &skills());
    let broken = get(&service(setup(&[]), &broken), "/api/kaoyan/status");
    assert_eq!(text(&broken, "state"), "error");
    assert!(text(&broken, "message").contains("profile.json"));
    let bad_profile = dir.join("bad-profile.json");
    fs::write(&bad_profile, "[1,2]").unwrap();
    let bad_data = dir.join("data-bad");
    write_binding(&bad_data, &bad_profile, &skills());
    let bad = service(setup(&[]), &bad_data);
    assert_eq!(text(&get(&bad, "/api/kaoyan/status"), "state"), "error");
    let mut no_python = setup(&[]);
    no_python.python = Some(path_text(&dir.join("no-such-python3")).into());
    let missing = service(no_python, &data);
    assert_eq!(text(&get(&missing, "/api/kaoyan/status"), "state"), "python-missing");
    assert_eq!(text(&call(&missing, "POST", "/api/kaoyan/refresh", "").1, "state"), "python-missing");

    let pids = [first.bridge_pid(), bad.bridge_pid()];
    first.close();
    bad.close();
    assert!(pids.into_iter().flatten().all(|pid| !alive(pid)));
    assert_eq!((tree(profile.parent().unwrap()), tree(&skills())), before);
}

#[test]
fn a_changed_ledger_returns_the_new_model_for_an_old_hash() {
    let tmp = tempfile::tempdir().unwrap();
    let profile = seed_without_politics(tmp.path());
    let data = tmp.path().join("data");
    write_binding(&data, &profile, &skills());
    let service = service(setup(&[]), &data);
    let first = get(&service, "/api/kaoyan/model");
    let old = text(&first, "input_hash");

    let ledger = profile.with_file_name("data").join("vocab").join("vocab.csv");
    let mut rows = fs::read_to_string(&ledger).unwrap();
    rows.push('\n');
    fs::write(&ledger, rows).unwrap();
    let (status, changed) = call(&service, "POST", "/api/kaoyan/refresh", &format!(r#"{{"knownHash":"{old}"}}"#));
    assert_eq!((status, at(&changed, "unchanged")), (200, None), "{}", js::to_json(&changed));
    assert!(at(&changed, "tables").is_some());
    assert_ne!(text(&changed, "input_hash"), old);
}

#[test]
fn never_touches_a_disabled_subject() {
    let tmp = tempfile::tempdir().unwrap();
    let dir = real_path(tmp.path()).unwrap();
    let profile = seed_without_politics(&dir);
    let disabled = profile.with_file_name("data").join("politics");
    let (log, site) = (dir.join("audit.log"), audit_site(&dir));
    let extra = [("PYTHONPATH", path_text(&site)), ("KAOYAN_AUDIT_LOG", path_text(&log)), ("KAOYAN_DISABLED_DIR", path_text(&disabled))];
    let data = dir.join("data");
    write_binding(&data, &profile, &skills());
    let audited = service(setup(&extra), &data);
    assert_eq!(text(&get(&audited, "/api/kaoyan/status"), "state"), "ready");
    get(&audited, "/api/kaoyan/model");
    call(&audited, "POST", "/api/kaoyan/refresh", "");
    assert_eq!(fs::read_to_string(&log).unwrap_or_default(), "");

    // 对照：启用政治后同一个钩子必须记到访问。
    let all = profile.with_file_name("profile-all.json");
    fs::copy(&profile, &all).unwrap();
    patch(&all, "\"major\"", "\"major\", \"politics\"");
    let data = dir.join("data-all");
    write_binding(&data, &all, &skills());
    assert_eq!(text(&get(&service(setup(&extra), &data), "/api/kaoyan/status"), "state"), "ready");
    assert!(fs::read_to_string(&log).unwrap().contains(path_text(&disabled)));
}

#[test]
fn keeps_the_inherited_pythonpath_after_the_scripts_dir() {
    let tmp = tempfile::tempdir().unwrap();
    let profile = seed_without_politics(tmp.path());
    let record = "import os, sys\nfrom pathlib import Path\nif Path(sys.argv[0]).name == 'kaoyan-bridge.py':\n    Path(__file__).with_name('pythonpath.txt').write_text(os.environ['PYTHONPATH'], encoding='utf-8')\n";
    fs::write(tmp.path().join("sitecustomize.py"), record).unwrap();
    let bridge = KaoyanBridge::new(setup(&[("PYTHONPATH", path_text(tmp.path()))]).into());
    assert!(matches!(inspect(&bridge, &config_for(&profile)), BridgeResult::Ok(_)));
    let seen = fs::read_to_string(tmp.path().join("pythonpath.txt")).unwrap();
    let scripts = under(&skills(), "skills/kaoyan-dashboard/scripts");
    assert_eq!(seen, format!("{}{}{}", scripts.display(), if cfg!(windows) { ';' } else { ':' }, tmp.path().display()));
}

#[test]
fn reports_the_tail_of_a_noisy_stderr() {
    let tmp = tempfile::tempdir().unwrap();
    let lines =
        ["import sys", "sys.stderr.write('HEAD_MARKER_' + ('中' * 2500) + 'TAIL_MARKER_END\\n')", "sys.stderr.flush()", "sys.exit(7)"];
    let bridge = KaoyanBridge::new(fake_bridge(tmp.path(), &lines).into());
    let config = KaoyanConfig { profile_path: "/p".into(), skills_root: "/s".into(), python_path: None };
    let BridgeResult::Error(message) = inspect(&bridge, &config) else { panic!() };
    assert!(message.starts_with("考研 Python 桥接失败：Python 子进程已退出（code=7, signal=null）\nstderr:\n"), "{message}");
    assert!(message.contains("TAIL_MARKER_END") && !message.contains("HEAD_MARKER_") && !message.contains('\u{fffd}'));
    assert!(message.split_once("stderr:\n").unwrap().1.len() <= 4096);
    assert_eq!(bridge.pid(), None);
}

#[test]
fn a_custom_python_is_checked_and_never_replaced_by_a_search() {
    let tmp = tempfile::tempdir().unwrap();
    let profile = seed_without_politics(tmp.path());
    let real = python("import sys; print(sys.executable)", &[]);
    #[cfg(unix)]
    let good = script(&tmp.path().join("good/py"), &format!("#!/bin/sh\nexec '{}' \"$@\"\n", real.trim()));
    #[cfg(windows)]
    let good = PathBuf::from(real.trim());
    let bad = not_python(tmp.path());
    let data = tmp.path().join("data");
    // 没有 pythonPath 的旧配置照样有效。
    write_binding(&data, &profile, &skills());
    let service = service(setup(&[]), &data);
    assert!(matches!(service.config_state(), KaoyanConfigLoad::Configured { .. }));
    let save = |python: &str| {
        let mut input = format!(r#"{{"profilePath":{},"skillsRoot":{}"#, quoted(path_text(&profile)), quoted(path_text(&skills())));
        input.push_str(&format!(r#","pythonPath":{}}}"#, quoted(python)));
        match service.save_config(&parse(&input)).unwrap() {
            SaveKaoyanConfigResult::Saved { config } => Ok(config.python_path),
            SaveKaoyanConfigResult::Rejected { message } => Err(message),
        }
    };
    assert_eq!(save("relative/python3"), Err("pythonPath 必须是绝对路径".into()));
    // Windows 没有可执行位，空文件才算不可执行。
    let plain = tmp.path().join("plain");
    fs::write(&plain, if cfg!(windows) { "" } else { "x" }).unwrap();
    assert_eq!(save(path_text(&plain)), Err(format!("自定义 Python 不存在或不可执行：{}", plain.display())));
    assert_eq!(save(path_text(&bad)), Ok(Some(path_text(&bad).to_owned())));
    let KaoyanStatus::PythonMissing { message } = service.status() else { panic!() };
    assert!(message.contains(path_text(&bad)), "{message}");
    assert_eq!(save(path_text(&good)), Ok(Some(path_text(&good).to_owned())));
    assert!(matches!(service.status(), KaoyanStatus::Ready { .. }));
    assert_eq!(save("  "), Ok(None));
    assert!(matches!(service.status(), KaoyanStatus::Ready { .. }));
}

#[test]
fn misaligned_or_extra_output_discards_the_process() {
    let tmp = tempfile::tempdir().unwrap();
    let config = KaoyanConfig { profile_path: "/p".into(), skills_root: "/s".into(), python_path: None };
    for broken in ["r['id']='old'", "print('noise')", "suffix='extra'", "r['id']=r['id']; print('{}')"] {
        let body = format!(
            "    r=json.loads(line); suffix=''\n    {broken}\n    print(json.dumps(dict(r,ok=True,inspect={{}}))+'\\n'+suffix,flush=True)"
        );
        let bridge = KaoyanBridge::new(fake_bridge(tmp.path(), &["import json, sys", "for line in sys.stdin:", &body]).into());
        assert!(matches!(inspect(&bridge, &config), BridgeResult::Error(_)), "{broken}");
        assert_eq!(bridge.pid(), None, "{broken}");
    }
    // 两个请求之间多出来的输出同样让进程作废。
    let lines = [
        "import json, sys, time",
        "for line in sys.stdin:",
        "    r=json.loads(line)",
        &format!("    {ANSWER}"),
        "    time.sleep(0.2); print('late', flush=True)",
    ];
    let bridge = KaoyanBridge::new(fake_bridge(tmp.path(), &lines).into());
    assert!(matches!(inspect(&bridge, &config), BridgeResult::Ok(_)));
    let first = bridge.pid().unwrap();
    wait_until(|| bridge.pid().is_none());
    assert!(matches!(inspect(&bridge, &config), BridgeResult::Ok(_)));
    assert_ne!(bridge.pid(), Some(first));
}

#[test]
fn a_timeout_kills_the_whole_process_tree() {
    let tmp = tempfile::tempdir().unwrap();
    let pid_file = tmp.path().join("grandchild");
    let spawn = format!(
        "p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)']); open({},'w').write(str(p.pid))",
        quoted(path_text(&pid_file))
    );
    let lines = ["import subprocess, sys, time", "for line in sys.stdin:", &format!("    {spawn}"), "    time.sleep(60)"];
    let mut setup = fake_bridge(tmp.path(), &lines);
    setup.bridge_timeout = Duration::from_secs(3);
    let bridge = KaoyanBridge::new(setup.into());
    let config = KaoyanConfig { profile_path: "/p".into(), skills_root: "/s".into(), python_path: None };
    let BridgeResult::Error(message) = inspect(&bridge, &config) else { panic!() };
    assert_eq!(message, "Error: Python 子进程响应超时（3000ms）");
    assert_eq!(bridge.pid(), None);
    let grandchild = fs::read_to_string(&pid_file).unwrap().parse().unwrap();
    wait_until(|| !alive(grandchild));
}

#[test]
fn close_waits_for_the_running_request_then_kills_what_is_left() {
    let tmp = tempfile::tempdir().unwrap();
    let (started, pid_file) = (tmp.path().join("started"), tmp.path().join("grandchild"));
    // 孙进程拿着输出管道不放，子进程自己退出后它还在。
    let lines = [
        "import json, subprocess, sys, time",
        "for line in sys.stdin:",
        "    r=json.loads(line)",
        "    p=subprocess.Popen([sys.executable,'-c','import time; time.sleep(60)'])",
        &format!("    open({},'w').write(str(p.pid))", quoted(path_text(&pid_file))),
        &format!("    open({},'w').write('x')", quoted(path_text(&started))),
        "    time.sleep(1)",
        &format!("    {ANSWER}"),
    ];
    let bridge = KaoyanBridge::new(fake_bridge(tmp.path(), &lines).into());
    let config = KaoyanConfig { profile_path: "/p".into(), skills_root: "/s".into(), python_path: None };
    thread::scope(|scope| {
        let running = scope.spawn(|| inspect(&bridge, &config));
        wait_until(|| started.exists());
        let child = bridge.pid().unwrap();
        bridge.close();
        assert!(matches!(running.join().unwrap(), BridgeResult::Ok(_)));
        assert!(!alive(child));
    });
    let grandchild = fs::read_to_string(&pid_file).unwrap().parse().unwrap();
    if cfg!(windows) {
        // taskkill 按父进程找进程树，父进程先退出时找不到孙进程，旧程序也一样。
        kill(grandchild);
    }
    wait_until(|| !alive(grandchild));
    let BridgeResult::Error(message) = inspect(&bridge, &config) else { panic!() };
    assert_eq!(message, "考研桥接已关闭");
    assert_eq!(bridge.pid(), None);
}

#[test]
fn concurrent_saves_leave_one_complete_file() {
    let tmp = tempfile::tempdir().unwrap();
    let profile = tmp.path().join("profile.json");
    fs::write(&profile, "{}").unwrap();
    let config = config_for(&profile);
    thread::scope(|scope| {
        for _ in 0..8 {
            scope.spawn(|| {
                for _ in 0..20 {
                    write_config(tmp.path(), &config).unwrap();
                    let saved = fs::read_to_string(tmp.path().join("kaoyan-config.json")).unwrap();
                    assert_eq!(validate_config(&parse(&saved)), Ok(config.clone()));
                }
            });
        }
    });
    let mut names: Vec<_> = fs::read_dir(tmp.path()).unwrap().map(|entry| entry.unwrap().file_name()).collect();
    names.sort();
    assert_eq!(names, ["kaoyan-config.json", "profile.json"]);
}
