//! 对着真实的 Python 桥接和 kaoyan-skills 跑。技能库取 `KAOYAN_SKILLS_REPO`，缺省为仓库旁的 `kaoyan-skills`。

#![allow(clippy::unwrap_used, clippy::expect_used, clippy::panic, clippy::indexing_slicing)]

mod actions;
mod bridge;

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;
use workbench_core::http::{Body, Request, Response};
use workbench_core::js::{self, Object, Value};
use workbench_core::runtime::paths::real_path;
use workbench_desktop::kaoyan::{Env, KaoyanService, KaoyanSetup};

pub const TODAY: &str = "2026-12-25";

pub fn root() -> PathBuf {
    real_path(&Path::new(env!("CARGO_MANIFEST_DIR")).join("../..")).unwrap()
}

pub fn skills() -> PathBuf {
    let named = std::env::var_os("KAOYAN_SKILLS_REPO").map_or_else(|| root().join("../kaoyan-skills"), PathBuf::from);
    real_path(&named).expect("找不到 kaoyan-skills，用 KAOYAN_SKILLS_REPO 指定")
}

/// `base` 下的相对路径，换成系统自己的分隔符，可以逐字比较。
pub fn under(base: &Path, relative: &str) -> PathBuf {
    base.join(relative).components().collect()
}

pub fn bridge_script() -> PathBuf {
    root().join("rust/desktop/python/kaoyan-bridge.py")
}

/// 当前环境加上固定的测试时钟和 `extra`。
pub fn env_with(extra: &[(&str, &str)]) -> Env {
    let mut env: Env = std::env::vars_os().collect();
    for (key, value) in
        [("WORKBENCH_ALLOW_TEST_CLOCK", "1"), ("WORKBENCH_TEST_DATE", TODAY), ("PYTHONDONTWRITEBYTECODE", "1")].iter().chain(extra)
    {
        env.insert(key.into(), value.into());
    }
    env
}

pub fn setup(extra: &[(&str, &str)]) -> KaoyanSetup {
    KaoyanSetup::new(bridge_script(), env_with(extra))
}

pub fn python(code: &str, args: &[&str]) -> String {
    let output = Command::new(if cfg!(windows) { "python" } else { "python3" })
        .args(["-B", "-c", code])
        .args(args)
        .env("PYTHONDONTWRITEBYTECODE", "1")
        .env("PYTHONUTF8", "1")
        .output()
        .unwrap();
    assert!(output.status.success(), "{}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap()
}

pub fn path_text(path: &Path) -> &str {
    path.to_str().unwrap()
}

pub const ALL_SUBJECTS: &str = r#"["math","vocab","reading","writing","politics","major"]"#;

/// 用看板自带的种子数据建一个考研工作区，返回 profile.json。种子里中断的评分会让写回先被拒绝，默认清掉。
pub fn seed(workspace: &Path, enabled: &str, keep_interrupted: bool) -> PathBuf {
    fs::create_dir_all(workspace).unwrap();
    let code = r"import sys, json
sys.path.insert(0, sys.argv[1])
import test_dashboard as t
from pathlib import Path
ws = Path(sys.argv[2])
t.seed_full_workspace(ws)
def edit(file, change):
    data = json.loads(file.read_text(encoding='utf-8'))
    change(data)
    file.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\n', encoding='utf-8')
edit(ws / 'profile.json', lambda d: d.update(enabled_subjects=json.loads(sys.argv[3])))
edit(ws / 'data' / 'major' / 'recite-store.json', lambda d: d.setdefault('batches', {}))
";
    python(code, &[path_text(&skills().join("skills/kaoyan-dashboard/scripts")), path_text(workspace), enabled]);
    if !keep_interrupted {
        let _ = fs::remove_dir_all(workspace.join("data/vocab/.grade-pending"));
    }
    workspace.join("profile.json")
}

pub fn copy_tree(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap().map(Result::unwrap) {
        let (source, target) = (entry.path(), to.join(entry.file_name()));
        if entry.file_name() == "__pycache__" || entry.file_name() == ".git" {
            continue;
        }
        if source.is_dir() {
            copy_tree(&source, &target);
        } else {
            fs::copy(source, target).unwrap();
        }
    }
}

/// 目录里每个文件的内容，目录记为空。
pub fn tree(dir: &Path) -> BTreeMap<PathBuf, Vec<u8>> {
    let mut found = BTreeMap::new();
    let mut pending = vec![dir.to_owned()];
    while let Some(next) = pending.pop() {
        for entry in fs::read_dir(next).unwrap().map(Result::unwrap) {
            let path = entry.path();
            if entry.file_name() == ".git" {
                continue;
            }
            let content = if path.is_dir() {
                pending.push(path.clone());
                Vec::new()
            } else {
                fs::read(&path).unwrap()
            };
            found.insert(path.strip_prefix(dir).unwrap().to_owned(), content);
        }
    }
    found
}

#[cfg(unix)]
pub fn script(file: &Path, body: &str) -> PathBuf {
    use std::os::unix::fs::PermissionsExt;
    fs::create_dir_all(file.parent().unwrap()).unwrap();
    fs::write(file, body).unwrap();
    fs::set_permissions(file, fs::Permissions::from_mode(0o755)).unwrap();
    file.to_owned()
}

/// 能启动、但不是 Python 的程序。
#[cfg(unix)]
pub fn not_python(dir: &Path) -> PathBuf {
    script(&dir.join("bad-python"), "#!/bin/sh\nexit 9009\n")
}

#[cfg(windows)]
pub fn not_python(dir: &Path) -> PathBuf {
    let system = PathBuf::from(std::env::var_os("SystemRoot").unwrap()).join("System32");
    let file = dir.join("bad-python.exe");
    fs::copy(system.join("where.exe"), &file).unwrap();
    file
}

pub fn kill(pid: u32) {
    let pid = pid.to_string();
    let mut command = Command::new(if cfg!(windows) { "taskkill" } else { "kill" });
    command.args(if cfg!(windows) { ["/F", "/PID"].as_slice() } else { &["-9"] }).arg(pid);
    assert!(command.output().unwrap().status.success());
}

/// 在 `file` 里把 `from` 换成 `to`，必须换到。
pub fn patch(file: &Path, from: &str, to: &str) {
    let text = fs::read_to_string(file).unwrap();
    assert!(text.contains(from), "{from}");
    fs::write(file, text.replace(from, to)).unwrap();
}

pub fn write_binding(data_dir: &Path, profile: &Path, skills_root: &Path) {
    fs::create_dir_all(data_dir).unwrap();
    let text = format!(r#"{{"profilePath":{},"skillsRoot":{}}}"#, quoted(path_text(profile)), quoted(path_text(skills_root)));
    fs::write(data_dir.join("kaoyan-config.json"), text).unwrap();
}

pub fn quoted(text: &str) -> String {
    js::to_json(text)
}

pub fn service(setup: KaoyanSetup, data_dir: &Path) -> KaoyanService {
    fs::create_dir_all(data_dir).unwrap();
    let service = KaoyanService::new(setup);
    service.reload(data_dir);
    service
}

pub fn parse(text: &str) -> Value {
    js::parse_json(text).unwrap_or_else(|| panic!("{text}"))
}

pub fn json_of(response: Response) -> (u16, Value) {
    let Body::Bytes(bytes) = response.body else { panic!("不是 JSON 响应") };
    (response.status, parse(std::str::from_utf8(&bytes).unwrap()))
}

pub fn call(service: &KaoyanService, method: &str, target: &str, body: &str) -> (u16, Value) {
    let mut request = Request::new(method, target, Vec::new(), Box::new(body.as_bytes())).unwrap();
    json_of(service.handle(&mut request))
}

pub fn get(service: &KaoyanService, path: &str) -> Value {
    let (status, body) = call(service, "GET", path, "");
    assert_eq!(status, 200, "{}", js::to_json(&body));
    body
}

/// `a.b.0.c`
pub fn at<'a>(value: &'a Value, path: &str) -> Option<&'a Value> {
    path.split('.').try_fold(value, |value, key| match value.as_array() {
        Some(items) => items.get(key.parse::<usize>().ok()?),
        None => value.get(key),
    })
}

pub fn text<'a>(value: &'a Value, path: &str) -> &'a str {
    at(value, path).and_then(Value::as_str).unwrap_or_else(|| panic!("缺少 {path}：{}", js::to_json(value)))
}

pub fn object(value: &Value) -> Object {
    value.as_object().unwrap().clone()
}

/// 进程还在运行。已经结束、等着回收的不算。
pub fn alive(pid: u32) -> bool {
    if cfg!(windows) {
        let output = Command::new("tasklist").args(["/NH", "/FO", "CSV", "/FI", &format!("PID eq {pid}")]).output().unwrap();
        return String::from_utf8_lossy(&output.stdout).contains(&format!("\"{pid}\""));
    }
    let output = Command::new("ps").args(["-o", "stat=", "-p", &pid.to_string()]).output().unwrap();
    let state = String::from_utf8_lossy(&output.stdout);
    !state.trim().is_empty() && !state.trim().starts_with('Z')
}

/// 让每个 Python 进程记下自己的参数和对 `KAOYAN_DISABLED_DIR` 的访问。返回要放进 `PYTHONPATH` 的目录。
pub fn audit_site(dir: &Path) -> PathBuf {
    let site = dir.join("audit-site");
    fs::create_dir_all(&site).unwrap();
    let hook = r"import json, os, sys
argv = list(sys.orig_argv[1:])
log = os.environ.get('KAOYAN_ARGV_LOG')
if log and '-c' not in argv:
    with open(log, 'a', encoding='utf-8') as fh:
        fh.write(json.dumps({'argv': argv, 'noB': os.environ.get('PYTHONDONTWRITEBYTECODE'), 'utf8': os.environ.get('PYTHONUTF8'), 'profile': os.environ.get('KAOYAN_PROFILE')}) + '\n')
AUDIT = os.environ.get('KAOYAN_AUDIT_LOG')
TARGET = os.environ.get('KAOYAN_DISABLED_DIR')
def hook(event, args):
    if event not in ('open', 'os.listdir', 'os.scandir', 'os.mkdir', 'os.remove', 'os.rename') or not args:
        return
    if not isinstance(args[0], (str, bytes, os.PathLike)):
        return
    path = os.path.realpath(os.fsdecode(args[0]))
    if path == TARGET or path.startswith(TARGET + os.sep):
        with open(AUDIT, 'a', encoding='utf-8') as fh:
            fh.write(event + ' ' + path + '\n')
if AUDIT and TARGET:
    sys.addaudithook(hook)
";
    fs::write(site.join("sitecustomize.py"), hook).unwrap();
    site
}
