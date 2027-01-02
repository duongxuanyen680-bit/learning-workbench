//! 运行时：打开和拒绝、关闭次序、写入排队与停写、备份、恢复和镜像。
#![allow(clippy::unwrap_used)]

mod common;

use common::{copy_migrations, migrations};
use std::fs;
use std::io::{self, Cursor, Read};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::mpsc::{Receiver, Sender, channel};
use std::thread;
use std::time::Duration;
use tempfile::TempDir;
use workbench_core::api;
use workbench_core::dal::User;
use workbench_core::domain::ids::DEFAULT_USER_ID;
use workbench_core::error::{AppError, Result};
use workbench_core::http::{Body, Request};
use workbench_core::js::{self, Value};
use workbench_core::runtime::backup::{BackupOptions, BackupResult, BackupSummary, Snapshot, list_backups, verify_backup};
use workbench_core::runtime::data_files::{ATTACHMENTS_DIR, DATABASE_FILE, WORKSPACE_META_FILE};
use workbench_core::runtime::externals::BackupKind;
use workbench_core::runtime::mirror::{ConflictReason, MirrorStatus};
use workbench_core::runtime::open::{Options, Runtime, UpgradeBackup, restore_workspace};
use workbench_core::runtime::restore::RestoreOptions;
use workbench_core::runtime::workspace_files::{FileIo, RealIo};
use workbench_core::runtime::workspace_lock::{Acquire, WORKSPACE_LOCK_FILE, WorkspaceLock, acquire_workspace_lock};
use workbench_core::runtime::workspace_meta::DirectoryOwnership;

const DAY_MS: i64 = 24 * 60 * 60 * 1000;

fn temp() -> TempDir {
    tempfile::tempdir().unwrap()
}

fn open_with(dir: &Path, adjust: impl FnOnce(&mut Options)) -> Result<Runtime> {
    let migrations = migrations();
    let mut options = Options::new(dir, dir, &migrations);
    adjust(&mut options);
    Runtime::open(options)
}

fn open(dir: &Path) -> Runtime {
    open_with(dir, |_| {}).unwrap()
}

/// 测试处理函数：仍走正式接口，只是运行时不再写镜像和定时清理。
fn open_testing(dir: &Path) -> Runtime {
    open_with(dir, |options| {
        options.test_handler = Some(Box::new(|request, db, objects, assets| {
            api::handle(request, &User { db, objects, id: DEFAULT_USER_ID, now: js::now_ms() }, assets)
        }));
    })
    .unwrap()
}

fn send(runtime: &Runtime, method: &str, target: &str, body: Box<dyn Read + '_>) -> (u16, Vec<u8>) {
    let headers = vec![("content-type".to_owned(), "application/json".to_owned())];
    let mut request = Request::new(method, target, headers, body).unwrap();
    let response = runtime.handle(&mut request);
    let bytes = match response.body {
        Body::Empty => Vec::new(),
        Body::Bytes(bytes) => bytes,
        Body::File { mut file, .. } => {
            let mut bytes = Vec::new();
            file.read_to_end(&mut bytes).unwrap();
            bytes
        }
    };
    (response.status, bytes)
}

fn request(runtime: &Runtime, method: &str, target: &str, body: &str) -> (u16, String) {
    let (status, bytes) = send(runtime, method, target, Box::new(Cursor::new(body.as_bytes())));
    (status, String::from_utf8_lossy(&bytes).into_owned())
}

fn json(runtime: &Runtime, method: &str, target: &str, body: &str) -> Value {
    let (status, text) = request(runtime, method, target, body);
    assert!(status < 300, "{method} {target} {status} {text}");
    js::parse_json(&text).unwrap()
}

fn field(value: &Value, key: &str) -> String {
    value.get(key).and_then(Value::as_str).unwrap().to_owned()
}

fn page(runtime: &Runtime, title: &str) -> String {
    field(&json(runtime, "POST", "/api/pages", &format!(r#"{{"title":"{title}"}}"#)), "id")
}

/// 登记附件，返回编号和上传地址。
fn reserve(runtime: &Runtime, name: &str, bytes: usize) -> (String, String) {
    let body = format!(r#"{{"name":"{name}","byteCount":{bytes},"contentType":"text/plain"}}"#);
    let reserved = json(runtime, "POST", "/api/files", &body);
    (field(&reserved, "id"), field(&reserved, "uploadPath"))
}

fn upload(runtime: &Runtime, name: &str, text: &str) -> String {
    let (id, path) = reserve(runtime, name, text.len());
    assert_eq!(request(runtime, "PUT", &path, text).0, 200);
    id
}

fn content(runtime: &Runtime, id: &str) -> (u16, String) {
    request(runtime, "GET", &format!("/api/files/{id}/content"), "")
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
    names.sort_unstable();
    names
}

fn sql(dir: &Path, text: &str) {
    rusqlite::Connection::open(dir.join(DATABASE_FILE)).unwrap().execute_batch(text).unwrap();
}

/// 业务表逐行的文字表示。
fn dump(dir: &Path) -> Vec<String> {
    let conn = rusqlite::Connection::open(dir.join(DATABASE_FILE)).unwrap();
    ["pages", "blocks", "databases", "search_docs"]
        .iter()
        .flat_map(|table| {
            let mut statement = conn.prepare(&format!("SELECT * FROM {table} ORDER BY rowid")).unwrap();
            let columns = statement.column_count();
            let rows = statement.query_map([], |row| {
                let cells: rusqlite::Result<Vec<rusqlite::types::Value>> = (0..columns).map(|column| row.get(column)).collect();
                Ok(format!("{table} {:?}", cells?))
            });
            rows.unwrap().map(|row| row.unwrap()).collect::<Vec<_>>()
        })
        .collect()
}

fn lock(dir: &Path) -> Option<WorkspaceLock> {
    match acquire_workspace_lock(dir, None).unwrap() {
        Acquire::Acquired(lock) => Some(lock),
        Acquire::Locked { .. } => None,
    }
}

fn failure(result: Result<Runtime>) -> (String, Option<&'static str>) {
    let error = result.err().unwrap();
    (error.to_string(), error.code())
}

#[test]
fn owns_the_lock_while_open_and_releases_it_on_close() {
    let dir = temp();
    let runtime = open(dir.path());
    assert!(lock(dir.path()).is_none());
    assert_eq!(failure(open_with(dir.path(), |_| {})), ("工作区已被其他实例占用".into(), Some("WORKSPACE_LOCKED")));
    assert_eq!(runtime.directory_ownership(), DirectoryOwnership::Empty);
    let id = runtime.workspace_id().to_owned();

    runtime.close().unwrap();
    runtime.close().unwrap();
    assert_eq!(request(&runtime, "GET", "/api/pages", ""), (503, "Workspace closing".into()));
    assert_eq!(runtime.revision().unwrap_err().to_string(), "工作区已关闭");
    assert_eq!(runtime.rebuild_mirror().unwrap_err().to_string(), "工作区已关闭");
    assert_eq!(runtime.switch_mirror_dir("other").unwrap_err().to_string(), "工作区已关闭");
    runtime.run_scheduled(js::now_ms()).unwrap();
    assert!(!dir.path().join(WORKSPACE_LOCK_FILE).exists());

    let again = open(dir.path());
    assert_eq!((again.workspace_id(), again.directory_ownership()), (id.as_str(), DirectoryOwnership::Workbench));
}

#[test]
fn checks_a_passed_lock_and_leaves_it_held() {
    let (dir, other) = (temp(), temp());
    let migrations = migrations();
    let held = lock(dir.path()).unwrap();
    let with_held = |data: &Path| {
        let mut options = Options::new(data, data, &migrations);
        options.lock = Some(&held);
        Runtime::open(options)
    };
    assert_eq!(failure(with_held(other.path())).0, "传入的工作区锁与目标数据目录不匹配");
    with_held(dir.path()).unwrap().close().unwrap();
    assert!(dir.path().join(WORKSPACE_LOCK_FILE).exists());
    held.release().unwrap();
}

#[test]
fn refuses_newer_and_damaged_workspaces_without_keeping_the_lock() {
    let newer = temp();
    let meta = r#"{"version":9,"appName":"learning-workbench","workspaceId":"w","createdAt":"2027-01-01T00:00:00.000Z"}"#;
    fs::write(newer.path().join(WORKSPACE_META_FILE), meta).unwrap();
    let refused = failure(open_with(newer.path(), |_| {}));
    assert_eq!(refused, ("工作区格式版本高于当前程序支持的版本：9".into(), Some("VERSION_TOO_NEW")));
    assert_eq!(names(newer.path()), [WORKSPACE_META_FILE]);

    let damaged = temp();
    fs::write(damaged.path().join(DATABASE_FILE), "这不是数据库").unwrap();
    assert_eq!(failure(open_with(damaged.path(), |_| {})).1, Some("CORRUPT_DB"));
    assert_eq!(names(damaged.path()), [DATABASE_FILE]);

    // 元数据损坏时照常打开，原文件保留，但不能换镜像目录。
    let corrupt = temp();
    fs::write(corrupt.path().join(WORKSPACE_META_FILE), "{").unwrap();
    let runtime = open(corrupt.path());
    assert_eq!(runtime.switch_mirror_dir("other").unwrap_err().to_string(), "工作区元数据损坏，无法切换镜像目录");
    assert_eq!(fs::read_to_string(corrupt.path().join(WORKSPACE_META_FILE)).unwrap(), "{");
}

#[test]
fn a_test_runtime_writes_no_mirror_and_skips_scheduled_work() {
    let dir = temp();
    let runtime = open_testing(dir.path());
    let id = page(&runtime, "旧笔记");
    assert_eq!(request(&runtime, "DELETE", &format!("/api/pages/{id}"), "").0, 200);
    let before = runtime.revision().unwrap();
    runtime.run_scheduled(js::now_ms() + 90 * DAY_MS).unwrap();
    assert_eq!(runtime.revision().unwrap(), before);
    assert!(runtime.mirror_status().is_none() && runtime.rebuild_mirror().unwrap().is_none());
    assert_eq!(runtime.switch_mirror_dir("other").unwrap_err().to_string(), "测试运行时没有镜像目录");
    runtime.close().unwrap();
    assert!(!dir.path().join("mirror").exists());

    let runtime = open(dir.path());
    assert!(runtime.rebuild_mirror().unwrap().unwrap().last_error.is_none());
    assert!(dir.path().join("mirror/index.json").exists());
}

#[test]
fn scheduled_cleanup_counts_as_writes_only_when_something_expired() {
    let dir = temp();
    let runtime = open(dir.path());
    let id = page(&runtime, "要删的页");
    assert_eq!(request(&runtime, "DELETE", &format!("/api/pages/{id}"), "").0, 200);
    let before = runtime.revision().unwrap();
    let trashed = || request(&runtime, "GET", "/api/trash", "").1.contains(&id);
    runtime.run_scheduled(js::now_ms()).unwrap();
    assert_eq!(runtime.revision().unwrap(), before);
    assert!(trashed());
    runtime.run_scheduled(js::now_ms() + 31 * DAY_MS).unwrap();
    assert!(runtime.revision().unwrap() > before);
    assert!(!trashed(), "超过 30 天的页面应从回收站清掉");
}

#[test]
fn mirrors_after_writes_flushes_on_close_and_switches_directories() {
    let dir = temp();
    let pages = dir.path().join("mirror/pages");
    fs::create_dir_all(&pages).unwrap();
    fs::write(pages.join("hand.md"), "手工笔记").unwrap();
    let seen = Arc::new(AtomicUsize::new(0));
    let count = Arc::clone(&seen);
    let runtime = open_with(dir.path(), |options| {
        options.on_mirror_status = Some(Arc::new(move |_: &MirrorStatus| {
            count.fetch_add(1, Ordering::SeqCst);
        }));
    })
    .unwrap();
    assert_eq!(runtime.directory_ownership(), DirectoryOwnership::StrangerNonEmpty);
    let id = page(&runtime, "关闭前");
    let exported = pages.join(format!("{id}.md"));
    let status = runtime.rebuild_mirror().unwrap().unwrap();
    assert!(exported.exists() && seen.load(Ordering::SeqCst) > 0);
    assert!(status.conflicts.iter().any(|item| item.reason == ConflictReason::UnmanagedExisting));

    // 关闭时把还在防抖里的改动导出去。
    assert_eq!(request(&runtime, "PATCH", &format!("/api/pages/{id}"), r#"{"title":"最后一次改名"}"#).0, 200);
    runtime.close().unwrap();
    assert!(fs::read_to_string(&exported).unwrap().contains("最后一次改名"));

    let runtime = open(dir.path());
    assert_eq!(runtime.rebuild_mirror().unwrap().unwrap().written_count, 0);
    assert_eq!(runtime.switch_mirror_dir("../x").unwrap_err().to_string(), "镜像目录名无效");
    let switched = runtime.switch_mirror_dir("mirror-workbench").unwrap();
    assert_eq!((switched.mirror_dir_name.as_str(), runtime.mirror_dir_name().as_str()), ("mirror-workbench", "mirror-workbench"));
    let later = page(&runtime, "换目录之后");
    runtime.close().unwrap();
    assert!(dir.path().join(format!("mirror-workbench/pages/{later}.md")).exists());
    assert!(!pages.join(format!("{later}.md")).exists());
    assert_eq!(fs::read_to_string(pages.join("hand.md")).unwrap(), "手工笔记");
    assert_eq!(open(dir.path()).mirror_dir_name(), "mirror-workbench");
}

/// 第一次读取时报告已开始，放行后才给出内容。
struct Held {
    started: Sender<()>,
    release: Receiver<()>,
    bytes: Option<Cursor<&'static [u8]>>,
}

impl Read for Held {
    fn read(&mut self, buffer: &mut [u8]) -> io::Result<usize> {
        if self.bytes.is_none() {
            self.started.send(()).unwrap();
            self.release.recv().unwrap();
            self.bytes = Some(Cursor::new(b"safe"));
        }
        self.bytes.as_mut().map_or(Ok(0), |bytes| bytes.read(buffer))
    }
}

#[test]
fn queues_uploads_of_one_file_and_close_waits_for_them() {
    let dir = temp();
    let runtime = open(dir.path());
    let (id, path) = reserve(&runtime, "target.txt", 4);
    let (started, has_started) = channel();
    let (release, released) = channel();
    thread::scope(|scope| {
        let body = Held { started, release: released, bytes: None };
        let first = scope.spawn(|| send(&runtime, "PUT", &path, Box::new(body)).0);
        has_started.recv().unwrap();
        let second = scope.spawn(|| request(&runtime, "PUT", &path, "x").0);
        thread::sleep(Duration::from_millis(100));
        let closing = scope.spawn(|| runtime.close());
        thread::sleep(Duration::from_millis(100));
        assert!(!closing.is_finished() && !second.is_finished());
        assert_eq!(request(&runtime, "GET", "/api/files", "").0, 503);
        release.send(()).unwrap();
        assert_eq!((first.join().unwrap(), second.join().unwrap()), (200, 400));
        closing.join().unwrap().unwrap();
    });
    assert_eq!(content(&open(dir.path()), &id), (200, "safe".into()));
}

/// 在备份处理完指定前缀的文件时停下，直到放行。
struct Gate {
    prefix: &'static str,
    reached: Sender<()>,
    release: std::sync::Mutex<Receiver<()>>,
}

impl Gate {
    fn new(prefix: &'static str) -> (Self, Receiver<()>, Sender<()>) {
        let (reached, has_reached) = channel();
        let (release, released) = channel();
        (Self { prefix, reached, release: std::sync::Mutex::new(released) }, has_reached, release)
    }
}

impl FileIo for Gate {
    fn after_file(&self, path: &str) -> Result<()> {
        if path.starts_with(self.prefix) {
            self.reached.send(()).unwrap();
            // 放行端丢弃后直接通过。
            let _ = self.release.lock().unwrap().recv();
        }
        Ok(())
    }
}

fn backup_options<'a>(root: &'a Path, io: &'a dyn FileIo) -> BackupOptions<'a> {
    BackupOptions { root, kind: BackupKind::Manual, app_version: "1.2.3", cancel: None, skip_unchanged: false, on_progress: None, io }
}

fn summary(result: BackupResult) -> BackupSummary {
    match result {
        BackupResult::Created(summary) | BackupResult::Unchanged(summary) => summary,
    }
}

fn restore(backup: &Path, target: &Path) -> Result<bool> {
    let migrations = migrations();
    let options = RestoreOptions {
        backup_dir: backup,
        target_dir: target,
        migrations_dir: &migrations,
        cancel: None,
        on_progress: None,
        io: &RealIo,
    };
    Ok(restore_workspace(&options, target)?.report.opened)
}

#[test]
fn writes_wait_for_the_snapshot_and_deleted_files_still_reach_the_backup() {
    let (dir, backups, target) = (temp(), temp(), temp());
    fs::write(dir.path().join("html-registry.json"), r#"{"version":2,"entries":[]}"#).unwrap();
    let runtime = open(dir.path());
    let first = page(&runtime, "第一页");
    let files = [upload(&runtime, "一.txt", "第一份"), upload(&runtime, "二.txt", "第二份")];
    let (snapshot_gate, in_snapshot, leave_snapshot) = Gate::new("html-registry.json");
    let (blob_gate, copying, finish_copy) = Gate::new("blobs/");
    struct Both(Gate, Gate);
    impl FileIo for Both {
        fn after_file(&self, path: &str) -> Result<()> {
            self.0.after_file(path)?;
            self.1.after_file(path)
        }
    }
    let io = Both(snapshot_gate, blob_gate);
    let (taken, snapshot_taken) = channel();
    let (backup, during) = thread::scope(|scope| {
        let job = scope.spawn(|| {
            let queue = |take: &mut dyn FnMut() -> Result<Snapshot>| {
                let snapshot = take();
                taken.send(()).unwrap();
                snapshot
            };
            runtime.create_backup(&backup_options(backups.path(), &io), &queue)
        });
        in_snapshot.recv().unwrap();
        let write = scope.spawn(|| page(&runtime, "备份期间新建"));
        thread::sleep(Duration::from_millis(100));
        assert!(!write.is_finished());
        assert_eq!(request(&runtime, "GET", "/api/pages", "").0, 200);
        leave_snapshot.send(()).unwrap();
        snapshot_taken.recv().unwrap();
        copying.recv().unwrap();
        let during = write.join().unwrap();
        for id in &files {
            assert_eq!(request(&runtime, "DELETE", &format!("/api/files/{id}"), "").0, 200);
        }
        runtime.run_scheduled(js::now_ms() + 90 * DAY_MS).unwrap();
        drop(finish_copy);
        (summary(job.join().unwrap().unwrap()), during)
    });
    let details = backup.details.unwrap();
    assert_eq!((details.attachments, details.problems), (2, 0));
    assert!(!dir.path().join(ATTACHMENTS_DIR).join(format!("{DEFAULT_USER_ID}/{}", files[0])).exists());
    verify_backup(&backup.path, None).unwrap();

    assert!(restore(&backup.path, target.path()).unwrap());
    let restored = open(target.path());
    assert_eq!(content(&restored, &files[1]), (200, "第二份".into()));
    assert_eq!(request(&restored, "GET", &format!("/api/pages/{first}"), "").0, 200);
    assert_eq!(request(&restored, "GET", &format!("/api/pages/{during}"), "").0, 404);
    assert_eq!(request(&runtime, "GET", &format!("/api/pages/{during}"), "").0, 200);
}

#[test]
fn closing_cancels_a_running_backup() {
    let (dir, backups) = (temp(), temp());
    let runtime = open(dir.path());
    upload(&runtime, "一.txt", "第一份");
    let (gate, copying, release) = Gate::new("blobs/");
    thread::scope(|scope| {
        let job = scope.spawn(|| runtime.create_backup(&backup_options(backups.path(), &gate), &|take| take()));
        copying.recv().unwrap();
        let closing = scope.spawn(|| runtime.close());
        thread::sleep(Duration::from_millis(100));
        assert!(!closing.is_finished());
        drop(release);
        let error = job.join().unwrap().unwrap_err();
        assert_eq!((error.code(), error.to_string()), (Some("CANCELLED"), "工作区已关闭，备份已取消".into()));
        closing.join().unwrap().unwrap();
    });
    assert_eq!(names(backups.path()), Vec::<String>::new());
    let refused = runtime.create_backup(&backup_options(backups.path(), &RealIo), &|take| take());
    assert_eq!(refused.unwrap_err().to_string(), "工作区已关闭");
    open(dir.path());
}

struct NoSpace;

impl FileIo for NoSpace {
    fn free_bytes(&self, _dir: &Path) -> io::Result<u64> {
        Ok(0)
    }
}

#[test]
fn backs_up_before_upgrading_and_does_not_upgrade_when_that_fails() {
    let (dir, backups, scratch) = (temp(), temp(), temp());
    let with = |migrations: &PathBuf, io: &'static dyn FileIo| {
        let mut options = Options::new(dir.path(), dir.path(), migrations);
        options.upgrade_backup = Some(UpgradeBackup { root: backups.path(), app_version: "2.0.0", io });
        Runtime::open(options)
    };
    let older = copy_migrations(&scratch.path().join("older"));
    let runtime = with(&older, &RealIo).unwrap();
    let id = page(&runtime, "升级前");
    runtime.close().unwrap();
    assert_eq!(names(backups.path()), Vec::<String>::new(), "新建的空库不生成升级备份");
    let before = dump(dir.path());

    let newer = copy_migrations(&scratch.path().join("newer"));
    fs::write(newer.join("9998_ok.sql"), "CREATE TABLE upgrade_probe (id TEXT PRIMARY KEY);\n").unwrap();
    let error: AppError = with(&newer, &NoSpace).err().unwrap();
    assert_eq!((error.code(), error.to_string()), (Some("ENOSPC"), "升级前备份失败，数据库未升级".into()));
    assert_eq!(dump(dir.path()), before);

    let runtime = with(&newer, &RealIo).unwrap();
    assert_eq!(request(&runtime, "GET", &format!("/api/pages/{id}"), "").0, 200);
    runtime.close().unwrap();
    let kinds: Vec<_> = list_backups(backups.path()).unwrap().into_iter().map(|item| item.details.unwrap().kind).collect();
    assert_eq!(kinds, [BackupKind::Upgrade]);
    assert_eq!(with(&older, &RealIo).err().unwrap().code(), Some("VERSION_TOO_NEW"));
}

#[test]
fn a_migration_that_fails_halfway_leaves_a_backup_and_a_usable_library() {
    let (dir, backups, scratch) = (temp(), temp(), temp());
    let with = |migrations: &PathBuf| {
        let mut options = Options::new(dir.path(), dir.path(), migrations);
        options.upgrade_backup = Some(UpgradeBackup { root: backups.path(), app_version: "2.0.0", io: &RealIo });
        Runtime::open(options)
    };
    let good = migrations();
    let runtime = with(&good).unwrap();
    let id = page(&runtime, "升级前");
    runtime.close().unwrap();

    let broken = copy_migrations(&scratch.path().join("broken"));
    fs::write(broken.join("9999_broken.sql"), "CREATE TABLE half (id TEXT);\nSELECT * FROM missing_table;\n").unwrap();
    assert!(with(&broken).is_err());
    let kinds: Vec<_> = list_backups(backups.path()).unwrap().into_iter().map(|item| item.details.unwrap().kind).collect();
    assert_eq!(kinds, [BackupKind::Upgrade]);
    let conn = rusqlite::Connection::open(dir.path().join(DATABASE_FILE)).unwrap();
    let half: i64 = conn.query_row("SELECT count(*) FROM sqlite_master WHERE name = 'half'", [], |row| row.get(0)).unwrap();
    assert_eq!(half, 0, "失败的迁移不能留下半张表");
    drop(conn);

    let runtime = with(&good).unwrap();
    assert_eq!(request(&runtime, "GET", &format!("/api/pages/{id}"), "").0, 200);
}

#[test]
fn a_failed_index_write_rolls_back_the_page_too() {
    let dir = temp();
    let runtime = open(dir.path());
    let id = page(&runtime, "原有页面");
    let writes = [
        ("POST", "/api/pages".to_owned(), r#"{"title":"新建页面甲"}"#),
        ("PATCH", format!("/api/pages/{id}"), r#"{"title":"改名页面丙"}"#),
        ("POST", "/api/templates".to_owned(), r#"{"kind":"page","title":"新建模板丁","databaseId":null}"#),
        ("POST", format!("/api/pages/{id}/template"), "{}"),
    ];
    for (method, target, body) in writes {
        let before = dump(dir.path());
        sql(dir.path(), "CREATE TRIGGER fail_index BEFORE INSERT ON search_docs BEGIN SELECT RAISE(ABORT, 'disk full'); END");
        let (status, text) = request(&runtime, method, &target, body);
        sql(dir.path(), "DROP TRIGGER fail_index");
        assert_eq!(status, 500, "{method} {target} {text}");
        assert_eq!(dump(dir.path()), before, "{method} {target}");
        json(&runtime, method, &target, body);
    }
}

#[test]
fn a_caller_can_cancel_and_can_close_while_the_backup_is_still_queued() {
    let (dir, backups) = (temp(), temp());
    let runtime = open(dir.path());
    page(&runtime, "页");
    let stopping = AtomicBool::new(true);
    let cancelled = BackupOptions { cancel: Some(&stopping), ..backup_options(backups.path(), &RealIo) };
    assert_eq!(runtime.create_backup(&cancelled, &|take| take()).unwrap_err().code(), Some("CANCELLED"));

    // 队里的任务关掉工作区：关闭立即完成，数据库日志已合并，之后轮到的备份作罢。
    let queue = |take: &mut dyn FnMut() -> Result<Snapshot>| {
        runtime.close().unwrap();
        let wal = dir.path().join(format!("{DATABASE_FILE}-wal"));
        assert!(!wal.exists() || fs::metadata(wal).unwrap().len() == 0);
        take()
    };
    let error = runtime.create_backup(&backup_options(backups.path(), &RealIo), &queue).unwrap_err();
    assert_eq!(error.code(), Some("CANCELLED"));
    assert_eq!(names(backups.path()), Vec::<String>::new());
}

/// 双向关联要先读对面的名单再写回，几个请求同时到也不能漏掉。
#[test]
fn simultaneous_relation_saves_keep_every_reverse_link() {
    let dir = temp();
    let runtime = open_testing(dir.path());
    let table = |title: &str| {
        let host = page(&runtime, title);
        field(&json(&runtime, "POST", "/api/databases", &format!(r#"{{"pageId":"{host}","placement":"page"}}"#)), "id")
    };
    let (source, target) = (table("来源"), table("对面"));
    let relation = format!(r#"{{"name":"关联","type":"relation","relation":{{"targetDatabaseId":"{target}","twoWay":true}}}}"#);
    let property = field(&json(&runtime, "POST", &format!("/api/databases/{source}/properties"), &relation), "id");
    let row = |table: &str| field(&json(&runtime, "POST", &format!("/api/databases/{table}/rows"), r#"{"title":"行"}"#), "id");

    for _ in 0..30 {
        let linked = row(&target);
        let sources: Vec<String> = (0..4).map(|_| row(&source)).collect();
        let start = std::sync::Barrier::new(sources.len());
        thread::scope(|scope| {
            for id in &sources {
                let path = format!("/api/databases/{source}/rows/{id}/cells");
                let body = format!(r#"{{"propertyId":"{property}","value":["{linked}"]}}"#);
                let (runtime, start) = (&runtime, &start);
                scope.spawn(move || {
                    start.wait();
                    json(runtime, "PUT", &path, &body);
                });
            }
        });
        let (_, rows) = request(&runtime, "GET", &format!("/api/databases/{target}/rows?pageSize=50"), "");
        let missing: Vec<&String> = sources.iter().filter(|id| !rows.contains(id.as_str())).collect();
        assert!(missing.is_empty(), "漏掉 {missing:?}");
    }
}
