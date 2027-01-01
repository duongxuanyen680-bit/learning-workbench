//! 工作区里的文件写入：先写临时文件并落盘，再一步换到目标名。

use super::paths::{absolute, compare_key};
use crate::error::{Result, io_code};
use crate::js;
use parking_lot::{Mutex, MutexGuard};
use std::collections::BTreeMap;
use std::fs::{self, File, Metadata};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Arc, LazyLock};
use std::time::Duration;

pub const MIRROR_MANIFEST_FILE: &str = ".workbench-manifest.json";

/// 可能失败的几个文件系统动作。正式运行用 [`RealIo`]，测试换成会出错的实现。
pub trait FileIo: Sync {
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        fs::rename(from, to)
    }

    fn link(&self, from: &Path, to: &Path) -> io::Result<()> {
        fs::hard_link(from, to)
    }

    fn free_bytes(&self, dir: &Path) -> io::Result<u64> {
        fs4::available_space(dir)
    }

    /// 备份和恢复每处理完一个文件调用一次。
    fn after_file(&self, _path: &str) -> Result<()> {
        Ok(())
    }

    /// 改名失败时是否按 Windows 的共享冲突处理。
    fn windows(&self) -> bool {
        cfg!(windows)
    }
}

pub struct RealIo;

impl FileIo for RealIo {}

/// 不存在时为 None；符号链接不跟随。
pub fn lstat_if_present(path: &Path) -> io::Result<Option<Metadata>> {
    match fs::symlink_metadata(path) {
        Ok(meta) => Ok(Some(meta)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

/// 目录里的名字。Windows 用文件系统给出的顺序，其他系统按字节排序。
pub(super) fn dir_names(dir: &Path) -> io::Result<Vec<String>> {
    let mut names = fs::read_dir(dir)?
        .map(|entry| entry.map(|entry| entry.file_name().to_string_lossy().into_owned()))
        .collect::<io::Result<Vec<_>>>()?;
    if !cfg!(windows) {
        names.sort_unstable();
    }
    Ok(names)
}

/// 按键串行：同一个键的任务一个接一个执行，不同的键互不等待。
pub struct KeyedLocks<K>(Mutex<BTreeMap<K, Arc<Mutex<()>>>>);

impl<K: Ord + Clone> KeyedLocks<K> {
    pub const fn new() -> Self {
        Self(Mutex::new(BTreeMap::new()))
    }

    pub fn run<T>(&self, key: K, task: impl FnOnce() -> T) -> T {
        let slot = self.0.lock().entry(key.clone()).or_default().clone();
        let held = slot.lock();
        let result = task();
        // 交给等得最久的那一个，后到的不能插队。task panic 时守卫照常释放。
        MutexGuard::unlock_fair(held);
        let mut slots = self.0.lock();
        // 只剩表里和本次两处引用时没有人在等。
        if Arc::strong_count(&slot) == 2 {
            slots.remove(&key);
        }
        result
    }
}

impl<K: Ord + Clone> Default for KeyedLocks<K> {
    fn default() -> Self {
        Self::new()
    }
}

static FILES: LazyLock<KeyedLocks<PathBuf>> = LazyLock::new(KeyedLocks::new);

/// 同一路径的写入和删除在进程内排队。
pub fn serialize_file<T>(path: &Path, task: impl FnOnce() -> Result<T>) -> Result<T> {
    FILES.run(compare_key(&absolute(path)?), task)
}

/// 独占创建，只有本人可读写。
pub(super) fn create_new(path: &Path) -> io::Result<File> {
    let mut options = File::options();
    options.write(true).create_new(true);
    #[cfg(unix)]
    std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
    options.open(path)
}

fn fill(mut file: File, bytes: &[u8]) -> io::Result<()> {
    file.write_all(bytes)?;
    file.sync_all()
}

/// 独占创建并落盘。
pub(super) fn write_new_file(path: &Path, bytes: &[u8]) -> io::Result<()> {
    fill(create_new(path)?, bytes)
}

// Windows 的共享冲突也可能报成 EPERM/EACCES。只对可写普通文件上的疑似占用退避。
// 不用带截断的打开方式探测。只读属性、目录、ACL 拒绝及离线磁盘立即返回。
fn possibly_busy(error: &io::Error, target: &Path, windows: bool) -> bool {
    match io_code(error) {
        Some("EBUSY") => true,
        Some("EPERM" | "EACCES") if windows => {
            let probe = || -> io::Result<bool> {
                let meta = fs::symlink_metadata(target)?;
                if !meta.is_file() || meta.permissions().readonly() {
                    return Ok(false);
                }
                File::options().read(true).write(true).open(target)?;
                Ok(true)
            };
            probe().unwrap_or_else(|error| io_code(&error) == Some("EBUSY"))
        }
        _ => false,
    }
}

fn link_unsupported(error: &io::Error) -> bool {
    use ErrorKind::{CrossesDevices, InvalidInput, TooManyLinks, Unsupported};
    matches!(error.kind(), Unsupported | CrossesDevices | InvalidInput | TooManyLinks)
        || io_code(error) == Some("EPERM")
        // ERROR_NOT_SUPPORTED
        || (cfg!(windows) && error.raw_os_error() == Some(50))
}

struct Temp(PathBuf);

impl Drop for Temp {
    fn drop(&mut self) {
        // 改名成功后它已经不在了。
        let _ = fs::remove_file(&self.0);
    }
}

type Check<'a> = &'a mut dyn FnMut() -> Result<bool>;

fn publish(io: &dyn FileIo, target: &Path, bytes: &[u8], can_replace: Option<Check<'_>>) -> Result<bool> {
    let path = target.parent().unwrap_or(Path::new("")).join(format!(".tmp-{}", js::random_uuid()));
    let file = create_new(&path)?;
    let temp = Temp(path);
    fill(file, bytes)?;
    let Some(can_replace) = can_replace else {
        return match io.link(&temp.0, target) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == ErrorKind::AlreadyExists => Ok(false),
            Err(error) if link_unsupported(&error) => create_directly(target, bytes),
            Err(error) => Err(error.into()),
        };
    };
    rename_when_free(io, &temp.0, target, can_replace)
}

/// 目标被占用时退避重试，每次改名前调一次 `can_replace`，返回 false 就放弃。返回是否改成。
pub(super) fn rename_when_free(io: &dyn FileIo, from: &Path, target: &Path, can_replace: Check<'_>) -> Result<bool> {
    // 总等待 880 毫秒。持续读取时每次替换约有一半机会遇到占用，间隔过长会偶尔用尽次数。
    let mut backoff = [10, 20].into_iter().chain(std::iter::repeat_n(50, 17));
    while can_replace()? {
        let Err(error) = io.rename(from, target) else { return Ok(true) };
        match backoff.next() {
            Some(wait) if possibly_busy(&error, target, io.windows()) => {
                std::thread::sleep(Duration::from_millis(wait));
            }
            _ => return Err(error.into()),
        }
    }
    Ok(false)
}

/// 不支持硬链接时独占创建，失败时只清理由本次调用创建的文件。
fn create_directly(target: &Path, bytes: &[u8]) -> Result<bool> {
    let file = match create_new(target) {
        Ok(file) => file,
        Err(error) if error.kind() == ErrorKind::AlreadyExists => return Ok(false),
        Err(error) => return Err(error.into()),
    };
    fill(file, bytes).inspect_err(|_| {
        let _ = fs::remove_file(target);
    })?;
    Ok(true)
}

/// 默认只发布到空位；给了 `can_replace` 才替换已有文件，每次改名前复核所有权。返回是否写成。
pub fn write_atomic(io: &dyn FileIo, target: &Path, bytes: &[u8], can_replace: Option<Check<'_>>) -> Result<bool> {
    serialize_file(target, || publish(io, target, bytes, can_replace))
}

/// 应用自己的文件，直接替换。
pub fn replace_file(target: &Path, bytes: &[u8]) -> Result<()> {
    write_atomic(&RealIo, target, bytes, Some(&mut || Ok(true))).map(drop)
}
