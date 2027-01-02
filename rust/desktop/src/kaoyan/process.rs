//! 启动和结束 Python：环境变量、解释器探活、进程树和管道。

use parking_lot::Mutex;
use std::collections::{BTreeMap, HashSet};
use std::ffi::{OsStr, OsString};
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::Path;
use std::process::{Child, Command, ExitStatus, Stdio};
use std::sync::mpsc::Receiver;
use std::thread;
use std::time::{Duration, Instant};
use workbench_core::js::{self, Object, Value};

pub type Env = BTreeMap<OsString, OsString>;

/// 环境变量的文字，没有时为空。Windows 的变量名不区分大小写。
pub(super) fn var<'a>(env: &'a Env, name: &str) -> &'a str {
    let found = if cfg!(windows) {
        env.iter().find(|(key, _)| key.eq_ignore_ascii_case(name)).map(|(_, value)| value)
    } else {
        env.get(OsStr::new(name))
    };
    found.and_then(|value| value.to_str()).unwrap_or_default()
}

/// 探活、看板和写回共用的环境。指向别的资料库的变量一律不继承。
pub(super) fn python_env(source: &Env, profile: Option<&str>, paths: Option<&Object>) -> Env {
    let foreign = |key: &OsStr| {
        let key = key.to_string_lossy().to_ascii_uppercase();
        key == "WRITING_DATA_DIR"
            || key.strip_prefix("KAOYAN_").is_some_and(|rest| rest.ends_with("_DATA_DIR") || rest == "PROFILE" || rest == "PROFILE_POINTER")
    };
    let mut env: Env = source.iter().filter(|(key, _)| !foreign(key)).map(|(key, value)| (key.clone(), value.clone())).collect();
    env.insert("PYTHONDONTWRITEBYTECODE".into(), "1".into());
    env.insert("PYTHONUTF8".into(), "1".into());
    if let Some(profile) = profile.filter(|profile| !profile.is_empty()) {
        env.insert("KAOYAN_PROFILE".into(), profile.into());
    }
    for subject in ["vocab", "math", "politics", "reading", "writing"] {
        if let Some(path) = paths.and_then(|paths| paths.get(subject)).and_then(Value::as_str).filter(|path| !path.is_empty()) {
            env.insert(format!("KAOYAN_{}_DATA_DIR", subject.to_ascii_uppercase()).into(), path.into());
        }
    }
    env
}

/// 子进程自成一个进程组（Windows 下不弹窗口），超时和关闭时连同它启动的进程一起结束。
pub(super) fn command(program: &str, env: &Env) -> Command {
    let mut command = Command::new(program);
    command.env_clear().envs(env);
    #[cfg(unix)]
    std::os::unix::process::CommandExt::process_group(&mut command, 0);
    #[cfg(windows)]
    std::os::windows::process::CommandExt::creation_flags(&mut command, CREATE_NO_WINDOW);
    command
}

#[cfg(windows)]
const CREATE_NO_WINDOW: u32 = 0x0800_0000;

#[cfg(unix)]
pub(super) fn kill_tree(pid: u32) -> bool {
    use rustix::process::{Pid, Signal, kill_process_group};
    i32::try_from(pid).ok().and_then(Pid::from_raw).is_some_and(|group| kill_process_group(group, Signal::KILL).is_ok())
}

#[cfg(windows)]
pub(super) fn kill_tree(pid: u32) -> bool {
    let root = std::env::var_os("SystemRoot").unwrap_or_else(|| r"C:\Windows".into());
    let mut taskkill = Command::new(Path::new(&root).join("System32").join("taskkill.exe"));
    std::os::windows::process::CommandExt::creation_flags(&mut taskkill, CREATE_NO_WINDOW);
    taskkill.args(["/PID", &pid.to_string(), "/T", "/F"]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    taskkill.status().is_ok_and(|status| status.success())
}

pub(super) fn stop_tree(child: &mut Child) {
    if !kill_tree(child.id()) {
        // 已经退出时这里会失败，不需要处理。
        let _ = child.kill();
    }
}

pub(super) enum Event {
    Data(Vec<u8>),
    /// 一条输出管道读完了。
    Closed,
    WriteFailed(String),
}

/// 后台线程读一个管道，每块交给 `sink`，读完交一个 None。
pub(super) fn pump(pipe: Option<impl Read + Send + 'static>, mut sink: impl FnMut(Option<&[u8]>) + Send + 'static) {
    thread::spawn(move || {
        if let Some(mut pipe) = pipe {
            let mut buffer = [0; 8192];
            loop {
                match pipe.read(&mut buffer) {
                    Ok(0) => break,
                    Ok(count) => sink(buffer.get(..count)),
                    Err(error) if error.kind() == ErrorKind::Interrupted => {}
                    Err(_) => break,
                }
            }
        }
        sink(None);
    });
}

/// 等到 `open` 条管道都读完且进程退出；到 `deadline` 还没有时返回 None。
pub(super) fn wait_closed(child: &mut Child, events: &Receiver<Event>, open: &mut u8, deadline: Instant) -> Option<ExitStatus> {
    while *open > 0 {
        if let Event::Closed = events.recv_timeout(deadline.saturating_duration_since(Instant::now())).ok()? {
            *open -= 1;
        }
    }
    wait_exit(child, deadline)
}

fn wait_exit(child: &mut Child, deadline: Instant) -> Option<ExitStatus> {
    loop {
        if let Ok(Some(status)) = child.try_wait() {
            return Some(status);
        }
        if Instant::now() >= deadline {
            return None;
        }
        thread::sleep(Duration::from_millis(5));
    }
}

/// 结束进程的信号名，正常退出时为 None。
pub(super) fn signal_name(status: ExitStatus) -> Option<String> {
    #[cfg(unix)]
    let signal = std::os::unix::process::ExitStatusExt::signal(&status);
    #[cfg(windows)]
    let signal: Option<i32> = {
        let _ = status;
        None
    };
    signal.map(|signal| match signal {
        2 => "SIGINT".into(),
        6 => "SIGABRT".into(),
        9 => "SIGKILL".into(),
        11 => "SIGSEGV".into(),
        15 => "SIGTERM".into(),
        other => other.to_string(),
    })
}

/// 退出码。Windows 上和 Node 一样按无符号数看，崩溃码不会变成负数。
pub(super) fn exit_code(status: ExitStatus) -> Option<i64> {
    status.code().map(|code| if cfg!(windows) { i64::from(code.cast_unsigned()) } else { i64::from(code) })
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(super) struct Launch {
    pub command: String,
    pub prefix_args: &'static [&'static str],
}

const PROBE_TIMEOUT: Duration = Duration::from_secs(5);
const PROBE_CODE: &str = "import sys; assert sys.version_info >= (3, 10)";
const MISSING_HINT: &str = "请安装 Python 3.10+，或在「设置 -> 考研驾驶舱」中指定自定义 Python 路径。";

/// 只记成功的结果，中途装好 Python 后刷新就能找到。
static LAUNCHES: Mutex<BTreeMap<[String; 4], Launch>> = Mutex::new(BTreeMap::new());

pub(super) fn invalidate_launch_cache() {
    LAUNCHES.lock().clear();
}

/// Windows 上的 .bat/.cmd 包装脚本不能直接启动。
pub(super) fn is_windows_batch(path: &str) -> bool {
    let lower = path.to_ascii_lowercase();
    cfg!(windows) && (lower.ends_with(".bat") || lower.ends_with(".cmd"))
}

#[cfg(unix)]
pub(super) fn is_executable_candidate(path: &Path) -> bool {
    fs::metadata(path).is_ok_and(|meta| meta.is_file() && meta.len() > 0) && rustix::fs::access(path, rustix::fs::Access::EXEC_OK).is_ok()
}

/// 商店版 Python 的应用执行别名大小是 0，跟随读取还可能被拒绝，留给探活实跑判定。
#[cfg(windows)]
pub(super) fn is_executable_candidate(path: &Path) -> bool {
    use std::os::windows::fs::MetadataExt;
    const REPARSE_POINT: u32 = 0x400;
    if is_windows_batch(&path.to_string_lossy()) {
        return false;
    }
    let link = fs::symlink_metadata(path);
    match fs::metadata(path) {
        Ok(meta) => meta.is_file() && (meta.len() > 0 || link.is_ok_and(|link| link.file_attributes() & REPARSE_POINT != 0)),
        Err(error) => error.kind() == ErrorKind::PermissionDenied && link.is_ok_and(|link| !link.is_dir()),
    }
}

fn probe(program: &str, prefix_args: &[&str], env: &Env) -> bool {
    let mut probe = command(program, &python_env(env, None, None));
    probe.args(prefix_args).args(["-B", "-c", PROBE_CODE]).stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null());
    let Ok(mut child) = probe.spawn() else { return false };
    let status = wait_exit(&mut child, Instant::now() + PROBE_TIMEOUT);
    if status.is_none() {
        stop_tree(&mut child);
        wait_exit(&mut child, Instant::now() + Duration::from_secs(2));
    }
    status.is_some_and(|status| status.success())
}

fn search_path(env: &Env, windows: bool) -> Option<Launch> {
    let candidates: &[(&str, &'static [&'static str])] =
        if windows { &[("python", &[]), ("py", &["-3"]), ("python3", &[])] } else { &[("python3", &[]), ("python", &[])] };
    let extensions: &[&str] = if windows { &[".exe", ""] } else { &[""] };
    let path = var(env, "PATH");
    let dirs: Vec<_> = std::env::split_paths(path).filter(|dir| !dir.as_os_str().is_empty()).collect();
    let mut seen = HashSet::new();
    for &(name, prefix_args) in candidates {
        for file in dirs.iter().flat_map(|dir| extensions.iter().map(move |extension| dir.join(format!("{name}{extension}")))) {
            if !seen.insert(file.clone()) || !is_executable_candidate(&file) {
                continue;
            }
            let command = file.to_string_lossy().into_owned();
            if probe(&command, prefix_args, env) {
                return Some(Launch { command, prefix_args });
            }
        }
    }
    None
}

/// 只读桥与写回命令共用的解释器解析。优先级：测试指定 > 自定义路径 > `WORKBENCH_KAOYAN_PYTHON` > PATH 里探活。
/// 测试指定和环境变量指定的解释器不探活，记录访问用的包装脚本不认 `-c`。
pub(super) fn resolve_launch(explicit: Option<&str>, configured: Option<&str>, env: &Env) -> Result<Launch, String> {
    let explicit = js::trim(explicit.unwrap_or_default());
    let configured = js::trim(configured.unwrap_or_default());
    let from_env = js::trim(var(env, "WORKBENCH_KAOYAN_PYTHON"));
    let key = [explicit, configured, from_env, var(env, "PATH")].map(str::to_owned);
    if let Some(launch) = LAUNCHES.lock().get(&key) {
        return Ok(launch.clone());
    }
    let direct = |command: &str| Launch { command: command.to_owned(), prefix_args: &[] };
    let launch = if !explicit.is_empty() {
        direct(explicit)
    } else if !configured.is_empty() {
        if is_windows_batch(configured) {
            return Err(format!("Windows 下不支持直接启动 .bat 或 .cmd 包装脚本，请选择真实的 python.exe：{configured}。{MISSING_HINT}"));
        }
        if !(is_executable_candidate(Path::new(configured)) && probe(configured, &[], env)) {
            return Err(format!("自定义 Python 路径不可用（需要 Python 3.10+）：{configured}。{MISSING_HINT}"));
        }
        direct(configured)
    } else if !from_env.is_empty() {
        direct(from_env)
    } else {
        search_path(env, cfg!(windows)).ok_or_else(|| format!("未找到可用的 Python 3.10+ 解释器。{MISSING_HINT}"))?
    };
    LAUNCHES.lock().insert(key, launch.clone());
    Ok(launch)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    fn script(dir: &Path, name: &str, body: &str) -> String {
        fs::create_dir_all(dir).unwrap();
        let file = dir.join(name);
        fs::write(&file, format!("#!/bin/sh\n{body}\n")).unwrap();
        fs::set_permissions(&file, std::os::unix::fs::PermissionsExt::from_mode(0o755)).unwrap();
        file.to_string_lossy().into_owned()
    }

    fn env_of(entries: &[(&str, &str)]) -> Env {
        entries.iter().map(|(key, value)| ((*key).into(), (*value).into())).collect()
    }

    #[test]
    fn drops_variables_that_point_at_other_libraries() {
        let source = env_of(&[
            ("KAOYAN_VOCAB_DATA_DIR", "/b"),
            ("kaoyan_profile", "/b"),
            ("KAOYAN_PROFILE_POINTER", "/b"),
            ("WRITING_DATA_DIR", "/b"),
            ("KAOYAN_AUDIT_LOG", "/log"),
            ("KAOYAN_DATA_DIR", "kept"),
        ]);
        let paths: Object = [("vocab", "/a/vocab"), ("major", "/a/major.json"), ("math", "")].into_iter().collect();
        let env = python_env(&source, Some("/a/profile.json"), Some(&paths));
        let expected = env_of(&[
            ("KAOYAN_AUDIT_LOG", "/log"),
            ("KAOYAN_DATA_DIR", "kept"),
            ("KAOYAN_PROFILE", "/a/profile.json"),
            ("KAOYAN_VOCAB_DATA_DIR", "/a/vocab"),
            ("PYTHONDONTWRITEBYTECODE", "1"),
            ("PYTHONUTF8", "1"),
        ]);
        assert_eq!(env, expected);
    }

    #[cfg(unix)]
    #[test]
    fn probes_candidates_in_order_and_caches_only_success() {
        let tmp = tempfile::tempdir().unwrap();
        let works = "exit 0";
        let broken = "exit 9";
        // python3 不可用时退到 python。
        let posix = tmp.path().join("posix");
        script(&posix, "python3", broken);
        let good = script(&posix, "python", works);
        let env = env_of(&[("PATH", posix.to_str().unwrap())]);
        assert_eq!(resolve_launch(None, None, &env), Ok(Launch { command: good.clone(), prefix_args: &[] }));
        fs::remove_file(&good).unwrap();
        assert_eq!(resolve_launch(None, None, &env).map(|launch| launch.command), Ok(good));
        invalidate_launch_cache();
        assert_eq!(resolve_launch(None, None, &env), Err(format!("未找到可用的 Python 3.10+ 解释器。{MISSING_HINT}")));
        // 失败不缓存。
        let late = script(&posix, "python3", works);
        assert_eq!(resolve_launch(None, None, &env).map(|launch| launch.command), Ok(late));

        // Windows 的次序：python，然后 py -3。
        let win = tmp.path().join("win");
        script(&win, "python", broken);
        let launcher = script(&win, "py", "[ \"$1\" = \"-3\" ] || exit 2");
        script(&win, "python3", works);
        let env = env_of(&[("PATH", win.to_str().unwrap())]);
        assert_eq!(search_path(&env, true), Some(Launch { command: launcher, prefix_args: &["-3"] }));
    }

    #[cfg(unix)]
    #[test]
    fn a_configured_path_never_falls_back_to_the_search() {
        let tmp = tempfile::tempdir().unwrap();
        script(tmp.path(), "python3", "exit 0");
        let bad = script(&tmp.path().join("custom"), "bad-py", "exit 9009");
        let env = env_of(&[("PATH", tmp.path().to_str().unwrap()), ("WORKBENCH_KAOYAN_PYTHON", "/from/env")]);
        let message = format!("自定义 Python 路径不可用（需要 Python 3.10+）：{bad}。{MISSING_HINT}");
        assert_eq!(resolve_launch(None, Some(&bad), &env), Err(message));
        assert_eq!(resolve_launch(None, None, &env).map(|launch| launch.command), Ok("/from/env".to_owned()));
        assert_eq!(resolve_launch(Some(" /explicit "), Some(&bad), &env).map(|launch| launch.command), Ok("/explicit".to_owned()));
    }

    #[cfg(windows)]
    #[test]
    fn batch_wrappers_are_not_interpreters() {
        let tmp = tempfile::tempdir().unwrap();
        for name in ["python.bat", "python.CMD"] {
            let file = tmp.path().join(name);
            fs::write(&file, "@echo off\r\nexit /b 0\r\n").unwrap();
            assert!(!is_executable_candidate(&file), "{name}");
            let error = resolve_launch(None, file.to_str(), &Env::new()).unwrap_err();
            assert!(error.contains("不支持直接启动 .bat 或 .cmd"), "{error}");
        }
    }

    /// 没装应用执行别名的机器上什么也不查。
    #[cfg(windows)]
    #[test]
    fn the_store_alias_is_accepted() {
        let Some(local) = std::env::var_os("LOCALAPPDATA") else { return };
        let alias = Path::new(&local).join(r"Microsoft\WindowsApps\python3.exe");
        if fs::symlink_metadata(&alias).is_ok() {
            assert!(is_executable_candidate(&alias), "{}", alias.display());
        }
    }

    #[cfg(windows)]
    #[test]
    fn the_path_search_skips_empty_stubs_and_batch_wrappers() {
        let found = Command::new("python").args(["-c", "import sys; print(sys.executable)"]).env("PYTHONUTF8", "1").output().unwrap();
        let real_dir = Path::new(String::from_utf8(found.stdout).unwrap().trim()).parent().unwrap().to_owned();
        let tmp = tempfile::tempdir().unwrap();
        let (empty, batch) = (tmp.path().join("empty"), tmp.path().join("batch"));
        fs::create_dir_all(&empty).unwrap();
        fs::create_dir_all(&batch).unwrap();
        fs::write(empty.join("python.exe"), "").unwrap();
        fs::write(batch.join("python.bat"), "@echo off\r\nexit /b 0\r\n").unwrap();
        let mut env: Env = std::env::vars_os().filter(|(key, _)| !key.eq_ignore_ascii_case("PATH")).collect();
        env.insert("PATH".into(), std::env::join_paths([&empty, &batch, &real_dir]).unwrap());
        let command = real_dir.join("python.exe").to_string_lossy().into_owned();
        assert_eq!(search_path(&env, true), Some(Launch { command, prefix_args: &[] }));
    }
}
