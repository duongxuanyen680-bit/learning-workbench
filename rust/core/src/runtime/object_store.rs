//! 附件文件。键是相对路径，越出附件目录的一律拒绝。

use super::paths::{absolute, is_inside};
use super::workspace_files::{RealIo, rename_when_free, serialize_file};
use crate::error::{AppError, Result};
use crate::js;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::{self, ErrorKind, Write};
use std::path::{Path, PathBuf};
use std::sync::{Mutex, MutexGuard, PoisonError};

pub struct ObjectStore {
    root: PathBuf,
    holds: Mutex<Holds>,
}

#[derive(Default)]
struct Holds {
    count: usize,
    /// 推迟删除的键，对读取方已经不可见。
    deferred: HashSet<String>,
}

/// 存在期间附件不会从磁盘上删除，最后一个放开时补删。
pub struct Hold<'a>(&'a ObjectStore);

impl Drop for Hold<'_> {
    fn drop(&mut self) {
        let due: Vec<String> = {
            let mut holds = self.0.holds();
            holds.count -= 1;
            if holds.count > 0 {
                return;
            }
            holds.deferred.iter().cloned().collect()
        };
        for key in due {
            // 删不掉只是留下一个无人引用的文件。
            let _ = self.0.remove_deferred(&key);
        }
    }
}

fn bad_key(key: &str) -> AppError {
    AppError::internal(format!("Invalid object key: {}", js::to_json(key)))
}

fn missing(error: &io::Error) -> bool {
    matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory)
}

/// 键对应的绝对路径。百分号编码只多解一层，解开后出现 `..`、分隔符或空字节也拒绝。
pub fn resolve_inside(root: &Path, key: &str) -> Result<PathBuf> {
    let decoded = js::decode_uri_component(key).ok_or_else(|| bad_key(key))?;
    let allowed = |text: &str| {
        let drive = text.as_bytes().get(1) == Some(&b':') && text.as_bytes().first().is_some_and(u8::is_ascii_alphabetic);
        !text.contains(['\0', '\\']) && !drive && !text.split('/').any(|part| matches!(part, "" | "." | ".."))
    };
    if !allowed(key) || !allowed(&decoded) {
        return Err(bad_key(key));
    }
    let target = root.join(key);
    if is_inside(root, &target) { Ok(target) } else { Err(bad_key(key)) }
}

/// 写了一半的附件。`commit` 之前别处看不到它，丢弃时删除。
pub struct Staged<'a> {
    store: &'a ObjectStore,
    key: String,
    target: PathBuf,
    temp: tempfile_guard::TempPath,
    file: File,
}

mod tempfile_guard {
    use std::path::PathBuf;

    /// 离开作用域时删除的临时文件。
    pub struct TempPath(pub PathBuf);

    impl Drop for TempPath {
        fn drop(&mut self) {
            // 改名成功后它已经不在了。
            let _ = std::fs::remove_file(&self.0);
        }
    }
}

impl Write for Staged<'_> {
    fn write(&mut self, bytes: &[u8]) -> io::Result<usize> {
        self.file.write(bytes)
    }

    fn flush(&mut self) -> io::Result<()> {
        self.file.flush()
    }
}

impl Staged<'_> {
    pub fn commit(self) -> Result<()> {
        let Self { store, key, target, temp, file } = self;
        file.sync_all()?;
        drop(file);
        serialize_file(&target, || {
            // 改名和撤销待删在同一把锁内，补删不会删掉刚写入的内容。
            let mut holds = None;
            let renamed = rename_when_free(&RealIo, &temp.0, &target, &mut || {
                // 退避等待时不占着锁，别的附件照常读写。
                holds = None;
                store.assert_no_symlink_escape(&target, &key)?;
                holds = Some(store.holds());
                Ok(true)
            });
            if let (Ok(true), Some(holds)) = (&renamed, &mut holds) {
                holds.deferred.remove(&key);
            }
            renamed.map(drop)
        })
    }
}

impl ObjectStore {
    pub fn new(root: &Path) -> Result<Self> {
        Ok(Self { root: absolute(root)?, holds: Mutex::default() })
    }

    fn holds(&self) -> MutexGuard<'_, Holds> {
        self.holds.lock().unwrap_or_else(PoisonError::into_inner)
    }

    pub fn hold(&self) -> Hold<'_> {
        self.holds().count += 1;
        Hold(self)
    }

    pub fn root(&self) -> &Path {
        &self.root
    }

    /// 符号链接可能把已存在的路径带出附件目录，核对最近的已存在上级。
    fn assert_no_symlink_escape(&self, target: &Path, key: &str) -> Result<()> {
        for probe in target.ancestors() {
            match probe.canonicalize() {
                Ok(real) => {
                    let base = self.root.canonicalize().unwrap_or_else(|_| self.root.clone());
                    return if is_inside(&base, &real) { Ok(()) } else { Err(bad_key(key)) };
                }
                Err(error) if !missing(&error) => return Err(error.into()),
                Err(_) if probe == self.root => return Ok(()),
                Err(_) => {}
            }
        }
        Ok(())
    }

    fn locate(&self, key: &str) -> Result<PathBuf> {
        let target = resolve_inside(&self.root, key)?;
        self.assert_no_symlink_escape(&target, key)?;
        Ok(target)
    }

    pub fn stage(&self, key: &str) -> Result<Staged<'_>> {
        let target = self.locate(key)?;
        let parent = target.parent().unwrap_or(&self.root);
        fs::create_dir_all(parent)?;
        let temp = tempfile_guard::TempPath(parent.join(format!(".tmp-{}", js::random_uuid())));
        let file = File::options().write(true).create_new(true).open(&temp.0)?;
        Ok(Staged { store: self, key: key.to_owned(), target, temp, file })
    }

    /// 打开附件，返回文件和字节数。不存在或不是普通文件时为 None。
    pub fn open(&self, key: &str) -> Result<Option<(File, u64)>> {
        if self.holds().deferred.contains(key) {
            return Ok(None);
        }
        let file = match File::open(self.locate(key)?) {
            Ok(file) => file,
            Err(error) if missing(&error) => return Ok(None),
            Err(error) => return Err(error.into()),
        };
        let meta = file.metadata()?;
        Ok(meta.is_file().then_some((file, meta.len())))
    }

    pub fn delete(&self, key: &str) -> Result<()> {
        let target = resolve_inside(&self.root, key)?;
        {
            let mut holds = self.holds();
            if holds.count > 0 {
                holds.deferred.insert(key.to_owned());
                return Ok(());
            }
        }
        serialize_file(&target, || self.remove(&target, key))
    }

    /// 排到队时可能已有新内容写入，或又开始了备份，那样就不删。
    fn remove_deferred(&self, key: &str) -> Result<()> {
        let target = resolve_inside(&self.root, key)?;
        serialize_file(&target, || {
            let mut holds = self.holds();
            if holds.count == 0 && holds.deferred.remove(key) {
                self.remove(&target, key)?;
            }
            Ok(())
        })
    }

    fn remove(&self, target: &Path, key: &str) -> Result<()> {
        self.assert_no_symlink_escape(target, key)?;
        match fs::remove_file(target) {
            Err(error) if !missing(&error) => Err(error.into()),
            _ => Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Read;

    #[test]
    fn stores_reads_and_deletes() {
        let dir = tempfile::tempdir().unwrap();
        let store = ObjectStore::new(dir.path()).unwrap();
        let mut staged = store.stage("usr/a").unwrap();
        staged.write_all(b"hello").unwrap();
        assert!(store.open("usr/a").unwrap().is_none());
        staged.commit().unwrap();
        let (mut file, len) = store.open("usr/a").unwrap().unwrap();
        let mut text = String::new();
        file.read_to_string(&mut text).unwrap();
        assert_eq!((text.as_str(), len), ("hello", 5));
        drop(store.stage("usr/b").unwrap());
        assert_eq!(fs::read_dir(dir.path().join("usr")).unwrap().count(), 1);
        store.delete("usr/a").unwrap();
        store.delete("usr/a").unwrap();
        assert!(store.open("usr/a").unwrap().is_none());
    }

    #[test]
    fn rejects_keys_outside_the_directory() {
        let dir = tempfile::tempdir().unwrap();
        let store = ObjectStore::new(dir.path()).unwrap();
        for key in ["", "../x", "a/../../x", "/etc/passwd", "a\\b", "C:x", "%2e%2e/x", "a%2f..%2fb", "a\0b", "a//b", "%"] {
            assert!(store.open(key).is_err(), "{key:?}");
        }
    }

    #[test]
    fn delete_queues_behind_writes_to_the_same_path_only() {
        let dir = tempfile::tempdir().unwrap();
        let store = ObjectStore::new(dir.path()).unwrap();
        for key in ["usr/a", "usr/b"] {
            store.stage(key).unwrap().commit().unwrap();
        }
        let (started, has_started) = std::sync::mpsc::channel();
        let (release, released) = std::sync::mpsc::channel();
        std::thread::scope(|scope| {
            let path = store.root().join("usr/a");
            scope.spawn(move || {
                serialize_file(&path, || {
                    started.send(()).unwrap();
                    released.recv().unwrap();
                    Ok(())
                })
            });
            has_started.recv().unwrap();
            let delete = scope.spawn(|| store.delete("usr/a"));
            store.delete("usr/b").unwrap();
            std::thread::sleep(std::time::Duration::from_millis(100));
            assert!(!delete.is_finished() && dir.path().join("usr/a").exists());
            release.send(()).unwrap();
        });
        assert!(!dir.path().join("usr/a").exists() && !dir.path().join("usr/b").exists());
    }
}
