//! 备份的生成、列举、核对和保留。备份目录里是 `manifest.json` 和 `data/`。

use super::data_files::{ATTACHMENTS_DIR, DATABASE_FILE, SETTINGS_FILES};
use super::externals::{describe_coverage, json_file};
use super::migrate::{AttachmentRow, DatabaseFacts, inspect_snapshot, measure_workspace};
use super::object_store::resolve_inside;
use super::verified_copy::{
    Cancel, CopyError, FileDigest, assert_free_space, check_cancel, clear_staging_marker, copy_verified, create_staging, hash_file,
    remove_stale_staging, remove_tree, rename_settled,
};
use super::workspace_files::{FileIo, dir_names, lstat_if_present, write_new_file};
use crate::dal::db::Db;
use crate::error::{AppError, Fault, Result};
use crate::js::{self, Value};
use chrono::{DateTime, Datelike, Days, Local, NaiveDate, Utc};
use rusqlite::backup::{Backup, StepResult};
use rusqlite::{Connection, ErrorCode};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

pub use super::externals::{AttachmentProblem, BackupKind, CoverageItem, CoverageStatus, ProblemReason};

pub(super) const BACKUP_MANIFEST_FILE: &str = "manifest.json";
pub(super) const DATA: &str = "data";
const DAILY_KEEP: usize = 7;
const WEEKLY_KEEP: usize = 4;
pub(super) const FORMAT: &str = "learning-workbench-backup";
const VERSION: u8 = 1;
const PARTIAL: &str = ".partial-";

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BackupFile {
    pub path: String,
    #[serde(flatten)]
    pub digest: FileDigest,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ManifestAttachments {
    pub ready: usize,
    pub problems: Vec<AttachmentProblem>,
}

/// 字段次序就是写进清单和计算摘要的次序。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BackupManifest {
    #[serde(skip_deserializing, default = "format_name")]
    pub format: &'static str,
    #[serde(skip_deserializing, default = "format_version")]
    pub version: u8,
    pub id: String,
    pub kind: BackupKind,
    pub created_at: String,
    pub duration_ms: u64,
    pub app_version: String,
    pub workspace_id: String,
    pub database: DatabaseFacts,
    pub attachments: ManifestAttachments,
    pub coverage: Vec<CoverageItem>,
    pub files: Vec<BackupFile>,
}

fn format_name() -> &'static str {
    FORMAT
}

fn format_version() -> u8 {
    VERSION
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum BackupState {
    Ok,
    Damaged,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SummaryDetails {
    pub kind: BackupKind,
    pub created_at: String,
    pub workspace_id: String,
    pub bytes: u64,
    pub attachments: usize,
    pub problems: usize,
    pub coverage: Vec<CoverageItem>,
}

#[derive(Debug, Clone, Serialize)]
pub struct BackupSummary {
    pub id: String,
    pub path: PathBuf,
    pub state: BackupState,
    /// 清单读不出来时没有。
    #[serde(flatten)]
    pub details: Option<SummaryDetails>,
}

#[derive(Debug, Clone, Copy, Serialize)]
pub struct BackupProgress {
    pub done: usize,
    pub total: usize,
}

#[derive(Debug, Serialize)]
#[serde(tag = "status", content = "backup", rename_all = "lowercase")]
pub enum BackupResult {
    Created(BackupSummary),
    Unchanged(BackupSummary),
}

pub struct BackupOptions<'a> {
    pub root: &'a Path,
    pub kind: BackupKind,
    pub app_version: &'a str,
    pub cancel: Cancel<'a>,
    /// 内容与最近一份同类备份一致时不再生成新备份。
    pub skip_unchanged: bool,
    pub on_progress: Option<&'a dyn Fn(BackupProgress)>,
    pub io: &'a dyn FileIo,
}

/// 停写窗口内取得的内容。只有快照步骤能构造它。
pub struct Snapshot {
    at: DateTime<Utc>,
    files: Vec<BackupFile>,
}

/// 在没有并发写入时执行快照。附件删除须从快照开始推迟到整份备份结束。
pub type Quiesce<'a> = dyn Fn(&mut dyn FnMut() -> Result<Snapshot>) -> Result<Snapshot> + 'a;

/// 备份读数据库的途径。只在访问期间占着连接，排队等快照时不占。
pub trait SourceDb {
    fn with_db(&self, task: &mut dyn FnMut(&Db) -> Result<()>) -> Result<()>;
}

impl SourceDb for Db {
    fn with_db(&self, task: &mut dyn FnMut(&Db) -> Result<()>) -> Result<()> {
        task(self)
    }
}

pub struct BackupSource<'a> {
    pub db: &'a dyn SourceDb,
    pub data_dir: &'a Path,
    pub workspace_id: &'a str,
    pub quiesce: &'a Quiesce<'a>,
}

/// 升级前备份失败。错误码沿用原因的错误码。
pub fn upgrade_backup_failed(cause: AppError) -> AppError {
    AppError::workspace(Fault::UpgradeBackup(Box::new(cause)), "升级前备份失败，数据库未升级")
}

pub(super) fn damaged(message: impl Into<String>) -> AppError {
    AppError::workspace(Fault::BackupDamaged, message.into())
}

fn seal(manifest: &BackupManifest) -> String {
    #[derive(Serialize)]
    struct Sealed<'a> {
        digest: String,
        manifest: &'a BackupManifest,
    }
    let digest = format!("{:x}", Sha256::digest(js::to_json(manifest)));
    format!("{}\n", js::to_json_pretty(&Sealed { digest, manifest }))
}

/// 只接受 data 目录内的正斜杠相对路径，避免清单把读写引到备份之外。
fn safe_backup_path(path: &str) -> bool {
    path.strip_prefix(DATA).is_some_and(|rest| rest.starts_with('/'))
        && !path.contains(['\\', ':', '\0'])
        && path.split('/').all(|part| !matches!(part, "" | "." | ".."))
}

/// `Number(value)` 里清单版本可能出现的写法。
fn number_of(value: Option<&Value>) -> f64 {
    match value {
        Some(Value::Number(number)) => *number,
        Some(Value::String(text)) => js::trim(text).parse().unwrap_or(f64::NAN),
        _ => f64::NAN,
    }
}

pub(super) fn read_backup_manifest(dir: &Path) -> Result<BackupManifest> {
    let bytes = match fs::read(dir.join(BACKUP_MANIFEST_FILE)) {
        Ok(bytes) => bytes,
        Err(error) if matches!(error.kind(), ErrorKind::NotFound | ErrorKind::NotADirectory) => {
            return Err(damaged("所选目录不是工作台备份，缺少 manifest.json"));
        }
        Err(error) => return Err(error.into()),
    };
    let sealed = js::parse_json(&String::from_utf8_lossy(&bytes)).ok_or_else(|| damaged("备份清单损坏"))?;
    let manifest = sealed
        .get("manifest")
        .filter(|manifest| manifest.get("format").and_then(Value::as_str) == Some(FORMAT))
        .ok_or_else(|| damaged("备份清单损坏或来自其他程序"))?;
    if number_of(manifest.get("version")) > f64::from(VERSION) {
        return Err(AppError::refused("VERSION_TOO_NEW", "备份由更新版本的程序生成，请先升级程序"));
    }
    let text = js::to_json(manifest);
    let unverified = || damaged("备份清单未通过校验");
    if sealed.get("digest").and_then(Value::as_str) != Some(&format!("{:x}", Sha256::digest(&text))) {
        return Err(unverified());
    }
    let manifest: BackupManifest = serde_json::from_str(&text).map_err(|_| unverified())?;
    let database = format!("{DATA}/{DATABASE_FILE}");
    if !manifest.files.iter().all(|file| safe_backup_path(&file.path)) || !manifest.files.iter().any(|file| file.path == database) {
        return Err(unverified());
    }
    Ok(manifest)
}

fn summary(dir: PathBuf, manifest: BackupManifest, state: BackupState) -> BackupSummary {
    let details = SummaryDetails {
        kind: manifest.kind,
        created_at: manifest.created_at,
        workspace_id: manifest.workspace_id,
        bytes: manifest.files.iter().map(|file| file.digest.size).sum(),
        attachments: manifest.attachments.ready,
        problems: manifest.attachments.problems.len(),
        coverage: manifest.coverage,
    };
    BackupSummary { id: manifest.id, path: dir, state, details: Some(details) }
}

/// `YYYYMMDD-HHMMSS-种类-8 位十六进制`
fn is_backup_name(name: &str) -> bool {
    let digits = |part: &str, length| part.len() == length && part.bytes().all(|byte| byte.is_ascii_digit());
    let mut parts = name.split('-');
    let [Some(day), Some(time), Some(kind), Some(tag), None] = std::array::from_fn(|_| parts.next()) else { return false };
    digits(day, 8)
        && digits(time, 6)
        && matches!(kind, "manual" | "daily" | "upgrade")
        && tag.len() == 8
        && tag.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'))
}

fn inspect_backup(dir: &Path) -> Result<BackupSummary> {
    let manifest = read_backup_manifest(dir)?;
    let mut state = BackupState::Ok;
    for file in &manifest.files {
        let found = lstat_if_present(&dir.join(&file.path))?;
        if !found.is_some_and(|meta| meta.is_file() && meta.len() == file.digest.size) {
            state = BackupState::Damaged;
            break;
        }
    }
    Ok(summary(dir.to_owned(), manifest, state))
}

/// 新的在前。列表只检查清单和文件大小，完整摘要在恢复时逐个核对。
pub fn list_backups(root: &Path) -> Result<Vec<BackupSummary>> {
    let names = match dir_names(root) {
        Ok(names) => names,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(error) => return Err(error.into()),
    };
    let mut found: Vec<BackupSummary> = names
        .into_iter()
        .filter(|name| is_backup_name(name))
        .map(|name| {
            let dir = root.join(&name);
            inspect_backup(&dir).unwrap_or(BackupSummary { id: name, path: dir, state: BackupState::Damaged, details: None })
        })
        .collect();
    // 编号只含数字、短横线和小写字母且版式一致，按字节比较与按语言比较结果相同。
    found.sort_by(|left, right| right.id.cmp(&left.id));
    Ok(found)
}

fn local_stamp(at: DateTime<Utc>) -> String {
    at.with_timezone(&Local).format("%Y%m%d-%H%M%S").to_string()
}

fn backup_name(at: DateTime<Utc>, kind: BackupKind) -> String {
    let mut tag = js::random_uuid();
    tag.truncate(8);
    format!("{}-{}-{tag}", local_stamp(at), kind.name())
}

fn same_content(files: &[BackupFile], previous: &BackupManifest, problems: &[AttachmentProblem]) -> bool {
    let blobs = format!("{DATA}/{ATTACHMENTS_DIR}/");
    let known: BTreeMap<&str, &str> = previous
        .files
        .iter()
        .filter(|file| !file.path.starts_with(&blobs))
        .map(|file| (file.path.as_str(), file.digest.sha256.as_str()))
        .collect();
    problems == previous.attachments.problems
        && known.len() == files.len()
        && files.iter().all(|file| known.get(file.path.as_str()) == Some(&file.digest.sha256.as_str()))
}

pub(super) fn attachment_problem(blobs: &Path, row: &AttachmentRow) -> Option<ProblemReason> {
    let found = resolve_inside(blobs, &row.key).and_then(|path| Ok(lstat_if_present(&path)?));
    match found {
        Err(_) => Some(ProblemReason::Unreadable),
        Ok(Some(meta)) if meta.is_file() => (meta.len() as f64 != row.size).then_some(ProblemReason::SizeMismatch),
        Ok(_) => Some(ProblemReason::Missing),
    }
}

/// SQLite 在线备份。磁盘写满换成与复制文件一致的拒绝。
fn copy_database(source: &Connection, target: &Path) -> Result<()> {
    let copy = || -> rusqlite::Result<()> {
        let mut target = Connection::open(target)?;
        let backup = Backup::new(source, &mut target)?;
        loop {
            match backup.step(4096)? {
                StepResult::Done => return Ok(()),
                StepResult::More => {}
                _ => std::thread::sleep(Duration::from_millis(10)),
            }
        }
    };
    copy().map_err(|error| match error.sqlite_error_code() {
        Some(ErrorCode::DiskFull) => AppError::refused("ENOSPC", "目标磁盘空间不足"),
        _ => error.into(),
    })
}

/// 正在暂存目录里拼装的一份备份。
struct Draft<'a> {
    source: &'a BackupSource<'a>,
    options: &'a BackupOptions<'a>,
    staging: PathBuf,
    data: PathBuf,
}

impl Draft<'_> {
    fn record(&self, files: &mut Vec<BackupFile>, path: &str, digest: FileDigest) -> Result<()> {
        files.push(BackupFile { path: format!("{DATA}/{path}"), digest });
        self.options.io.after_file(path)
    }

    /// 数据库和小配置文件在同一个停写窗口内取得，附件随后逐个复制。
    fn snapshot(&self) -> Result<Snapshot> {
        let cancel = self.options.cancel;
        check_cancel(cancel)?;
        let mut snapshot = Snapshot { at: Utc::now(), files: Vec::new() };
        self.source.db.with_db(&mut |db| db.with(|conn| copy_database(conn, &self.data.join(DATABASE_FILE))))?;
        for name in SETTINGS_FILES {
            let path = self.source.data_dir.join(name);
            if lstat_if_present(&path)?.is_some_and(|meta| meta.is_file()) {
                let digest = copy_verified(&path, &self.data.join(name), cancel)?;
                self.record(&mut snapshot.files, name, digest)?;
            }
        }
        Ok(snapshot)
    }

    fn copy_attachments(
        &self,
        attachments: &[AttachmentRow],
        problems: &mut Vec<AttachmentProblem>,
        files: &mut Vec<BackupFile>,
    ) -> Result<()> {
        let blobs = self.source.data_dir.join(ATTACHMENTS_DIR);
        let copies = self.data.join(ATTACHMENTS_DIR);
        let total = attachments.len();
        let report = |done| {
            if let Some(progress) = self.options.on_progress {
                progress(BackupProgress { done, total });
            }
        };
        report(0);
        for (done, row) in attachments.iter().enumerate() {
            check_cancel(self.options.cancel)?;
            let known = problems.iter().find(|problem| problem.id == row.id).map(|problem| problem.reason);
            if matches!(known, None | Some(ProblemReason::SizeMismatch)) {
                let target = resolve_inside(&copies, &row.key)?;
                match copy_verified(&resolve_inside(&blobs, &row.key)?, &target, self.options.cancel) {
                    Ok(digest) => self.record(files, &format!("{ATTACHMENTS_DIR}/{}", row.key), digest)?,
                    Err(CopyError::Other(error)) => return Err(error),
                    Err(CopyError::Source(_)) => {
                        remove_tree(&target)?;
                        if known.is_none() {
                            problems.push(AttachmentProblem {
                                id: row.id.clone(),
                                name: row.name.clone(),
                                reason: ProblemReason::Unreadable,
                            });
                        }
                    }
                }
            }
            report(done + 1);
        }
        Ok(())
    }

    fn build(&self, root: &Path, attachment_bytes: u64, started: Instant) -> Result<BackupResult> {
        let BackupOptions { kind, cancel, .. } = *self.options;
        fs::create_dir(&self.data)?;
        let database = self.data.join(DATABASE_FILE);
        let Snapshot { at, mut files } = (self.source.quiesce)(&mut || self.snapshot())?;
        self.record(&mut files, DATABASE_FILE, hash_file(&database, cancel)?)?;

        let (facts, attachments) = inspect_snapshot(&database)?;
        let blobs = self.source.data_dir.join(ATTACHMENTS_DIR);
        let mut problems: Vec<AttachmentProblem> = attachments
            .iter()
            .filter_map(|row| {
                let reason = attachment_problem(&blobs, row)?;
                Some(AttachmentProblem { id: row.id.clone(), name: row.name.clone(), reason })
            })
            .collect();

        if self.options.skip_unchanged {
            let latest = list_backups(root)?.into_iter().find(|item| {
                item.state == BackupState::Ok
                    && item.details.as_ref().is_some_and(|details| {
                        details.workspace_id == self.source.workspace_id
                            && (kind != BackupKind::Upgrade || details.kind == BackupKind::Upgrade)
                    })
            });
            if let Some(latest) = latest
                && same_content(&files, &read_backup_manifest(&latest.path)?, &problems)
            {
                if kind == BackupKind::Upgrade {
                    verify_backup(&latest.path, cancel)?;
                }
                remove_tree(&self.staging)?;
                return Ok(BackupResult::Unchanged(latest));
            }
        }

        assert_free_space(self.options.io, root, attachment_bytes)?;
        self.copy_attachments(&attachments, &mut problems, &mut files)?;

        let coverage = describe_coverage(&self.data, attachments.len(), &problems)?;
        let manifest = BackupManifest {
            format: FORMAT,
            version: VERSION,
            id: backup_name(at, kind),
            kind,
            created_at: js::iso_time(at.timestamp_millis()),
            duration_ms: started.elapsed().as_millis() as u64,
            app_version: self.options.app_version.to_owned(),
            workspace_id: self.source.workspace_id.to_owned(),
            database: facts,
            attachments: ManifestAttachments { ready: attachments.len(), problems },
            coverage,
            files,
        };
        write_new_file(&self.staging.join(BACKUP_MANIFEST_FILE), seal(&manifest).as_bytes())?;
        check_cancel(cancel)?;
        let target = root.join(&manifest.id);
        rename_settled(&self.staging, &target)?;
        // 标记删不掉不影响备份本身。
        let _ = clear_staging_marker(&target);
        Ok(BackupResult::Created(summary(target, manifest, BackupState::Ok)))
    }
}

pub fn create_backup(source: &BackupSource<'_>, options: &BackupOptions<'_>) -> Result<BackupResult> {
    let started = Instant::now();
    fs::create_dir_all(options.root)?;
    let root = super::paths::real_path(options.root)?;
    remove_stale_staging(&root, PARTIAL, source.workspace_id)?;

    let (mut database_bytes, mut attachment_bytes) = (0, 0);
    source.db.with_db(&mut |db| {
        (database_bytes, attachment_bytes) = db.with(measure_workspace)?;
        Ok(())
    })?;
    assert_free_space(options.io, &root, database_bytes)?;

    let staging = create_staging(&root, PARTIAL, source.workspace_id)?;
    let data = staging.join(DATA);
    let draft = Draft { source, options, staging, data };
    draft.build(&root, attachment_bytes, started).inspect_err(|_| {
        let _ = remove_tree(&draft.staging);
    })
}

/// 逐个核对清单里的文件。
pub fn verify_backup(dir: &Path, cancel: Cancel<'_>) -> Result<BackupManifest> {
    let manifest = read_backup_manifest(dir)?;
    for file in &manifest.files {
        let path = dir.join(&file.path);
        if !lstat_if_present(&path)?.is_some_and(|meta| meta.is_file()) {
            return Err(damaged(format!("备份缺少文件：{}", file.path)));
        }
        if hash_file(&path, cancel)? != file.digest {
            return Err(damaged(format!("备份文件损坏：{}", file.path)));
        }
    }
    Ok(manifest)
}

/// 本地日期。时间读不出来时为 None。
fn local_day(ms: Option<i64>) -> Option<NaiveDate> {
    Some(DateTime::from_timestamp_millis(ms?)?.with_timezone(&Local).date_naive())
}

fn week_start(day: NaiveDate) -> Option<NaiveDate> {
    day.checked_sub_days(Days::new(u64::from(day.weekday().num_days_from_monday())))
}

fn daily_of<'a>(backups: &'a [BackupSummary], workspace_id: &str) -> impl Iterator<Item = (&'a BackupSummary, &'a SummaryDetails)> {
    backups.iter().filter_map(move |item| {
        let details = item.details.as_ref()?;
        let daily = item.state == BackupState::Ok && details.kind == BackupKind::Daily && details.workspace_id == workspace_id;
        daily.then_some((item, details))
    })
}

/// 每日备份保留最近 7 天，另保留最近 4 周中每周最新的一份。手动和升级前备份不在清理范围。
pub fn expired_daily_backups<'a>(backups: &'a [BackupSummary], workspace_id: &str) -> Vec<&'a BackupSummary> {
    let mut daily: Vec<_> = daily_of(backups, workspace_id).collect();
    daily.sort_by(|(_, left), (_, right)| right.created_at.cmp(&left.created_at));
    let mut keep = HashSet::new();
    let mut newest_per = |group: &dyn Fn(NaiveDate) -> Option<NaiveDate>, limit| {
        let mut seen = HashSet::new();
        for (item, details) in &daily {
            let key = local_day(js::date_parse(&details.created_at)).and_then(group);
            if seen.contains(&key) {
                continue;
            }
            if seen.len() == limit {
                break;
            }
            seen.insert(key);
            keep.insert(item.id.as_str());
        }
    };
    newest_per(&Some, DAILY_KEEP);
    newest_per(&week_start, WEEKLY_KEEP);
    daily.into_iter().map(|(item, _)| item).filter(|item| !keep.contains(item.id.as_str())).collect()
}

/// 删除过期的每日备份，返回它们的编号。
pub fn prune_daily_backups(root: &Path, workspace_id: &str) -> Result<Vec<String>> {
    let backups = list_backups(root)?;
    let mut removed = Vec::new();
    for item in expired_daily_backups(&backups, workspace_id) {
        // 先改名再删除，中断后不会留下看似可用的残缺备份。
        let trash = create_staging(root, PARTIAL, workspace_id)?;
        rename_settled(&item.path, &trash.join("expired"))?;
        remove_tree(&trash)?;
        removed.push(item.id.clone());
    }
    Ok(removed)
}

pub fn has_daily_backup_on(backups: &[BackupSummary], workspace_id: &str, now_ms: i64) -> bool {
    daily_of(backups, workspace_id).any(|(_, details)| local_day(js::date_parse(&details.created_at)) == local_day(Some(now_ms)))
}

/// 备份的 data 目录可供旧程序手动复制，直接打开会改动备份，因此当前程序拒绝。
pub fn is_backup_data(dir: &Path) -> bool {
    let sealed = json_file(&dir.parent().unwrap_or(dir).join(BACKUP_MANIFEST_FILE));
    sealed.as_ref().and_then(|sealed| sealed.get("manifest")?.get("format")?.as_str()) == Some(FORMAT)
}
