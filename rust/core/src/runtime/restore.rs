//! 把备份恢复到空目录。文件就位、试打开和失败回滚共用同一把目标锁。

use super::backup::{BackupFile, BackupManifest, BackupProgress, DATA, attachment_problem, damaged, read_backup_manifest};
use super::data_files::{
    ATTACHMENTS_DIR, DATABASE_FILE, DEFAULT_MIRROR_DIR, RESTORE_RECORD_FILE, RESTORE_REPORT_FILE, WORKSPACE_META_FILE,
};
use super::externals::{AttachmentCheck, RestoreRecord, RestoreReport, RestoredFrom, TableRows, read_externals, write_restore_record};
use super::migrate::{inspect_snapshot, list_migration_files};
use super::paths::{is_inside, real_path};
use super::verified_copy::{
    Cancel, CopyError, assert_free_space, check_cancel, copy_verified, create_staging, remove_stale_staging, remove_tree, rename_settled,
};
use super::workspace_files::{FileIo, lstat_if_present, replace_file};
use super::workspace_lock::{Acquire, WorkspaceLock, acquire_workspace_lock};
use super::workspace_meta::{MetaState, inspect_workspace_directory};
use crate::error::{AppError, Fault, Result};
use crate::js::{self, Value};
use std::fs;
use std::path::{Path, PathBuf};
use std::time::Instant;

const RESTORE_STAGING: &str = ".workbench-restore-";
const RESTORE_OWNER: &str = "restore";

pub struct RestoreOptions<'a> {
    pub backup_dir: &'a Path,
    pub target_dir: &'a Path,
    pub migrations_dir: &'a Path,
    pub cancel: Cancel<'a>,
    pub on_progress: Option<&'a dyn Fn(BackupProgress)>,
    pub io: &'a dyn FileIo,
}

/// `try_open` 在文件就位后、仍持有目标锁时实际打开一次；失败时清除本次放入目标的内容。
pub fn restore_backup(
    options: &RestoreOptions<'_>,
    try_open: impl FnOnce(&WorkspaceLock) -> Result<RestoreRecord>,
) -> Result<RestoreRecord> {
    let started = Instant::now();
    let backup_dir = real_path(options.backup_dir)?;
    let manifest = read_backup_manifest(&backup_dir)?;
    let known = list_migration_files(options.migrations_dir)?;
    let unknown_migrations: Vec<String> = manifest.database.migrations.iter().filter(|name| !known.contains(name)).cloned().collect();
    if !unknown_migrations.is_empty() {
        let fault = Fault::SchemaTooNew { unknown_migrations, user_version: None };
        return Err(AppError::workspace(fault, "备份包含当前程序不识别的数据库版本"));
    }

    let target_dir = real_path(options.target_dir)?;
    if is_inside(&backup_dir, &target_dir) {
        return Err(AppError::refused("INVALID_TARGET", "不能恢复到备份目录内部"));
    }
    let Acquire::Acquired(lock) = acquire_workspace_lock(&target_dir, None)? else {
        return Err(AppError::refused("LOCKED", "目标目录正在被另一实例使用"));
    };
    let mut restore = Restore { options, backup_dir, target_dir, manifest, staging: None, placed: Vec::new() };
    let outcome = match restore.place_files(started) {
        Ok(()) => try_open(&lock).inspect_err(|_| {
            let _ = discard_restored(&restore.target_dir);
        }),
        Err(error) => {
            for path in restore.placed.iter().rev() {
                let _ = remove_tree(path);
            }
            Err(error)
        }
    };
    if outcome.is_err()
        && let Some(staging) = &restore.staging
    {
        let _ = remove_tree(staging);
    }
    lock.release().and(outcome)
}

/// 目标目录在恢复前必须为空，因此可以安全清除本次恢复放入的条目。
fn discard_restored(target_dir: &Path) -> Result<()> {
    let meta = inspect_workspace_directory(target_dir)?.meta;
    let mirror = match &meta {
        MetaState::Valid(metadata) => metadata.mirror_dir(),
        _ => None,
    };
    let wal = format!("{DATABASE_FILE}-wal");
    let shm = format!("{DATABASE_FILE}-shm");
    let names = [DATABASE_FILE, &wal, &shm, ATTACHMENTS_DIR, WORKSPACE_META_FILE, RESTORE_RECORD_FILE, RESTORE_REPORT_FILE];
    for name in names.into_iter().chain([mirror.unwrap_or(DEFAULT_MIRROR_DIR)]) {
        remove_tree(&target_dir.join(name))?;
    }
    Ok(())
}

struct Restore<'a> {
    options: &'a RestoreOptions<'a>,
    backup_dir: PathBuf,
    target_dir: PathBuf,
    manifest: BackupManifest,
    staging: Option<PathBuf>,
    /// 已经放进目标目录的条目，失败时撤走。
    placed: Vec<PathBuf>,
}

impl Restore<'_> {
    fn copy_files(&self, staging: &Path) -> Result<()> {
        let total = self.manifest.files.len();
        let report = |done| {
            if let Some(progress) = self.options.on_progress {
                progress(BackupProgress { done, total });
            }
        };
        report(0);
        for (done, BackupFile { path, digest }) in self.manifest.files.iter().enumerate() {
            check_cancel(self.options.cancel)?;
            let copied = match copy_verified(&self.backup_dir.join(path), &staging.join(path), self.options.cancel) {
                Ok(copied) => copied,
                Err(CopyError::Source(_)) => return Err(damaged(format!("备份文件缺失或无法读取：{path}"))),
                Err(CopyError::Other(error)) => return Err(error),
            };
            if copied != *digest {
                return Err(damaged(format!("备份文件损坏：{path}")));
            }
            self.options.io.after_file(path)?;
            report(done + 1);
        }
        Ok(())
    }

    /// 核对恢复出的数据库和附件，返回要写进目标目录的恢复记录。
    fn check(&self, data: &Path, bytes: u64, started: Instant) -> Result<RestoreRecord> {
        let manifest = &self.manifest;
        let (facts, attachments) = inspect_snapshot(&data.join(DATABASE_FILE))?;
        if js::to_json(&facts) != js::to_json(&manifest.database) {
            return Err(damaged("恢复后的记录与备份清单不一致"));
        }
        let problems = &manifest.attachments.problems;
        let mut checked = 0;
        for row in attachments.iter().filter(|row| !problems.iter().any(|problem| problem.id == row.id)) {
            if attachment_problem(&data.join(ATTACHMENTS_DIR), row).is_some() {
                return Err(damaged(format!("恢复后缺少附件：{}", row.name)));
            }
            checked += 1;
        }

        let pending = read_externals(data)?.pending;
        let report = RestoreReport {
            restored_at: js::iso_time(js::now_ms()),
            duration_ms: started.elapsed().as_millis() as u64,
            target_dir: self.target_dir.clone(),
            backup: RestoredFrom {
                id: manifest.id.clone(),
                kind: manifest.kind,
                created_at: manifest.created_at.clone(),
                app_version: manifest.app_version.clone(),
                workspace_id: manifest.workspace_id.clone(),
            },
            files: manifest.files.len(),
            bytes,
            tables: facts.counts.into_iter().map(|(name, rows)| TableRows { name, rows }).collect(),
            foreign_key_issues: facts.foreign_key_issues,
            attachments: AttachmentCheck { checked, problems: problems.clone() },
            coverage: manifest.coverage.clone(),
            opened: false,
        };
        Ok(RestoreRecord { version: 1, report, pending })
    }

    fn place(&mut self, name: &str, from: &Path) -> Result<()> {
        let target = self.target_dir.join(name);
        if lstat_if_present(&target)?.is_some() {
            return Err(AppError::refused("EEXIST", "目标目录在恢复期间出现了其他文件"));
        }
        rename_settled(from, &target)?;
        self.placed.push(target);
        Ok(())
    }

    fn place_files(&mut self, started: Instant) -> Result<()> {
        remove_stale_staging(&self.target_dir, RESTORE_STAGING, RESTORE_OWNER)?;
        if !inspect_workspace_directory(&self.target_dir)?.existing_entries.is_empty() {
            return Err(AppError::refused("INVALID_TARGET", "请选择空目录，恢复不会覆盖已有文件"));
        }
        let bytes = self.manifest.files.iter().map(|file| file.digest.size).sum();
        assert_free_space(self.options.io, &self.target_dir, bytes)?;
        let staging = create_staging(&self.target_dir, RESTORE_STAGING, RESTORE_OWNER)?;
        self.staging = Some(staging.clone());
        self.copy_files(&staging)?;

        let data = staging.join(DATA);
        let record = self.check(&data, bytes, started)?;

        // 恢复出的副本使用新的工作区编号，后续自动备份和保留策略不会与原库混在一起。
        let mut metadata = js::Object::from_iter([
            ("version", Value::from(1.0)),
            ("appName", "learning-workbench".into()),
            ("createdAt", js::iso_time(js::now_ms()).into()),
        ]);
        if let MetaState::Valid(original) = inspect_workspace_directory(&data)?.meta {
            for (key, value) in original.fields().iter() {
                metadata.set(key, value.clone());
            }
        }
        metadata.set("workspaceId", js::random_uuid());

        let ready = staging.join("ready");
        fs::create_dir(&ready)?;
        write_restore_record(&ready, &record)?;
        replace_file(&ready.join(WORKSPACE_META_FILE), format!("{}\n", js::to_json_pretty(&metadata)).as_bytes())?;
        if lstat_if_present(&data.join(ATTACHMENTS_DIR))?.is_some() {
            self.place(ATTACHMENTS_DIR, &data.join(ATTACHMENTS_DIR))?;
        }
        for name in [RESTORE_RECORD_FILE, RESTORE_REPORT_FILE, WORKSPACE_META_FILE] {
            self.place(name, &ready.join(name))?;
        }
        check_cancel(self.options.cancel)?;
        // 数据库最后就位，中断时目标目录不会被当成可用工作区。
        self.place(DATABASE_FILE, &data.join(DATABASE_FILE))?;
        remove_tree(&staging)?;
        Ok(())
    }
}

#[cfg(unix)]
fn volume_of(path: &Path) -> std::io::Result<u64> {
    Ok(std::os::unix::fs::MetadataExt::dev(&fs::symlink_metadata(path)?))
}

#[cfg(windows)]
fn volume_of(path: &Path) -> std::io::Result<u64> {
    let handle = winapi_util::Handle::from_path_any(path)?;
    Ok(winapi_util::file::information(&handle)?.volume_serial_number())
}

/// 两个目录是否在同一个卷上。查不出来时为 None。
pub fn same_volume(left: &Path, right: &Path) -> Option<bool> {
    let volume = |path: &Path| volume_of(&real_path(path)?);
    Some(volume(left).ok()? == volume(right).ok()?)
}
