//! 备份、核对、恢复和保留策略。
#![allow(clippy::unwrap_used, clippy::type_complexity)]

mod common;

use chrono::{Local, TimeZone};
use common::{copy_migrations, migrations};
use std::cell::RefCell;
use std::collections::BTreeMap;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use tempfile::TempDir;
use workbench_core::dal::db::Db;
use workbench_core::error::{AppError, Fault, Result};
use workbench_core::http::{Body, Request};
use workbench_core::js;
use workbench_core::runtime::backup::*;
use workbench_core::runtime::data_files::*;
use workbench_core::runtime::externals::*;
use workbench_core::runtime::migrate::{apply_migrations, list_migration_files};
use workbench_core::runtime::object_store::ObjectStore;
use workbench_core::runtime::open::{Options, Runtime};
use workbench_core::runtime::restore::{RestoreOptions, restore_backup};
use workbench_core::runtime::workspace_files::{FileIo, RealIo};
use workbench_core::runtime::workspace_lock::{Acquire, acquire_workspace_lock};

const WORKSPACE: &str = "w-source";

fn temp() -> TempDir {
    tempfile::tempdir().unwrap()
}

fn open_db(dir: &Path) -> Db {
    let db = Db::open(&dir.join(DATABASE_FILE)).unwrap();
    apply_migrations(&db, &migrations()).unwrap();
    db
}

fn sql(db: &Db, text: &str) {
    db.with(|conn| Ok(conn.execute_batch(text)?)).unwrap();
}

fn add_file(dir: &Path, db: &Db, id: &str, name: &str, bytes: &[u8]) {
    fs::create_dir_all(dir.join(ATTACHMENTS_DIR)).unwrap();
    fs::write(dir.join(ATTACHMENTS_DIR).join(id), bytes).unwrap();
    sql(
        db,
        &format!(
            "INSERT INTO files (user_id, id, byte_count, content_type, r2_key, status, name)
         VALUES ('usr_default', '{id}', {}, 'text/plain', '{id}', 'ready', '{name}')",
            bytes.len()
        ),
    );
}

struct Library {
    dir: TempDir,
    db: Db,
}

fn library() -> Library {
    let dir = temp();
    let db = open_db(dir.path());
    sql(&db, "INSERT INTO pages (user_id, id, position, title) VALUES ('usr_default', 'p1', 0, '第一页')");
    add_file(dir.path(), &db, "f1", "记录.txt", "附件内容".as_bytes());
    Library { dir, db }
}

fn title(db: &Db, id: &str) -> String {
    db.with(|conn| Ok(conn.query_row("SELECT title FROM pages WHERE id = ?", [id], |row| row.get(0))?)).unwrap()
}

/// 每张用户表逐行的文字表示。
fn dump(dir: &Path) -> BTreeMap<String, Vec<String>> {
    let conn = rusqlite::Connection::open_with_flags(dir.join(DATABASE_FILE), rusqlite::OpenFlags::SQLITE_OPEN_READ_ONLY).unwrap();
    let tables: Vec<String> = conn
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")
        .unwrap()
        .query_map([], |row| row.get(0))
        .unwrap()
        .collect::<rusqlite::Result<_>>()
        .unwrap();
    tables
        .into_iter()
        .map(|name| {
            let mut statement = conn.prepare(&format!("SELECT * FROM \"{name}\"")).unwrap();
            let columns = statement.column_count();
            let mut rows: Vec<String> = statement
                .query_map([], |row| {
                    (0..columns)
                        .map(|i| row.get::<_, rusqlite::types::Value>(i).map(|v| format!("{v:?}")))
                        .collect::<rusqlite::Result<Vec<_>>>()
                })
                .unwrap()
                .map(|row| row.unwrap().join("|"))
                .collect();
            rows.sort();
            (name, rows)
        })
        .collect()
}

fn options<'a>(root: &'a Path) -> BackupOptions<'a> {
    BackupOptions {
        root,
        kind: BackupKind::Manual,
        app_version: "1.2.3",
        cancel: None,
        skip_unchanged: false,
        on_progress: None,
        io: &RealIo,
    }
}

fn backup_with(lib: &Library, options: &BackupOptions) -> Result<BackupResult> {
    let source = BackupSource { db: &lib.db, data_dir: lib.dir.path(), workspace_id: WORKSPACE, quiesce: &|snapshot| snapshot() };
    create_backup(&source, options)
}

fn summary_of(result: BackupResult) -> BackupSummary {
    match result {
        BackupResult::Created(summary) | BackupResult::Unchanged(summary) => summary,
    }
}

fn backup(lib: &Library, root: &Path) -> BackupSummary {
    summary_of(backup_with(lib, &options(root)).unwrap())
}

/// 用当前程序打开恢复出的目录，并记下已经打开过。
fn try_open(target: &Path, migrations_dir: &Path) -> Result<RestoreRecord> {
    let db = Db::open(&target.join(DATABASE_FILE))?;
    apply_migrations(&db, migrations_dir)?;
    let mut record = read_restore_record(target).unwrap();
    record.report.opened = true;
    write_restore_record(target, &record)?;
    Ok(record)
}

fn restore_with(backup_dir: &Path, target_dir: &Path, migrations_dir: &Path, io: &dyn FileIo) -> Result<RestoreRecord> {
    let options = RestoreOptions { backup_dir, target_dir, migrations_dir, cancel: None, on_progress: None, io };
    restore_backup(&options, |lock| try_open(lock.canonical_dir(), migrations_dir))
}

fn restore(backup_dir: &Path, target_dir: &Path) -> Result<RestoreRecord> {
    restore_with(backup_dir, target_dir, &migrations(), &RealIo)
}

fn names(dir: &Path) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(dir).unwrap().map(|entry| entry.unwrap().file_name().into_string().unwrap()).collect();
    names.sort();
    names
}

fn code(error: AppError) -> &'static str {
    error.code().unwrap_or("")
}

#[derive(Default)]
struct Faults<'a> {
    free: Option<u64>,
    /// 复制完这个前缀的文件时调用。
    after: Option<&'a (dyn Fn(&str) -> Result<()> + Sync)>,
}

impl FileIo for Faults<'_> {
    fn free_bytes(&self, dir: &Path) -> io::Result<u64> {
        self.free.map_or_else(|| RealIo.free_bytes(dir), Ok)
    }

    fn after_file(&self, path: &str) -> Result<()> {
        self.after.map_or(Ok(()), |after| after(path))
    }
}

fn disk_full(_: &str) -> Result<()> {
    Err(AppError::refused("ENOSPC", "full"))
}

#[test]
fn restores_a_mixed_library_after_the_source_is_gone() {
    let lib = library();
    let outside = temp();
    let book = outside.path().join("book.html");
    fs::write(&book, "<p>网页</p>").unwrap();
    let html = format!(r#"{{"version":2,"entries":[{{"id":"h1","kind":"file","path":{:?},"title":"网页甲"}}]}}"#, book);
    let kaoyan = format!(r#"{{"profilePath":{:?},"skillsRoot":{:?}}}"#, outside.path().join("profile.json"), outside.path());
    fs::write(lib.dir.path().join(HTML_REGISTRY_FILE), &html).unwrap();
    fs::write(lib.dir.path().join(KAOYAN_CONFIG_FILE), &kaoyan).unwrap();
    let pages: String = (0..205)
        .map(|i| format!("INSERT INTO pages (user_id, id, position, title) VALUES ('usr_default', 'n{i}', {i}, '页 {i}');"))
        .collect();
    sql(&lib.db, &pages);
    let large: Vec<u8> = (0..21 * 1024 * 1024).map(|i| (i / 4096 % 251) as u8).collect();
    add_file(lib.dir.path(), &lib.db, "big", "大附件.pdf", &large);

    let backups = temp();
    let progress = RefCell::new(Vec::new());
    let on_progress = |p: BackupProgress| progress.borrow_mut().push((p.done, p.total));
    let created = summary_of(backup_with(&lib, &BackupOptions { on_progress: Some(&on_progress), ..options(backups.path()) }).unwrap());
    assert_eq!(*progress.borrow(), [(0, 2), (1, 2), (2, 2)]);
    // 快照只留下数据库本身。
    assert_eq!(names(&created.path.join("data")), ["blobs", "html-registry.json", "kaoyan-config.json", "workbench.sqlite"]);
    let before = dump(lib.dir.path());
    let Library { dir, db } = lib;
    drop(db);
    let original_pages = before["pages"].len();
    assert!(original_pages > 200);
    drop(dir);

    let restored = temp();
    let record = restore(&created.path, restored.path()).unwrap();
    assert!(record.report.opened);
    assert_eq!(record.report.foreign_key_issues, 0);
    assert_eq!(record.report.attachments.checked, 2);
    let listed: BTreeMap<_, _> = record.report.tables.iter().map(|t| (t.name.clone(), t.rows as usize)).collect();
    let expected: BTreeMap<_, _> =
        before.iter().filter(|(name, _)| !name.starts_with("search_fts")).map(|(n, r)| (n.clone(), r.len())).collect();
    assert_eq!(listed, expected);
    assert_eq!(dump(restored.path()), before);
    let has = |status, label: &str| record.report.coverage.iter().any(|item| item.status == status && item.label == label);
    assert!(has(CoverageStatus::Reference, "考研题库"));
    assert!(has(CoverageStatus::Reference, "网页：网页甲"));
    assert!(has(CoverageStatus::Unsupported, "网页保存的状态"));
    assert!(fs::read_to_string(restored.path().join(RESTORE_REPORT_FILE)).unwrap().contains("仅记录路径 | 考研题库"));
    // 确认前不得出现会让程序连接原资料的配置。
    assert!(!restored.path().join(HTML_REGISTRY_FILE).exists());
    assert!(!restored.path().join(KAOYAN_CONFIG_FILE).exists());
    assert_eq!(
        record.pending,
        PendingExternals { html: Some(html), kaoyan: Some(KaoyanOriginals { config: Some(kaoyan), pending: None }) }
    );
    let meta = fs::read_to_string(restored.path().join(WORKSPACE_META_FILE)).unwrap();
    assert!(meta.starts_with("{\n  \"version\": 1,\n  \"appName\": \"learning-workbench\",\n  \"createdAt\": \""));
    assert_eq!(fs::read(restored.path().join("blobs/big")).unwrap(), large);
    let placed: Vec<String> = names(restored.path()).into_iter().filter(|n| !n.starts_with("workbench.sqlite-")).collect();
    assert_eq!(placed, ["blobs", "restore-report.md", "workbench-restore.json", "workbench-workspace.json", "workbench.sqlite"]);
}

#[test]
fn a_restored_library_gets_a_new_id_and_keeps_later_edits() {
    let (source_dir, backups, target) = (temp(), temp(), temp());
    let migrations = migrations();
    let open = |dir: &Path| Runtime::open(Options::new(dir, dir, &migrations)).unwrap();
    let send = |runtime: &Runtime, method: &str, path: &str, body: &str| {
        let headers = vec![("content-type".to_owned(), "application/json".to_owned())];
        let response = runtime.handle(&mut Request::new(method, path, headers, Box::new(body.as_bytes())).unwrap());
        let Body::Bytes(bytes) = response.body else { panic!("{method} {path}") };
        (response.status, js::parse_json(&String::from_utf8(bytes).unwrap()).unwrap())
    };
    let source = open(source_dir.path());
    let created = summary_of(source.create_backup(&options(backups.path()), &|take| take()).unwrap());
    let original = source.workspace_id().to_owned();
    source.close().unwrap();
    restore(&created.path, target.path()).unwrap();

    let restored = open(target.path());
    let id = restored.workspace_id().to_owned();
    assert_ne!(id, original, "恢复出的资料库要有自己的编号");
    let (status, page) = send(&restored, "POST", "/api/pages", r#"{"title":"恢复后新建"}"#);
    assert_eq!(status, 201);
    let path = format!("/api/pages/{}", page.get("id").and_then(js::Value::as_str).unwrap());
    restored.close().unwrap();

    let reopened = open(target.path());
    assert_eq!(reopened.workspace_id(), id);
    let (status, page) = send(&reopened, "GET", &path, "");
    assert_eq!((status, page.get("title").and_then(js::Value::as_str)), (200, Some("恢复后新建")));
}

#[test]
fn rejects_damaged_backups_and_leaves_the_target_empty() {
    let lib = library();
    let backups = temp();
    let created = backup(&lib, backups.path());
    let manifest = verify_backup(&created.path, None).unwrap();
    assert_eq!(manifest.attachments.ready, 1);
    let text = fs::read_to_string(created.path.join("manifest.json")).unwrap();

    let blob = "data/blobs/f1";
    let damages: [(&str, Box<dyn Fn(&Path)>); 6] = [
        ("附件同长度改写", Box::new(move |dir| fs::write(dir.join(blob), "x".repeat("附件内容".len())).unwrap())),
        ("附件缺失", Box::new(move |dir| fs::remove_file(dir.join(blob)).unwrap())),
        (
            "数据库改写",
            Box::new(|dir| {
                let path = dir.join("data").join(DATABASE_FILE);
                let mut bytes = fs::read(&path).unwrap();
                bytes[5000..5006].copy_from_slice(b"broken");
                fs::write(path, bytes).unwrap();
            }),
        ),
        ("清单截断", Box::new(|dir| fs::write(dir.join("manifest.json"), "{\"manifest\":").unwrap())),
        ("清单缺失", Box::new(|dir| fs::remove_file(dir.join("manifest.json")).unwrap())),
        (
            "清单越界",
            Box::new(move |dir| {
                let escaped = text.replacen(blob, "data/../../escape", 1);
                let sealed = workbench_core::js::parse_json(&escaped).unwrap();
                let body = workbench_core::js::to_json(sealed.get("manifest").unwrap());
                let digest = workbench_core::dal::sha256_hex(&body);
                fs::write(dir.join("manifest.json"), format!(r#"{{"digest":"{digest}","manifest":{body}}}"#)).unwrap();
            }),
        ),
    ];
    for (name, damage) in damages {
        let copy = temp();
        let dir = copy.path().join(&created.id);
        copy_tree(&created.path, &dir);
        damage(&dir);
        let target = temp();
        assert_eq!(code(restore(&dir, target.path()).unwrap_err()), "BACKUP_DAMAGED", "{name}");
        assert_eq!(names(target.path()), Vec::<String>::new(), "{name}");
    }
}

fn copy_tree(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_tree(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

#[test]
fn refuses_unsafe_targets_and_newer_databases() {
    let lib = library();
    let backups = temp();
    let created = backup(&lib, backups.path());

    let occupied = temp();
    fs::write(occupied.path().join("mine.txt"), "保留").unwrap();
    assert_eq!(code(restore(&created.path, occupied.path()).unwrap_err()), "INVALID_TARGET");
    assert_eq!(names(occupied.path()), ["mine.txt"]);
    let inner = created.path.join("inner");
    fs::create_dir(&inner).unwrap();
    assert_eq!(code(restore(&created.path, &inner).unwrap_err()), "INVALID_TARGET");

    let target = temp();
    for faults in [Faults { free: Some(1024), ..Faults::default() }, Faults { after: Some(&disk_full), ..Faults::default() }] {
        let error = restore_with(&created.path, target.path(), &migrations(), &faults).unwrap_err();
        assert_eq!(code(error), "ENOSPC");
        assert_eq!(names(target.path()), Vec::<String>::new());
    }

    let work = temp();
    let older = copy_migrations(&work.path().join("older"));
    fs::remove_file(older.join(list_migration_files(&older).unwrap().pop().unwrap())).unwrap();
    let error = restore_with(&created.path, target.path(), &older, &RealIo).unwrap_err();
    assert!(error.to_string().contains("不识别的数据库版本"));
    assert!(matches!(error, AppError::Workspace(Fault::SchemaTooNew { .. }, _)));
    assert_eq!(names(target.path()), Vec::<String>::new());
}

#[test]
fn deleted_attachments_still_reach_a_running_backup() {
    let lib = library();
    add_file(lib.dir.path(), &lib.db, "f2", "第二个.txt", "第二份".as_bytes());
    let objects = ObjectStore::new(&lib.dir.path().join(ATTACHMENTS_DIR)).unwrap();
    let backups = temp();
    let hold = objects.hold();
    let delete_both = |path: &str| {
        if path.starts_with("blobs/") {
            objects.delete("f1").unwrap();
            objects.delete("f2").unwrap();
            assert!(objects.open("f2").unwrap().is_none());
        }
        Ok(())
    };
    let faults = Faults { after: Some(&delete_both), ..Faults::default() };
    let created = summary_of(backup_with(&lib, &BackupOptions { io: &faults, ..options(backups.path()) }).unwrap());
    let details = created.details.unwrap();
    assert_eq!((details.attachments, details.problems), (2, 0));
    assert!(lib.dir.path().join("blobs/f2").exists());
    drop(hold);
    assert!(!lib.dir.path().join("blobs/f1").exists() && !lib.dir.path().join("blobs/f2").exists());
    verify_backup(&created.path, None).unwrap();
    let target = temp();
    restore(&created.path, target.path()).unwrap();
    assert_eq!(fs::read_to_string(target.path().join("blobs/f2")).unwrap(), "第二份");
}

#[test]
fn cancellation_and_a_full_disk_leave_nothing_behind() {
    let lib = library();
    let backups = temp();
    let full = Faults { free: Some(0), ..Faults::default() };
    let failing = Faults { after: Some(&disk_full), ..Faults::default() };
    for io in [&full, &failing] {
        let error = backup_with(&lib, &BackupOptions { io, ..options(backups.path()) }).unwrap_err();
        assert_eq!(code(error), "ENOSPC");
    }
    let cancel = AtomicBool::new(false);
    let stop = |path: &str| {
        cancel.store(path.starts_with("blobs/"), Ordering::Relaxed);
        Ok(())
    };
    add_file(lib.dir.path(), &lib.db, "f2", "第二个.txt", b"2");
    let faults = Faults { after: Some(&stop), ..Faults::default() };
    let error = backup_with(&lib, &BackupOptions { io: &faults, cancel: Some(&cancel), ..options(backups.path()) }).unwrap_err();
    assert_eq!(code(error), "CANCELLED");
    assert_eq!(names(backups.path()), Vec::<String>::new());
    assert_eq!(title(&lib.db, "p1"), "第一页");
}

#[test]
fn unconfirmed_externals_follow_into_later_backups() {
    let lib = library();
    let data = lib.dir.path();
    let entry = |id: &str| format!(r#"{{"id":"{id}","kind":"file","path":"/nowhere/{id}.html","title":"{id}"}}"#);
    let html = format!(r#"{{"version":2,"entries":[{}]}}"#, entry("old"));
    let config = r#"{"profilePath":"/nowhere/profile.json","skillsRoot":"/nowhere"}"#.to_owned();
    let pending = r#"{"version":1,"items":[]}"#.to_owned();
    fs::write(data.join(HTML_REGISTRY_FILE), &html).unwrap();
    fs::write(data.join(KAOYAN_CONFIG_FILE), &config).unwrap();
    fs::write(data.join(KAOYAN_PENDING_FILE), &pending).unwrap();
    let backups = temp();
    let first = backup(&lib, backups.path());

    let again = |from: TempDir| {
        let db = open_db(from.path());
        let created = backup(&Library { dir: from, db }, backups.path());
        let target = temp();
        let record = restore(&created.path, target.path()).unwrap();
        (created, target, record)
    };
    let once = temp();
    restore(&first.path, once.path()).unwrap();
    let (second, second_target, record) = again(once);
    let originals = KaoyanOriginals { config: Some(config), pending: Some(pending) };
    assert_eq!(record.pending, PendingExternals { html: Some(html), kaoyan: Some(originals) });
    let labels =
        |summary: &BackupSummary| -> Vec<String> { summary.details.as_ref().unwrap().coverage.iter().map(|c| c.label.clone()).collect() };
    assert_eq!(labels(&second), labels(&first));
    assert!(!second_target.path().join(HTML_REGISTRY_FILE).exists());
    assert!(!second_target.path().join(KAOYAN_CONFIG_FILE).exists());

    let newer = r#"{"profilePath":"/nowhere/new.json","skillsRoot":"/nowhere"}"#.to_owned();
    fs::write(second_target.path().join(HTML_REGISTRY_FILE), format!(r#"{{"version":2,"entries":[{}]}}"#, entry("new"))).unwrap();
    fs::write(second_target.path().join(KAOYAN_CONFIG_FILE), &newer).unwrap();
    let (third, _, record) = again(second_target);
    assert_eq!(record.pending.html.unwrap(), format!(r#"{{"version":2,"entries":[{},{}]}}"#, entry("new"), entry("old")));
    assert_eq!(record.pending.kaoyan.unwrap(), KaoyanOriginals { config: Some(newer), pending: None });
    assert!(labels(&third).contains(&"上次恢复后未确认的考研配置".to_owned()));
}

#[test]
fn settings_changes_change_the_fingerprint() {
    let dir = temp();
    let empty = config_fingerprint(dir.path()).unwrap();
    fs::write(dir.path().join(HTML_REGISTRY_FILE), "{}").unwrap();
    let changed = config_fingerprint(dir.path()).unwrap();
    assert_ne!(empty, changed);
    assert_eq!(changed, config_fingerprint(dir.path()).unwrap());
}

#[test]
fn records_a_missing_attachment_as_failed() {
    let lib = library();
    fs::remove_dir_all(lib.dir.path().join(ATTACHMENTS_DIR)).unwrap();
    let backups = temp();
    let created = backup(&lib, backups.path());
    let details = created.details.as_ref().unwrap();
    assert_eq!(details.problems, 1);
    assert!(details.coverage.iter().any(|c| c.status == CoverageStatus::Failed && c.label == "附件：记录.txt"));
    let target = temp();
    let record = restore(&created.path, target.path()).unwrap();
    assert_eq!(record.report.attachments.problems[0].reason, ProblemReason::Missing);
}

#[test]
fn removes_only_its_own_stale_staging_and_skips_unchanged_daily_backups() {
    let lib = library();
    let backups = temp();
    let mark = |name: &str, owner: Option<&str>| {
        let dir = backups.path().join(name);
        fs::create_dir(&dir).unwrap();
        if let Some(owner) = owner {
            fs::write(dir.join("staging.json"), format!(r#"{{"format":"learning-workbench-staging","owner":"{owner}"}}"#)).unwrap();
        }
    };
    mark(".partial-own", Some(WORKSPACE));
    mark(".partial-other", Some("another"));
    mark(".partial-unknown", None);
    let daily = BackupOptions { kind: BackupKind::Daily, skip_unchanged: true, ..options(backups.path()) };
    assert!(matches!(backup_with(&lib, &daily).unwrap(), BackupResult::Created(_)));
    let hidden: Vec<String> = names(backups.path()).into_iter().filter(|n| n.starts_with('.')).collect();
    assert_eq!(hidden, [".partial-other", ".partial-unknown"]);
    assert!(matches!(backup_with(&lib, &daily).unwrap(), BackupResult::Unchanged(_)));
    sql(&lib.db, "UPDATE pages SET title = '有改动' WHERE id = 'p1'");
    assert!(matches!(backup_with(&lib, &daily).unwrap(), BackupResult::Created(_)));
    assert_eq!(list_backups(backups.path()).unwrap().len(), 2);
}

#[test]
fn keeps_seven_days_and_four_weeks_of_daily_backups() {
    let noon = Local.with_ymd_and_hms(2026, 11, 30, 12, 0, 0).unwrap();
    let item = |id: &str, kind, workspace: &str, days: i64| BackupSummary {
        id: id.to_owned(),
        path: PathBuf::new(),
        state: BackupState::Ok,
        details: Some(SummaryDetails {
            kind,
            created_at: workbench_core::js::iso_time((noon - chrono::Duration::days(days)).timestamp_millis()),
            workspace_id: workspace.to_owned(),
            bytes: 0,
            attachments: 0,
            problems: 0,
            coverage: Vec::new(),
        }),
    };
    let mut all: Vec<_> = (0..40).map(|i| item(&format!("d{i}"), BackupKind::Daily, "w", i)).collect();
    all.push(item("manual", BackupKind::Manual, "w", 39));
    all.push(item("upgrade", BackupKind::Upgrade, "w", 39));
    all.push(item("elsewhere", BackupKind::Daily, "x", 39));
    all.push(BackupSummary { id: "bad".into(), path: PathBuf::new(), state: BackupState::Damaged, details: None });
    let expired: Vec<_> = expired_daily_backups(&all, "w").iter().map(|b| b.id.clone()).collect();
    let kept: Vec<_> = all.iter().map(|b| b.id.as_str()).filter(|id| !expired.iter().any(|e| e == id)).collect();
    // 2026-11-30 是周一：最近 7 天为 d0 至 d6，另外三周的周日为 d1、d8、d15。
    assert_eq!(kept, ["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d8", "d15", "manual", "upgrade", "elsewhere", "bad"]);

    let lib = library();
    let backups = temp();
    let daily = BackupOptions { kind: BackupKind::Daily, ..options(backups.path()) };
    backup_with(&lib, &daily).unwrap();
    backup_with(&lib, &daily).unwrap();
    assert!(has_daily_backup_on(&list_backups(backups.path()).unwrap(), WORKSPACE, workbench_core::js::now_ms()));
    assert_eq!(prune_daily_backups(backups.path(), WORKSPACE).unwrap().len(), 1);
    assert_eq!(list_backups(backups.path()).unwrap().len(), 1);
    assert!(names(backups.path()).iter().all(|n| !n.starts_with('.')));
}

#[test]
fn every_older_schema_is_backed_up_before_upgrading_and_restores() {
    let names = list_migration_files(&migrations()).unwrap();
    for count in 1..names.len() {
        let dir = temp();
        let db = Db::open(&dir.path().join(DATABASE_FILE)).unwrap();
        sql(&db, "CREATE TABLE schema_migrations (name TEXT PRIMARY KEY)");
        for name in &names[..count] {
            sql(&db, &fs::read_to_string(migrations().join(name)).unwrap());
            sql(&db, &format!("INSERT INTO schema_migrations (name) VALUES ('{name}')"));
        }
        sql(
            &db,
            "INSERT INTO files (user_id, id, byte_count, content_type, r2_key, status)
                  VALUES ('usr_default', 'kept', 9, 'text/plain', 'kept', 'ready'),
                         ('usr_default', 'lost', 1, 'text/plain', 'lost', 'ready')",
        );
        fs::create_dir(dir.path().join(ATTACHMENTS_DIR)).unwrap();
        fs::write(dir.path().join("blobs/kept"), "旧附件").unwrap();
        let before = dump(dir.path());

        let backups = temp();
        let lib = Library { dir, db };
        let upgrade = BackupOptions { kind: BackupKind::Upgrade, skip_unchanged: true, ..options(backups.path()) };
        let created = summary_of(backup_with(&lib, &upgrade).unwrap());
        // 升级中断后再次启动沿用同一份备份。
        assert!(matches!(backup_with(&lib, &upgrade).unwrap(), BackupResult::Unchanged(_)));
        apply_migrations(&lib.db, &migrations()).unwrap();
        assert_eq!(dump(&created.path.join("data")), before, "{}", names[count - 1]);
        let manifest = verify_backup(&created.path, None).unwrap();
        assert_eq!(manifest.attachments.ready, 2);
        assert_eq!(manifest.attachments.problems.len(), 1);
        let target = temp();
        assert!(restore(&created.path, target.path()).unwrap().report.opened);
        assert_eq!(fs::read_to_string(target.path().join("blobs/kept")).unwrap(), "旧附件");
        // 回到生成备份时的旧版本。
        let work = temp();
        let older = work.path().join("older");
        fs::create_dir(&older).unwrap();
        for name in &names[..count] {
            fs::copy(migrations().join(name), older.join(name)).unwrap();
        }
        let rollback = temp();
        restore_with(&created.path, rollback.path(), &older, &RealIo).unwrap();
        assert_eq!(dump(rollback.path()), before);
    }
}

#[test]
fn upgrade_backup_failure_keeps_the_cause_code() {
    let lib = library();
    let backups = temp();
    let full = Faults { free: Some(0), ..Faults::default() };
    let upgrade = BackupOptions { kind: BackupKind::Upgrade, io: &full, ..options(backups.path()) };
    let error = upgrade_backup_failed(backup_with(&lib, &upgrade).unwrap_err());
    assert_eq!(error.to_string(), "升级前备份失败，数据库未升级");
    assert_eq!(code(error), "ENOSPC");
}

#[test]
fn restore_holds_the_target_lock_until_it_is_done() {
    let lib = library();
    let backups = temp();
    let created = backup(&lib, backups.path());
    let contended = |dir: &Path| matches!(acquire_workspace_lock(dir, None).unwrap(), Acquire::Locked { .. });
    let run = |target: &Path, fail: bool| {
        let migrations = migrations();
        let options = RestoreOptions {
            backup_dir: &created.path,
            target_dir: target,
            migrations_dir: &migrations,
            cancel: None,
            on_progress: None,
            io: &RealIo,
        };
        restore_backup(&options, |lock| {
            assert!(contended(target));
            if fail {
                return Err(AppError::internal("试打开失败"));
            }
            try_open(lock.canonical_dir(), &migrations)
        })
    };
    let target = temp();
    assert!(run(target.path(), false).unwrap().report.opened);

    let failed = temp();
    assert!(run(failed.path(), true).unwrap_err().to_string().contains("试打开失败"));
    assert_eq!(names(failed.path()), Vec::<String>::new());
    assert!(!contended(failed.path()));
}
