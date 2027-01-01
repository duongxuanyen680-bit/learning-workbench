//! 工作区锁：同一个数据目录同时只让一个实例打开。锁文件带心跳，异常退出后能认出是旧锁。

use super::paths::{compare_key, real_path};
use super::workspace_files::{RealIo, lstat_if_present, write_atomic};
use crate::error::Result;
use crate::js::{self, Value};
use parking_lot::Mutex;
use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::thread::{self, JoinHandle};
use std::time::{Duration, UNIX_EPOCH};

pub const WORKSPACE_LOCK_FILE: &str = ".workbench.lock";

const HEARTBEAT: Duration = Duration::from_secs(10);
/// 别的电脑上的锁，心跳超过这个时间算失效。
const HEARTBEAT_STALE_MS: i64 = 45_000;
/// 读不出内容的锁和回收标记超过这个时间算失效。
const UNREADABLE_STALE_MS: i64 = 15_000;

#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LockInfo {
    version: u8,
    pub pid: f64,
    pub instance_id: String,
    pub hostname: String,
    pub started_at: String,
    pub heartbeat_at: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub user_data_dir: Option<String>,
}

impl LockInfo {
    fn parse(text: &str) -> Option<Self> {
        let value = js::parse_json(text)?;
        let text = |key| value.get(key).and_then(Value::as_str).map(str::to_owned);
        let filled = |key| text(key).filter(|text| !text.is_empty());
        let pid = value.get("pid").and_then(Value::as_f64).filter(|pid| pid.fract() == 0.0 && *pid > 0.0)?;
        let user_data_dir = match value.get("userDataDir") {
            None => None,
            Some(dir) => Some(dir.as_str()?.to_owned()),
        };
        (value.get("version").and_then(Value::as_f64) == Some(1.0)).then_some(())?;
        Some(Self {
            version: 1,
            pid,
            instance_id: filled("instanceId")?,
            hostname: filled("hostname")?,
            started_at: text("startedAt")?,
            heartbeat_at: text("heartbeatAt")?,
            user_data_dir,
        })
    }
}

/// 本进程持有的锁。
static ACTIVE: Mutex<BTreeMap<PathBuf, Arc<Mutex<LockInfo>>>> = Mutex::new(BTreeMap::new());

fn host_name() -> String {
    gethostname::gethostname().to_string_lossy().into_owned()
}

#[cfg(unix)]
fn process_alive(pid: u32) -> bool {
    use rustix::process::{Pid, test_kill_process};
    i32::try_from(pid)
        .ok()
        .and_then(Pid::from_raw)
        .is_some_and(|pid| matches!(test_kill_process(pid), Ok(()) | Err(rustix::io::Errno::PERM)))
}

#[cfg(windows)]
fn process_alive(pid: u32) -> bool {
    use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};
    let pid = Pid::from_u32(pid);
    let mut system = System::new();
    system.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, ProcessRefreshKind::nothing());
    system.process(pid).is_some()
}

fn read_lock(path: &Path) -> Result<Option<LockInfo>> {
    match fs::read(path) {
        Ok(bytes) => Ok(LockInfo::parse(&String::from_utf8_lossy(&bytes))),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn modified_ms(meta: &fs::Metadata) -> i64 {
    let since = meta.modified().ok().and_then(|time| time.duration_since(UNIX_EPOCH).ok());
    since.map_or(0, |since| since.as_millis() as i64)
}

struct Found {
    holder: Option<LockInfo>,
    alive: bool,
}

fn inspect_lock(path: &Path) -> Result<Option<Found>> {
    let mut retry = 0;
    loop {
        let Some(meta) = lstat_if_present(path)? else { return Ok(None) };
        if !meta.is_file() {
            return Ok(Some(Found { holder: None, alive: true }));
        }
        if let Some(holder) = read_lock(path)? {
            let alive = if holder.hostname == host_name() {
                holder.pid <= f64::from(u32::MAX) && process_alive(holder.pid as u32)
            } else {
                let heartbeat = js::date_parse(&holder.heartbeat_at).unwrap_or_else(|| modified_ms(&meta));
                js::now_ms() - heartbeat < HEARTBEAT_STALE_MS
            };
            return Ok(Some(Found { holder: Some(holder), alive }));
        }
        // 排他创建与首次写入之间，读者可能看到不完整的 JSON。
        if retry == 3 {
            let alive = js::now_ms() - modified_ms(&meta) < UNREADABLE_STALE_MS;
            return Ok(Some(Found { holder: None, alive }));
        }
        retry += 1;
        thread::sleep(Duration::from_millis(50));
    }
}

fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.as_os_str().to_owned();
    name.push(suffix);
    name.into()
}

fn remove_if_present(path: &Path) -> Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// 串行复查和移走旧锁，避免两个回收者先后把新持有者的锁也移走。
fn break_stale_lock(path: &Path) -> Result<()> {
    let guard = with_suffix(path, ".stale.guard");
    let file = match File::options().write(true).create_new(true).open(&guard) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::AlreadyExists => {
            let expired =
                lstat_if_present(&guard)?.is_some_and(|meta| meta.is_file() && js::now_ms() - modified_ms(&meta) >= UNREADABLE_STALE_MS);
            if expired {
                remove_if_present(&guard)?;
            } else {
                thread::sleep(Duration::from_millis(50));
            }
            return Ok(());
        }
        Err(error) => return Err(error.into()),
    };
    let removed = (|| {
        if inspect_lock(path)?.is_none_or(|current| current.alive) {
            return Ok(());
        }
        let stale = with_suffix(path, &format!(".stale.{}", js::random_uuid()));
        match fs::rename(path, &stale) {
            Ok(()) => {
                // 移走即已失效，删不掉不要紧。
                let _ = fs::remove_file(&stale);
                Ok(())
            }
            Err(error) if error.kind() == ErrorKind::NotFound => Ok(()),
            Err(error) => Err(error.into()),
        }
    })();
    drop(file);
    remove_if_present(&guard)?;
    removed
}

/// 锁文件仍是本实例写的那份。
fn owns(path: &Path, instance_id: &str) -> Result<bool> {
    Ok(read_lock(path)?.is_some_and(|lock| lock.instance_id == instance_id))
}

/// 写一次心跳。锁已经不属于本实例时返回 false。
fn refresh(path: &Path, info: &Mutex<LockInfo>, releasing: &AtomicBool) -> Result<bool> {
    let mut next = info.lock().clone();
    next.heartbeat_at = js::iso_time(js::now_ms());
    let mut still_ours = || Ok(owns(path, &next.instance_id)? && !releasing.load(Ordering::SeqCst));
    let written = write_atomic(&RealIo, path, js::to_json(&next).as_bytes(), Some(&mut still_ours))?;
    if written {
        info.lock().heartbeat_at = next.heartbeat_at;
    }
    Ok(written)
}

/// 持有中的锁。丢弃时释放。
pub struct WorkspaceLock {
    canonical_dir: PathBuf,
    instance_id: String,
    info: Arc<Mutex<LockInfo>>,
    releasing: Arc<AtomicBool>,
    heartbeat: Option<(mpsc::Sender<()>, JoinHandle<()>)>,
}

impl WorkspaceLock {
    pub fn canonical_dir(&self) -> &Path {
        &self.canonical_dir
    }

    pub fn info(&self) -> LockInfo {
        self.info.lock().clone()
    }

    fn lock_path(&self) -> PathBuf {
        self.canonical_dir.join(WORKSPACE_LOCK_FILE)
    }

    /// 停止心跳并删除锁文件。别人的锁原样保留。
    pub fn release(mut self) -> Result<()> {
        self.stop()
    }

    fn stop(&mut self) -> Result<()> {
        let Some((sender, thread)) = self.heartbeat.take() else { return Ok(()) };
        self.releasing.store(true, Ordering::SeqCst);
        drop(sender);
        // 心跳线程出错退出时锁照样删除。
        let _ = thread.join();
        let path = self.lock_path();
        let removed = owns(&path, &self.instance_id).and_then(|ours| if ours { remove_if_present(&path) } else { Ok(()) });
        ACTIVE.lock().remove(&compare_key(&self.canonical_dir));
        removed
    }

    fn start(canonical_dir: PathBuf, info: LockInfo) -> Self {
        let path = canonical_dir.join(WORKSPACE_LOCK_FILE);
        let instance_id = info.instance_id.clone();
        let info = Arc::new(Mutex::new(info));
        let releasing = Arc::new(AtomicBool::new(false));
        let (sender, stopped) = mpsc::channel::<()>();
        let thread = thread::spawn({
            let (info, releasing) = (info.clone(), releasing.clone());
            move || {
                while stopped.recv_timeout(HEARTBEAT) == Err(RecvTimeoutError::Timeout) {
                    match refresh(&path, &info, &releasing) {
                        Ok(true) => {}
                        Ok(false) => break,
                        Err(error) => eprintln!("[workspace] 更新工作区锁失败 {error}"),
                    }
                }
            }
        });
        ACTIVE.lock().insert(compare_key(&canonical_dir), info.clone());
        Self { canonical_dir, instance_id, info, releasing, heartbeat: Some((sender, thread)) }
    }
}

impl Drop for WorkspaceLock {
    fn drop(&mut self) {
        // 删不掉时留给下次启动按 PID 判断。
        let _ = self.stop();
    }
}

pub enum Acquire {
    Acquired(WorkspaceLock),
    Locked { holder: Option<LockInfo>, canonical_dir: PathBuf },
}

pub fn acquire_workspace_lock(data_dir: &Path, user_data_dir: Option<&str>) -> Result<Acquire> {
    let canonical_dir = real_path(data_dir)?;
    let key = compare_key(&canonical_dir);
    let path = canonical_dir.join(WORKSPACE_LOCK_FILE);

    for _ in 0..4 {
        let active = ACTIVE.lock().get(&key).map(|info| info.lock().clone());
        if let Some(holder) = active {
            return Ok(Acquire::Locked { holder: Some(holder), canonical_dir });
        }
        let mut file = match File::options().write(true).create_new(true).open(&path) {
            Ok(file) => file,
            Err(error) if error.kind() == ErrorKind::AlreadyExists => {
                match inspect_lock(&path)? {
                    Some(Found { holder, alive: true }) => return Ok(Acquire::Locked { holder, canonical_dir }),
                    Some(_) => break_stale_lock(&path)?,
                    None => {}
                }
                continue;
            }
            Err(error) => return Err(error.into()),
        };
        let now = js::iso_time(js::now_ms());
        let info = LockInfo {
            version: 1,
            pid: f64::from(std::process::id()),
            instance_id: js::random_uuid(),
            hostname: host_name(),
            started_at: now.clone(),
            heartbeat_at: now,
            user_data_dir: user_data_dir.map(str::to_owned),
        };
        let written = file.write_all(js::to_json(&info).as_bytes()).and_then(|()| file.sync_all());
        drop(file);
        written.inspect_err(|_| {
            let _ = fs::remove_file(&path);
        })?;
        return Ok(Acquire::Acquired(WorkspaceLock::start(canonical_dir, info)));
    }
    let holder = inspect_lock(&path)?.and_then(|found| found.holder);
    Ok(Acquire::Locked { holder, canonical_dir })
}
