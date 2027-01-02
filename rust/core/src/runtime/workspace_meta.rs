//! 工作区元数据和目录归属判断。

use super::data_files::{DATABASE_FILE, DEFAULT_MIRROR_DIR, WORKSPACE_META_FILE};
use super::workspace_files::{MIRROR_MANIFEST_FILE, RealIo, dir_names, lstat_if_present, write_atomic};
use super::workspace_lock::WORKSPACE_LOCK_FILE;
use crate::error::{AppError, Fault, Result};
use crate::js::{self, Object, Value};
use std::fs;
use std::io::ErrorKind;
use std::path::Path;

const WORKSPACE_META_VERSION: f64 = 1.0;
const APP_NAME: &str = "learning-workbench";
const IGNORED: [&str; 4] = [".DS_Store", "Thumbs.db", "desktop.ini", WORKSPACE_LOCK_FILE];

/// 校验过的元数据。保留原对象，改写时不丢不认识的字段。
#[derive(Debug, Clone, PartialEq)]
pub struct WorkspaceMetadata(Object);

impl WorkspaceMetadata {
    fn text(&self, key: &str) -> Option<&str> {
        self.0.get(key).and_then(Value::as_str)
    }

    pub fn workspace_id(&self) -> &str {
        self.text("workspaceId").unwrap_or_default()
    }

    pub fn mirror_dir(&self) -> Option<&str> {
        self.text("mirrorDir")
    }

    pub fn fields(&self) -> &Object {
        &self.0
    }

    /// 文件里的写法。
    pub(super) fn file_text(&self) -> String {
        format!("{}\n", js::to_json_pretty(&self.0))
    }

    fn parse(value: Value) -> MetaState {
        let Value::Object(fields) = value else { return MetaState::Corrupt };
        let text = |key| fields.get(key).and_then(Value::as_str);
        if text("appName") != Some(APP_NAME) {
            return MetaState::Corrupt;
        }
        let version = fields.get("version").and_then(Value::as_f64);
        if let Some(found) = version.filter(|found| found.fract() == 0.0 && *found > WORKSPACE_META_VERSION) {
            return MetaState::TooNew(found);
        }
        let valid = version == Some(WORKSPACE_META_VERSION)
            && text("workspaceId").is_some_and(|id| !js::trim(id).is_empty())
            && text("createdAt").is_some_and(|at| js::date_parse(at).is_some())
            && fields.get("mirrorDir").is_none_or(|dir| dir.as_str().is_some_and(is_valid_mirror_dir_name));
        if valid { MetaState::Valid(Self(fields)) } else { MetaState::Corrupt }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum MetaState {
    Missing,
    Valid(WorkspaceMetadata),
    Corrupt,
    TooNew(f64),
}

impl MetaState {
    /// 太新或损坏时拒绝。
    fn checked(self) -> Result<Option<WorkspaceMetadata>> {
        match self {
            Self::Missing => Ok(None),
            Self::Valid(metadata) => Ok(Some(metadata)),
            Self::Corrupt => Err(AppError::internal("工作区元数据损坏或来自其他应用，已保留原文件")),
            Self::TooNew(found) => Err(too_new(found)),
        }
    }
}

pub fn too_new(found: f64) -> AppError {
    let message = format!("工作区格式版本高于当前程序支持的版本：{}", js::number_to_string(found));
    AppError::workspace(Fault::WorkspaceTooNew { found }, message)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum DirectoryOwnership {
    Empty,
    Workbench,
    StrangerNonEmpty,
}

#[derive(Debug)]
pub struct WorkspaceInspection {
    pub ownership: DirectoryOwnership,
    pub meta: MetaState,
    pub existing_entries: Vec<String>,
    pub has_mirror_dir: bool,
    pub has_mirror_manifest: bool,
}

/// 单个路径段，在各系统上都能当目录名。
pub fn is_valid_mirror_dir_name(name: &str) -> bool {
    let forbidden = |c: char| matches!(c, '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*') || c.is_control();
    !name.is_empty()
        && js::trim(name) == name
        && !name.starts_with('.')
        && !name.ends_with('.')
        && !name.contains("..")
        && !name.contains(forbidden)
        && !is_reserved_name(name)
}

/// Windows 设备名，带扩展名的也算。
fn is_reserved_name(name: &str) -> bool {
    let stem = name.split('.').next().unwrap_or(name).trim_end_matches(' ').to_ascii_lowercase();
    matches!(stem.as_str(), "con" | "prn" | "aux" | "nul")
        || stem
            .strip_prefix("com")
            .or_else(|| stem.strip_prefix("lpt"))
            .is_some_and(|port| matches!(port, "1" | "2" | "3" | "4" | "5" | "6" | "7" | "8" | "9" | "¹" | "²" | "³"))
}

fn read_metadata(path: &Path) -> Result<MetaState> {
    let Some(entry) = lstat_if_present(path)? else { return Ok(MetaState::Missing) };
    if !entry.is_file() {
        return Ok(MetaState::Corrupt);
    }
    match fs::read(path) {
        // 开头的 BOM 保留下来，按格式错误处理。
        Ok(bytes) => Ok(js::parse_json(&String::from_utf8_lossy(&bytes)).map_or(MetaState::Corrupt, WorkspaceMetadata::parse)),
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(MetaState::Missing),
        Err(error) => Err(error.into()),
    }
}

pub fn inspect_workspace_directory(data_dir: &Path) -> Result<WorkspaceInspection> {
    let mut existing_entries = match dir_names(data_dir) {
        Ok(names) => names,
        Err(error) if error.kind() == ErrorKind::NotFound => Vec::new(),
        Err(error) => return Err(error.into()),
    };
    let stale_lock = format!("{WORKSPACE_LOCK_FILE}.stale.");
    existing_entries.retain(|name| !IGNORED.contains(&name.as_str()) && !name.starts_with(&stale_lock));
    let meta = read_metadata(&data_dir.join(WORKSPACE_META_FILE))?;
    let mirror_dir = match &meta {
        MetaState::Valid(metadata) => metadata.mirror_dir(),
        _ => None,
    };
    let root = data_dir.join(mirror_dir.unwrap_or(DEFAULT_MIRROR_DIR));
    let has_mirror_dir = lstat_if_present(&root)?.is_some_and(|entry| entry.is_dir());
    let has_mirror_manifest = has_mirror_dir && lstat_if_present(&root.join(MIRROR_MANIFEST_FILE))?.is_some_and(|entry| entry.is_file());
    let recognized =
        matches!(meta, MetaState::Valid(_) | MetaState::TooNew(_)) || existing_entries.iter().any(|name| name == DATABASE_FILE);
    let ownership = match (recognized, existing_entries.is_empty()) {
        (true, _) => DirectoryOwnership::Workbench,
        (false, true) => DirectoryOwnership::Empty,
        (false, false) => DirectoryOwnership::StrangerNonEmpty,
    };
    Ok(WorkspaceInspection { ownership, meta, existing_entries, has_mirror_dir, has_mirror_manifest })
}

/// 读出元数据，没有就建一份。第二项表示本次新建。
pub fn ensure_workspace_metadata(data_dir: &Path) -> Result<(WorkspaceMetadata, bool)> {
    if let Some(existing) = inspect_workspace_directory(data_dir)?.meta.checked()? {
        return Ok((existing, false));
    }
    fs::create_dir_all(data_dir)?;
    let path = data_dir.join(WORKSPACE_META_FILE);
    let metadata = WorkspaceMetadata(Object::from_iter([
        ("version", Value::from(WORKSPACE_META_VERSION)),
        ("appName", APP_NAME.into()),
        ("workspaceId", js::random_uuid().into()),
        ("createdAt", js::iso_time(js::now_ms()).into()),
    ]));
    if write_atomic(&RealIo, &path, metadata.file_text().as_bytes(), None)? {
        return Ok((metadata, true));
    }
    let winner = read_metadata(&path)?.checked()?;
    winner.map(|winner| (winner, false)).ok_or_else(|| AppError::internal("工作区元数据在创建期间发生变化"))
}

pub fn set_workspace_mirror_dir(data_dir: &Path, mirror_dir: &str) -> Result<WorkspaceMetadata> {
    if !is_valid_mirror_dir_name(mirror_dir) {
        return Err(AppError::internal("镜像目录名无效"));
    }
    let (metadata, _) = ensure_workspace_metadata(data_dir)?;
    if metadata.mirror_dir() == Some(mirror_dir) {
        return Ok(metadata);
    }
    let path = data_dir.join(WORKSPACE_META_FILE);
    let mut updated = metadata.clone();
    updated.0.set("mirrorDir", mirror_dir);
    let mut unchanged = || Ok(read_metadata(&path)?.checked()?.is_some_and(|current| js::to_json(&current.0) == js::to_json(&metadata.0)));
    if !write_atomic(&RealIo, &path, updated.file_text().as_bytes(), Some(&mut unchanged))? {
        return Err(AppError::internal("工作区元数据已变更，请重试"));
    }
    Ok(updated)
}
