//! 替换文件时的重试、所有权复核和失败后的清理。只用 Linux 的错误号。
#![cfg(unix)]
#![allow(clippy::unwrap_used)]

use std::fs;
use std::io;
use std::path::Path;
use std::sync::atomic::{AtomicUsize, Ordering};
use workbench_core::runtime::workspace_files::{FileIo, write_atomic};

const EPERM: i32 = 1;
const EIO: i32 = 5;
const EACCES: i32 = 13;
const EBUSY: i32 = 16;
const ENODEV: i32 = 19;
const ENOSPC: i32 = 28;
const EROFS: i32 = 30;

/// 前几次改名按给定错误号失败。
struct Faulty {
    errors: Vec<i32>,
    attempts: AtomicUsize,
    windows: bool,
}

impl Faulty {
    fn new(errors: Vec<i32>, windows: bool) -> Self {
        Self { errors, attempts: AtomicUsize::new(0), windows }
    }

    fn attempts(&self) -> usize {
        self.attempts.load(Ordering::Relaxed)
    }
}

impl FileIo for Faulty {
    fn rename(&self, from: &Path, to: &Path) -> io::Result<()> {
        match self.errors.get(self.attempts.fetch_add(1, Ordering::Relaxed)) {
            Some(&code) => Err(io::Error::from_raw_os_error(code)),
            None => fs::rename(from, to),
        }
    }

    fn windows(&self) -> bool {
        self.windows
    }
}

fn names(dir: &Path) -> Vec<String> {
    fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect()
}

fn setup() -> (tempfile::TempDir, std::path::PathBuf) {
    let dir = tempfile::tempdir().unwrap();
    let file = dir.path().join("file");
    fs::write(&file, "old").unwrap();
    (dir, file)
}

#[test]
fn retries_brief_sharing_errors_and_rechecks_ownership() {
    let (dir, file) = setup();
    let io = Faulty::new(vec![EPERM, EACCES, EBUSY], true);
    let mut checks = 0;
    let written = write_atomic(
        &io,
        &file,
        b"new",
        Some(&mut || {
            checks += 1;
            Ok(true)
        }),
    );
    assert!(written.unwrap());
    assert_eq!(checks, 4);
    assert_eq!(fs::read(&file).unwrap(), b"new");

    // 占用期间别人改过文件，复核不通过就放弃。
    let io = Faulty::new(vec![EBUSY; 30], false);
    let mut first = true;
    let written = write_atomic(&io, &file, b"mine", Some(&mut || Ok(std::mem::take(&mut first))));
    assert!(!written.unwrap());
    assert_eq!(names(dir.path()), ["file"]);
}

#[test]
fn survives_many_brief_busy_errors() {
    let (_dir, file) = setup();
    let io = Faulty::new(vec![EBUSY; 15], false);
    assert!(write_atomic(&io, &file, b"new", Some(&mut || Ok(true))).unwrap());
    assert_eq!(fs::read(&file).unwrap(), b"new");
}

#[test]
fn gives_up_and_keeps_the_original() {
    let (dir, file) = setup();
    for (code, name, attempts) in [
        (EACCES, "EACCES", 1),
        (EPERM, "EPERM", 1),
        (ENOSPC, "ENOSPC", 1),
        (ENODEV, "ENODEV", 1),
        (EIO, "EIO", 1),
        (EROFS, "EROFS", 1),
        (EBUSY, "EBUSY", 20),
    ] {
        let io = Faulty::new(vec![code; 100], false);
        let error = write_atomic(&io, &file, b"new", Some(&mut || Ok(true))).unwrap_err();
        assert_eq!(error.code(), Some(name));
        assert_eq!(io.attempts(), attempts, "{name}");
        assert_eq!(fs::read(&file).unwrap(), b"old");
        assert_eq!(names(dir.path()), ["file"]);
    }
    // 只读文件上的 EPERM 不当作占用。
    let mut permissions = fs::metadata(&file).unwrap().permissions();
    permissions.set_readonly(true);
    fs::set_permissions(&file, permissions).unwrap();
    let io = Faulty::new(vec![EPERM; 100], true);
    assert!(write_atomic(&io, &file, b"new", Some(&mut || Ok(true))).is_err());
    assert_eq!(io.attempts(), 1);
}

/// 不支持硬链接的磁盘。
struct NoLinks;

impl FileIo for NoLinks {
    fn link(&self, _: &Path, _: &Path) -> io::Result<()> {
        Err(io::Error::from_raw_os_error(EPERM))
    }
}

#[test]
fn publishes_only_to_an_empty_name() {
    for io in [&workbench_core::runtime::workspace_files::RealIo as &dyn FileIo, &NoLinks] {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("new");
        assert!(write_atomic(io, &file, b"one", None).unwrap());
        assert!(!write_atomic(io, &file, b"two", None).unwrap());
        assert_eq!(fs::read(&file).unwrap(), b"one");
        assert_eq!(names(dir.path()), ["new"]);
    }
}
