//! 连接设置、批量写入的原子性、迁移和打开前检查。
#![allow(clippy::unwrap_used)]

mod common;

use common::{copy_migrations, migrations};
use std::fs;
use workbench_core::AppError;
use workbench_core::binds;
use workbench_core::dal::db::{Db, Statement};
use workbench_core::error::Fault;
use workbench_core::runtime::migrate::{
    apply_migrations, inspect_snapshot, inspect_sqlite_before_open, list_migration_files, pending_upgrade_count,
};

fn fresh() -> (tempfile::TempDir, Db) {
    let dir = tempfile::tempdir().unwrap();
    let db = Db::open(&dir.path().join("workbench.sqlite")).unwrap();
    (dir, db)
}

fn one<T: rusqlite::types::FromSql>(db: &Db, sql: &str) -> Option<T> {
    db.first(sql, vec![], |row| Ok(row.raw().get(0)?)).unwrap()
}

const ADD_USER: &str = "INSERT INTO users (id, created_at) VALUES (?, ?)";

fn add_user(id: &'static str) -> Statement {
    Statement::new(ADD_USER, binds![id, 1])
}

#[test]
fn applies_every_migration_once_in_name_order() {
    let (_dir, db) = fresh();
    let files = list_migration_files(&migrations()).unwrap();
    assert_eq!(files.len(), 17);
    assert_eq!(pending_upgrade_count(&db, &migrations()).unwrap(), 0);
    assert_eq!(apply_migrations(&db, &migrations()).unwrap(), files);
    let recorded = db.all("SELECT name FROM schema_migrations ORDER BY name", vec![], |row| row.text("name")).unwrap();
    assert_eq!(recorded, files);
    assert_eq!(one::<i64>(&db, "SELECT count(*) FROM sqlite_master WHERE name = 'search_fts'"), Some(1));
    assert!(apply_migrations(&db, &migrations()).unwrap().is_empty());
}

#[test]
fn applies_a_file_that_returns_later() {
    let (dir, db) = fresh();
    let partial = copy_migrations(&dir.path().join("partial"));
    fs::remove_file(partial.join("0016_subjects.sql")).unwrap();
    let first = apply_migrations(&db, &partial).unwrap();
    assert_eq!(first.len(), 16);
    assert_eq!(first.last().unwrap(), "0017_review_item_created_at.sql");
    fs::copy(migrations().join("0016_subjects.sql"), partial.join("0016_subjects.sql")).unwrap();
    assert_eq!(pending_upgrade_count(&db, &partial).unwrap(), 1);
    assert_eq!(apply_migrations(&db, &partial).unwrap(), ["0016_subjects.sql"]);
    assert!(apply_migrations(&db, &partial).unwrap().is_empty());
}

#[test]
fn connection_settings_and_statement_results() {
    let (_dir, db) = fresh();
    apply_migrations(&db, &migrations()).unwrap();
    assert_eq!(one::<String>(&db, "PRAGMA journal_mode").as_deref(), Some("wal"));
    assert_eq!(one::<i64>(&db, "PRAGMA foreign_keys"), Some(1));
    assert_eq!(one::<i64>(&db, "PRAGMA busy_timeout"), Some(5000));
    assert_eq!(one::<String>(&db, "SELECT id FROM users WHERE id = 'nobody'"), None);

    let before = db.revision().unwrap();
    assert_eq!(db.run(ADD_USER, binds!["usr_changes", 1]).unwrap(), 1);
    assert_eq!(db.run("UPDATE users SET created_at = ? WHERE id = ?", binds![2, "usr_missing"]).unwrap(), 0);
    assert!(db.revision().unwrap() > before);

    let error = db.batch(vec![add_user("usr_batch_a"), add_user("usr_changes")]).unwrap_err();
    assert!(error.to_string().contains("UNIQUE constraint failed"), "{error}");
    assert!(!db.exists("SELECT id FROM users WHERE id = 'usr_batch_a'", vec![]).unwrap());

    // 后一句能看见前一句的 changes()。
    db.batch(vec![add_user("usr_b"), add_user("usr_c")]).unwrap();
    let update = |id: &str, guard: &str| Statement::new(format!("UPDATE users SET created_at = 6 WHERE {guard} id = ?"), binds![id]);
    let changes = db
        .batch(vec![
            update("usr_b", ""),
            update("usr_c", "changes() > 0 AND"),
            update("usr_missing", ""),
            update("usr_c", "changes() > 0 AND"),
        ])
        .unwrap();
    assert_eq!(changes, [1, 1, 0, 0]);

    let guard = || Statement::new("INSERT INTO databases (user_id, id) SELECT NULL, NULL WHERE changes() = 0", vec![]);
    let miss = Statement::new("UPDATE users SET created_at = 1 WHERE id = 'usr_missing'", vec![]);
    let error = db.batch(vec![add_user("usr_guard"), miss, guard()]).unwrap_err();
    assert!(error.to_string().contains("NOT NULL constraint failed: databases."), "{error}");
    assert!(!db.exists("SELECT id FROM users WHERE id = 'usr_guard'", vec![]).unwrap());
    assert_eq!(db.batch(vec![add_user("usr_guard"), guard()]).unwrap(), [1, 0]);

    db.run("INSERT INTO search_docs (user_id, kind, doc_id, page_id, text) VALUES ('usr_b', 'page', 'd', 'd', '考研数学复习')", vec![])
        .unwrap();
    let find = |term: &str| {
        let sql = "SELECT d.doc_id FROM search_fts JOIN search_docs d ON d.rowid = search_fts.rowid WHERE search_fts MATCH ?";
        db.all(sql, binds![term], |row| row.text("doc_id")).unwrap()
    };
    assert_eq!(find("\"考研数\""), ["d"]);
    assert!(find("\"数学\"").is_empty());
}

fn fault(error: AppError) -> (Fault, String) {
    match error {
        AppError::Workspace(fault, message) => (fault, message.into_owned()),
        other => (Fault::Code("?"), other.to_string()),
    }
}

#[test]
fn refuses_damaged_and_newer_databases_without_touching_them() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("workbench.sqlite");
    inspect_sqlite_before_open(&path, &migrations()).unwrap();

    fs::write(&path, b"not a database at all, just some text".repeat(8)).unwrap();
    let (kind, message) = fault(inspect_sqlite_before_open(&path, &migrations()).unwrap_err());
    assert!(matches!(kind, Fault::CorruptDatabase));
    assert_eq!(message, "数据库文件损坏或格式无效");
    fs::remove_file(&path).unwrap();

    let db = Db::open(&path).unwrap();
    apply_migrations(&db, &migrations()).unwrap();
    db.run("INSERT INTO schema_migrations (name) VALUES ('9999_future.sql')", vec![]).unwrap();
    // 记录还在 WAL 里，检查在副本上进行。
    assert!(fs::metadata(dir.path().join("workbench.sqlite-wal")).unwrap().len() > 0);
    let before = fs::read(&path).unwrap();
    let (kind, message) = fault(inspect_sqlite_before_open(&path, &migrations()).unwrap_err());
    assert!(matches!(kind, Fault::SchemaTooNew { unknown_migrations, user_version: None } if unknown_migrations == ["9999_future.sql"]));
    assert_eq!(message, "数据库包含当前程序不识别的新迁移记录");
    assert_eq!(fs::read(&path).unwrap(), before);
    assert_eq!(apply_migrations(&db, &migrations()).unwrap_err().code(), Some("VERSION_TOO_NEW"));

    db.run("DELETE FROM schema_migrations WHERE name = '9999_future.sql'", vec![]).unwrap();
    db.with(|conn| Ok(conn.execute_batch("PRAGMA user_version = 3")?)).unwrap();
    drop(db);
    let (kind, message) = fault(inspect_sqlite_before_open(&path, &migrations()).unwrap_err());
    assert!(matches!(kind, Fault::SchemaTooNew { user_version: Some(3), .. }));
    assert_eq!(message, "数据库格式版本高于当前程序支持的版本");
    // 没有 WAL 时不在原目录生成任何文件。
    assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
}

#[test]
fn snapshot_facts_follow_the_rows() {
    let (dir, db) = fresh();
    apply_migrations(&db, &migrations()).unwrap();
    db.run(ADD_USER, binds!["usr", 1]).unwrap();
    db.with(|conn| Ok(conn.execute_batch("PRAGMA wal_checkpoint(TRUNCATE)")?)).unwrap();
    let (facts, attachments) = inspect_snapshot(&dir.path().join("workbench.sqlite")).unwrap();
    assert_eq!(facts.counts.get("users").copied(), one::<i64>(&db, "SELECT count(*) FROM users"));
    assert_eq!(facts.foreign_key_issues, 0);
    assert_eq!(facts.migrations.len(), 17);
    assert!(attachments.is_empty());
    assert!(!facts.counts.keys().any(|name| name.starts_with("search_fts_")));
}

/// 带 RETURNING 的写入先给出行、后提交，提交失败时不能当作写成了。
#[test]
fn a_returning_write_that_cannot_commit_is_an_error() {
    let (_dir, db) = fresh();
    db.with(|conn| {
        Ok(conn.execute_batch("CREATE TABLE parent (id INTEGER PRIMARY KEY); CREATE TABLE child (id INTEGER PRIMARY KEY, parent REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED)")?)
    })
    .unwrap();
    assert!(db.first("INSERT INTO child (parent) VALUES (9) RETURNING id", vec![], |row| row.int("id")).is_err());
    assert_eq!(one::<i64>(&db, "SELECT count(*) FROM child"), Some(0));
}
