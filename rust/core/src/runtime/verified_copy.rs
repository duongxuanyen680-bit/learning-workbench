//! 核对过内容的复制，以及备份和恢复用的暂存目录。

use super::workspace_files::{FileIo, create_new, dir_names, write_new_file};
use crate::error::{AppError, Result, io_code};
use crate::js;
use sha2::{Digest, Sha256};
use std::fs::{self, File};
use std::io::{self, ErrorKind, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::Duration;

const CHUNK_BYTES: usize = 1024 * 1024;
const SPACE_MARGIN_BYTES: u64 = 32 * 1024 * 1024;
const STAGING_MARKER: &str = "staging.json";
const STAGING_FORMAT: &str = "learning-workbench-staging";

pub trait CancelSignal: Sync {
    fn cancelled(&self) -> bool;
}

impl CancelSignal for AtomicBool {
    fn cancelled(&self) -> bool {
        self.load(Ordering::SeqCst)
    }
}

/// 置位后备份和恢复在下一个检查点停下。
pub type Cancel<'a> = Option<&'a dyn CancelSignal>;

/// 两个信号任一置位即取消。
impl CancelSignal for (Cancel<'_>, &AtomicBool) {
    fn cancelled(&self) -> bool {
        self.0.is_some_and(CancelSignal::cancelled) || self.1.cancelled()
    }
}

pub fn check_cancel(cancel: Cancel<'_>) -> Result<()> {
    if cancel.is_some_and(CancelSignal::cancelled) {
        return Err(AppError::refused("CANCELLED", "工作区已关闭，备份已取消"));
    }
    Ok(())
}

#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct FileDigest {
    pub size: u64,
    pub sha256: String,
}

/// 源文件读取失败与目标盘写入失败分开处理。
#[derive(Debug)]
pub enum CopyError {
    Source(&'static str),
    Other(AppError),
}

impl From<AppError> for CopyError {
    fn from(error: AppError) -> Self {
        Self::Other(error)
    }
}

impl From<io::Error> for CopyError {
    fn from(error: io::Error) -> Self {
        Self::Other(error.into())
    }
}

impl From<CopyError> for AppError {
    fn from(error: CopyError) -> Self {
        match error {
            CopyError::Source(message) => Self::internal(message),
            CopyError::Other(error) => error,
        }
    }
}

/// 逐块读完，返回字节数和摘要。每读一块前检查取消。
fn digest_chunks<E: From<AppError>>(
    cancel: Cancel<'_>,
    mut read: impl FnMut(&mut [u8]) -> std::result::Result<usize, E>,
    mut write: impl FnMut(&[u8]) -> io::Result<()>,
) -> std::result::Result<FileDigest, E> {
    let mut hash = Sha256::new();
    let mut buffer = vec![0; CHUNK_BYTES];
    let mut size = 0;
    loop {
        check_cancel(cancel)?;
        let count = read(&mut buffer)?;
        let chunk = buffer.get(..count).unwrap_or_default();
        if chunk.is_empty() {
            return Ok(FileDigest { size, sha256: format!("{:x}", hash.finalize()) });
        }
        hash.update(chunk);
        write(chunk).map_err(AppError::from)?;
        size += count as u64;
    }
}

pub fn hash_file(path: &Path, cancel: Cancel<'_>) -> Result<FileDigest> {
    let mut file = File::open(path)?;
    digest_chunks(cancel, |buffer| Ok(file.read(buffer)?), |_| Ok(()))
}

/// 逐块复制，落盘后重新读取目标并比对摘要。目标必须不存在。
pub fn copy_verified(source: &Path, target: &Path, cancel: Cancel<'_>) -> std::result::Result<FileDigest, CopyError> {
    let mut input = File::open(source).map_err(|_| CopyError::Source("无法读取源文件"))?;
    fs::create_dir_all(target.parent().unwrap_or(Path::new("")))?;
    let mut output = create_new(target)?;
    let expected = digest_chunks(
        cancel,
        |buffer| input.read(buffer).map_err(|_| CopyError::Source("读取源文件时出错")),
        |chunk| output.write_all(chunk),
    )?;
    output.sync_all()?;
    drop(output);
    if hash_file(target, cancel)? != expected {
        return Err(AppError::refused("EIO", "写入后的文件与源文件不一致").into());
    }
    Ok(expected)
}

pub fn assert_free_space(io: &dyn FileIo, dir: &Path, needed: u64) -> Result<()> {
    let required = needed.saturating_add(SPACE_MARGIN_BYTES);
    if io.free_bytes(dir)? < required {
        let megabytes = required.div_ceil(1024 * 1024);
        return Err(AppError::refused("ENOSPC", format!("目标磁盘空间不足，至少需要 {megabytes} MB")));
    }
    Ok(())
}

/// 先登记暂存目录的归属再写入内容，异常退出后才能确认哪些目录可以清理。
pub fn create_staging(parent: &Path, prefix: &str, owner: &str) -> Result<PathBuf> {
    let dir = parent.join(format!("{prefix}{}", js::random_uuid()));
    fs::create_dir(&dir)?;
    let marker = js::Object::from_iter([("format", STAGING_FORMAT), ("owner", owner)]);
    write_new_file(&dir.join(STAGING_MARKER), format!("{}\n", js::to_json(&marker)).as_bytes()).inspect_err(|_| {
        let _ = remove_tree(&dir);
    })?;
    Ok(dir)
}

pub fn clear_staging_marker(dir: &Path) -> Result<()> {
    match fs::remove_file(dir.join(STAGING_MARKER)) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error.into()),
        _ => Ok(()),
    }
}

/// 只清理带有本程序登记且归属一致的遗留暂存目录。归属不明的目录原样保留。
pub fn remove_stale_staging(parent: &Path, prefix: &str, owner: &str) -> Result<()> {
    let owned = |dir: &Path| {
        let directory = fs::symlink_metadata(dir).is_ok_and(|meta| meta.is_dir());
        let marker = directory.then(|| fs::read(dir.join(STAGING_MARKER)).ok()).flatten();
        marker.and_then(|bytes| js::parse_json(&String::from_utf8_lossy(&bytes))).is_some_and(|marker| {
            marker.get("format").and_then(js::Value::as_str) == Some(STAGING_FORMAT)
                && marker.get("owner").and_then(js::Value::as_str) == Some(owner)
        })
    };
    for name in dir_names(parent)?.iter().filter(|name| name.starts_with(prefix)) {
        let dir = parent.join(name);
        if owned(&dir) {
            // 删不掉的留到下次。
            let _ = remove_tree(&dir);
        }
    }
    Ok(())
}

/// 删除整个目录或单个文件，不存在时算成功。短暂占用时重试。
pub fn remove_tree(path: &Path) -> io::Result<()> {
    let remove = || match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(error) => Err(error),
    };
    let mut attempt = 0;
    loop {
        match remove() {
            Err(error) if error.kind() == ErrorKind::NotFound => return Ok(()),
            Err(error) if attempt < 5 && matches!(io_code(&error), Some("EBUSY" | "ENOTEMPTY" | "EPERM")) => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(100 * attempt));
            }
            result => return result,
        }
    }
}

/// Windows 上杀毒或索引程序可能短暂占用刚写完的目录。
pub fn rename_settled(from: &Path, to: &Path) -> Result<()> {
    let mut attempt = 0;
    loop {
        match fs::rename(from, to) {
            Ok(()) => return Ok(()),
            Err(error) if attempt < 8 && matches!(io_code(&error), Some("EPERM" | "EACCES" | "EBUSY")) => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(50 * attempt));
            }
            Err(error) => return Err(error.into()),
        }
    }
}
