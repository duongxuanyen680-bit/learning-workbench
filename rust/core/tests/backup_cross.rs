//! 读写旧实现生成的真实文件。只由 `node rust/cases/backup-cross.mjs` 调起。
#![allow(clippy::unwrap_used)]

mod common;

use common::migrations;
use std::path::PathBuf;
use std::process::Command;
use workbench_core::dal::db::Db;
use workbench_core::runtime::backup::{BackupKind, BackupOptions, BackupSource, BackupState, create_backup, list_backups, verify_backup};
use workbench_core::runtime::data_files::DATABASE_FILE;
use workbench_core::runtime::externals::{read_restore_record, write_restore_record};
use workbench_core::runtime::migrate::apply_migrations;
use workbench_core::runtime::restore::{RestoreOptions, restore_backup};
use workbench_core::runtime::workspace_files::RealIo;
use workbench_core::runtime::workspace_lock::{Acquire, acquire_workspace_lock};
use workbench_core::runtime::workspace_meta::ensure_workspace_metadata;

fn var(name: &str) -> PathBuf {
    std::env::var_os(name).map(PathBuf::from).unwrap()
}

#[test]
#[ignore = "需要旧实现生成的文件"]
fn reads_and_writes_the_same_files_as_the_previous_app() {
    let (source, theirs, out) = (var("CROSS_SOURCE"), var("CROSS_BACKUP"), var("CROSS_OUT"));

    let Acquire::Locked { holder, .. } = acquire_workspace_lock(&source, None).unwrap() else { panic!("没有认出对方的锁") };
    assert!(holder.is_some());

    let listed = list_backups(theirs.parent().unwrap()).unwrap();
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].state, BackupState::Ok);
    verify_backup(&theirs, None).unwrap();

    let restored = out.join("restored");
    std::fs::create_dir(&restored).unwrap();
    let migrations = migrations();
    let options = RestoreOptions {
        backup_dir: &theirs,
        target_dir: &restored,
        migrations_dir: &migrations,
        cancel: None,
        on_progress: None,
        io: &RealIo,
    };
    restore_backup(&options, |lock| {
        let script = var("CROSS_SCRIPT");
        let seen = Command::new("node").arg(script).arg("probe-lock").arg(lock.canonical_dir()).status()?;
        assert!(seen.success(), "对方没有认出这把锁");
        let db = Db::open(&lock.canonical_dir().join(DATABASE_FILE))?;
        apply_migrations(&db, &migrations)?;
        let mut record = read_restore_record(lock.canonical_dir()).unwrap();
        record.report.opened = true;
        write_restore_record(lock.canonical_dir(), &record)?;
        Ok(record)
    })
    .unwrap();

    let (metadata, created) = ensure_workspace_metadata(&source).unwrap();
    assert!(!created);
    let db = Db::open(&source.join(DATABASE_FILE)).unwrap();
    let backup_source = BackupSource { db: &db, data_dir: &source, workspace_id: metadata.workspace_id(), quiesce: &|snapshot| snapshot() };
    let options = BackupOptions {
        root: &out.join("backups"),
        kind: BackupKind::Manual,
        app_version: "1.2.3",
        cancel: None,
        skip_unchanged: false,
        on_progress: None,
        io: &RealIo,
    };
    create_backup(&backup_source, &options).unwrap();
}
