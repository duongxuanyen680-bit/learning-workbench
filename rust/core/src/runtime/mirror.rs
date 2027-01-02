//! 只读镜像：把笔记和表格导出成目录里的文件。只改清单里登记过、内容没被外部改动的文件。

use super::data_files::DEFAULT_MIRROR_DIR;
use super::object_store::ObjectStore;
use super::workspace_files::{FileIo, MIRROR_MANIFEST_FILE, RealIo, dir_names, lstat_if_present, write_atomic};
use super::workspace_meta::is_valid_mirror_dir_name;
use crate::dal::User;
use crate::dal::database_csv::database_csv;
use crate::dal::database_table::all_rows;
use crate::dal::databases::{list_visible_databases, property_rows};
use crate::dal::db::Db;
use crate::dal::markdown::page_markdown;
use crate::dal::pages::list_page_tree;
use crate::dal::paging::CursorPage;
use crate::error::{AppError, Result, io_code};
use crate::http::ListQuery;
use crate::js::{self, Value};
use indexmap::{IndexMap, IndexSet};
use parking_lot::{Condvar, Mutex};
use serde::de::IntoDeserializer;
use serde::de::value::{Error as NameError, StrDeserializer};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::VecDeque;
use std::fs;
use std::io::{self, ErrorKind};
use std::panic::{AssertUnwindSafe, catch_unwind};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::thread::JoinHandle;
use std::time::{Duration, Instant};

const MANIFEST_VERSION: u8 = 1;
const PAGE_SIZE: u32 = 50;
const TEMP_PREFIX: &str = ".tmp-";
const LEGACY_PREVIEW_LIMIT: usize = 200;
const README_TEXT: &str = "# 工作台只读镜像

此目录由本地工作台自动生成并维护，仅供外部工具只读检索，在此处编辑的文件会被保留并报告冲突，不会写回工作台。

## 目录结构

- `index.json`：页面、数据库及数据库行标题与相对路径映射，外部工具可按标题查找对应文件。
- `pages/<pageId>.md`：普通笔记页面的 Markdown 正文（UTF-8，无 BOM）。
- `databases/<databaseId>.csv`：数据库的表格快照（UTF-8，无 BOM）。
- `databases/<databaseId>/rows/<rowId>.md`：数据库每一行对应页面的 Markdown 正文（UTF-8，无 BOM）。
";

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConflictReason {
    UnmanagedExisting,
    ExternallyModified,
    PathTypeConflict,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorConflict {
    pub relative_path: String,
    pub reason: ConflictReason,
    pub action: &'static str,
    pub detail: &'static str,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum LegacyState {
    Same,
    Different,
    Extra,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LegacyPreviewItem {
    pub relative_path: String,
    pub status: LegacyState,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MirrorStatus {
    pub mirror_dir_name: String,
    pub root_path: PathBuf,
    pub last_synced_at: Option<String>,
    pub last_error: Option<String>,
    pub error_code: Option<&'static str>,
    pub body_pending: bool,
    pub conflicts: Vec<MirrorConflict>,
    pub legacy_detected: bool,
    pub legacy_preview: Vec<LegacyPreviewItem>,
    pub written_count: usize,
    pub skipped_count: usize,
    pub removed_count: usize,
}

impl MirrorStatus {
    fn empty(mirror_dir_name: &str, root_path: &Path) -> Self {
        Self {
            mirror_dir_name: mirror_dir_name.to_owned(),
            root_path: root_path.to_owned(),
            last_synced_at: None,
            last_error: None,
            error_code: None,
            body_pending: false,
            conflicts: Vec::new(),
            legacy_detected: false,
            legacy_preview: Vec::new(),
            written_count: 0,
            skipped_count: 0,
            removed_count: 0,
        }
    }

    fn conflict(&mut self, relative_path: &str, reason: ConflictReason) {
        let detail = match reason {
            ConflictReason::UnmanagedExisting => "文件或目录不在镜像清单中",
            ConflictReason::ExternallyModified => "文件内容与上次导出记录不符",
            ConflictReason::PathTypeConflict => "路径类型不符或包含链接",
        };
        self.conflicts.push(MirrorConflict { relative_path: relative_path.to_owned(), reason, action: "preserved", detail });
    }

    fn failure(&mut self, error: &AppError, fallback: &str) {
        let known = error.code().and_then(|code| {
            let message = match code {
                "ENOSPC" => "磁盘空间不足",
                "EDQUOT" => "磁盘配额不足",
                "EROFS" => "磁盘只读",
                "EPERM" => "文件被占用或无权替换",
                "EBUSY" => "文件正在使用中",
                "EACCES" => "没有写入权限或文件被占用",
                "ENODEV" => "磁盘已离线",
                "ENOENT" => "目录或文件已移走",
                "EIO" => "磁盘读写失败",
                _ => return None,
            };
            Some((code, message))
        });
        let (code, message) = known.unwrap_or(("MIRROR_FAILED", fallback));
        self.error_code = Some(code);
        self.last_error = Some(message.to_owned());
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum FileKind {
    Page,
    DatabaseCsv,
    DatabaseRow,
    Index,
    Readme,
}

#[derive(Debug, Clone, Serialize)]
struct Recorded {
    sha256: String,
    size: u64,
    kind: FileKind,
}

#[derive(Debug, Clone)]
struct MirroredFile {
    record: Recorded,
    /// 清单里读到的原样记录。没有重写过的条目照原样写回，未知键和键的次序都保留。
    read: Option<Value>,
}

/// 只比内容，未知键不算变化。
impl PartialEq for MirroredFile {
    fn eq(&self, other: &Self) -> bool {
        let (a, b) = (&self.record, &other.record);
        (&a.sha256, a.size, a.kind) == (&b.sha256, b.size, b.kind)
    }
}

impl Serialize for MirroredFile {
    fn serialize<S: serde::Serializer>(&self, serializer: S) -> std::result::Result<S::Ok, S::Error> {
        match &self.read {
            Some(value) => value.serialize(serializer),
            None => self.record.serialize(serializer),
        }
    }
}

/// 清单里的文件，次序就是写进清单的次序。
type Managed = IndexMap<String, MirroredFile>;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Manifest<'a> {
    version: u8,
    workspace_id: Option<&'a str>,
    updated_at: String,
    files: &'a Managed,
}

struct PreviousManifest {
    workspace_id: Option<String>,
    files: Managed,
}

fn sha256_of(bytes: &[u8]) -> String {
    format!("{:x}", Sha256::digest(bytes))
}

fn matches_layout(relative: &str, kind: FileKind) -> bool {
    let parts: Vec<&str> = relative.split('/').collect();
    parts.iter().all(|part| is_valid_mirror_dir_name(part))
        && match (kind, parts.as_slice()) {
            (FileKind::Index, _) => relative == "index.json",
            (FileKind::Readme, _) => relative == "README.md",
            (FileKind::Page, ["pages", name]) => name.ends_with(".md"),
            (FileKind::DatabaseCsv, ["databases", name]) => name.ends_with(".csv"),
            (FileKind::DatabaseRow, ["databases", _, "rows", name]) => name.ends_with(".md"),
            _ => false,
        }
}

/// 这一轮应当存在的全部文件。
#[derive(Default)]
pub struct MirrorContent(IndexMap<String, (String, MirroredFile)>);

impl MirrorContent {
    pub fn add(&mut self, path: impl Into<String>, text: impl Into<String>, kind: FileKind) -> Result<()> {
        let (path, text) = (path.into(), text.into());
        if !matches_layout(&path, kind) {
            return Err(AppError::internal(format!("镜像文件路径无效：{path}")));
        }
        let meta = MirroredFile { record: Recorded { sha256: sha256_of(text.as_bytes()), size: text.len() as u64, kind }, read: None };
        self.0.insert(path, (text, meta));
        Ok(())
    }
}

/// 每一轮导出时取一次内容。
pub type Collect = Box<dyn FnMut() -> Result<MirrorContent> + Send>;

#[derive(Serialize)]
struct IndexPage {
    id: String,
    title: String,
    path: String,
}

#[derive(Serialize)]
struct IndexDatabase {
    id: String,
    title: String,
    csv: String,
    rows: Vec<IndexPage>,
}

#[derive(Serialize, Default)]
struct Index {
    pages: Vec<IndexPage>,
    databases: Vec<IndexDatabase>,
}

/// 按游标取完所有页。
fn every<T>(mut list: impl FnMut(&ListQuery) -> Result<CursorPage<T>>) -> Result<Vec<T>> {
    let mut query = ListQuery { cursor: None, page_size: Some(PAGE_SIZE) };
    let mut items = Vec::new();
    loop {
        let page = list(&query)?;
        items.extend(page.items);
        query.cursor = page.next_cursor;
        if query.cursor.is_none() {
            return Ok(items);
        }
    }
}

/// 从资料库取全部页面、表格和表格行。不受账户导出的条数上限限制。
pub fn collect_library(user: &User) -> Result<MirrorContent> {
    let mut content = MirrorContent::default();
    let mut index = Index::default();
    for page in every(|query| list_page_tree(user, query))? {
        let Some(rendered) = page_markdown(user, &page.id)? else { continue };
        let path = format!("pages/{}.md", page.id);
        content.add(&path, rendered.markdown, FileKind::Page)?;
        index.pages.push(IndexPage { id: page.id, title: page.title, path });
    }
    for database in every(|query| list_visible_databases(user, query))? {
        let Some(exported) = database_csv(user, &database.id)? else { continue };
        let csv = format!("databases/{}.csv", database.id);
        content.add(&csv, exported.csv, FileKind::DatabaseCsv)?;
        let mut rows = Vec::new();
        for row in all_rows(user, &database.id, &property_rows(user, &database.id)?)? {
            let Some(rendered) = page_markdown(user, &row.id)? else { continue };
            let path = format!("databases/{}/rows/{}.md", database.id, row.id);
            content.add(&path, rendered.markdown, FileKind::DatabaseRow)?;
            rows.push(IndexPage { id: row.id, title: row.title, path });
        }
        index.databases.push(IndexDatabase { id: database.id, title: database.title, csv, rows });
    }
    content.add("README.md", README_TEXT, FileKind::Readme)?;
    content.add("index.json", format!("{}\n", js::to_json_pretty(&index)), FileKind::Index)?;
    Ok(content)
}

pub fn library_source(db: Arc<Db>, objects: Arc<ObjectStore>, user_id: String) -> Collect {
    Box::new(move || collect_library(&User { db: &db, objects: &objects, id: &user_id, now: js::now_ms() }))
}

fn parse_manifest(text: &str) -> Option<PreviousManifest> {
    let value = js::parse_json(text)?;
    if value.get("version").and_then(Value::as_f64) != Some(f64::from(MANIFEST_VERSION)) {
        return None;
    }
    let workspace_id = match value.get("workspaceId")? {
        Value::Null => None,
        Value::String(id) if !js::trim(id).is_empty() => Some(id.clone()),
        _ => return None,
    };
    js::date_parse(value.get("updatedAt")?.as_str()?)?;
    let Value::Object(entries) = value.get("files")? else { return None };
    let files = entries
        .iter()
        .map(|(relative, meta)| {
            let name: StrDeserializer<NameError> = meta.get("kind")?.as_str()?.into_deserializer();
            let kind = FileKind::deserialize(name).ok()?;
            let sha256 = meta.get("sha256")?.as_str()?;
            let hex = sha256.len() == 64 && sha256.bytes().all(|byte| matches!(byte, b'0'..=b'9' | b'a'..=b'f'));
            let size = meta.get("size")?.as_f64().and_then(js::safe_integer).and_then(|size| u64::try_from(size).ok())?;
            (hex && matches_layout(relative, kind)).then(|| {
                let record = Recorded { sha256: sha256.to_owned(), size, kind };
                (relative.to_owned(), MirroredFile { record, read: Some(meta.clone()) })
            })
        })
        .collect::<Option<_>>()?;
    Some(PreviousManifest { workspace_id, files })
}

#[derive(PartialEq, Eq)]
enum Directory {
    Ready,
    Missing,
    Blocked,
}

/// 逐段检查，不能只看末级文件，否则会沿父目录的符号链接或联接点写出镜像范围。
fn directory_state(root: &Path, relative: &str, create: bool) -> io::Result<Directory> {
    let mut path = root.to_owned();
    for part in std::iter::once("").chain(relative.split('/').filter(|part| !part.is_empty())) {
        if !part.is_empty() {
            path.push(part);
        }
        let mut entry = lstat_if_present(&path)?;
        if entry.is_none() && create {
            fs::create_dir_all(&path)?;
            entry = lstat_if_present(&path)?;
        }
        match entry {
            None => return Ok(Directory::Missing),
            Some(meta) if !meta.is_dir() => return Ok(Directory::Blocked),
            Some(_) => {}
        }
    }
    Ok(Directory::Ready)
}

fn parent_of(relative: &str) -> &str {
    relative.rsplit_once('/').map_or("", |(parent, _)| parent)
}

fn is_file(path: &Path) -> io::Result<bool> {
    Ok(lstat_if_present(path)?.is_some_and(|meta| meta.is_file()))
}

fn remove_if_present(path: &Path) -> io::Result<()> {
    match fs::remove_file(path) {
        Err(error) if error.kind() != ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// 一轮导出。
struct Pass<'a> {
    io: &'a dyn FileIo,
    content: MirrorContent,
    status: &'a mut MirrorStatus,
    /// 已写出但清单未能更新的文件，使下一轮仍能认出它们。
    unrecorded: &'a mut Managed,
    previous: Managed,
    next: Managed,
    touched_rows: IndexSet<String>,
}

impl Pass<'_> {
    /// 列出镜像目录里清单之外的内容。第一次接手旧镜像时另给出对照预览。
    fn preview_existing(&mut self, legacy: bool, dirs: &IndexSet<String>) -> Result<()> {
        let root = self.status.root_path.clone();
        let mut queue = VecDeque::from([String::new()]);
        let mut remaining = LEGACY_PREVIEW_LIMIT;
        while let Some(dir) = queue.pop_front() {
            let names = match dir_names(&root.join(&dir)) {
                Ok(names) => names,
                Err(error) if dir.is_empty() || dirs.contains(&dir) => return Err(error.into()),
                // 未托管目录的内容只用于旧镜像预览，无权读取时仍保留该目录并导出其余文件。
                Err(_) => continue,
            };
            for name in names {
                if (dir.is_empty() && name == MIRROR_MANIFEST_FILE) || name.starts_with(TEMP_PREFIX) {
                    continue;
                }
                self.status.legacy_detected |= legacy;
                let relative = if dir.is_empty() { name } else { format!("{dir}/{name}") };
                let file = self.content.0.get(&relative);
                if !legacy && (file.is_some() || self.previous.contains_key(&relative)) {
                    continue;
                }
                let path = root.join(&relative);
                let Some(entry) = lstat_if_present(&path)? else { continue };
                if entry.is_dir() {
                    let managed = dirs.contains(&relative);
                    if !managed && file.is_none() {
                        self.status.conflict(&relative, ConflictReason::UnmanagedExisting);
                    }
                    if managed || legacy {
                        queue.push_back(relative);
                    }
                } else {
                    if file.is_none() {
                        self.status.conflict(&relative, ConflictReason::UnmanagedExisting);
                    }
                    if legacy {
                        let status = match file {
                            None => LegacyState::Extra,
                            Some((_, meta)) if entry.is_file() && sha256_of(&fs::read(&path)?) == meta.record.sha256 => LegacyState::Same,
                            Some(_) => LegacyState::Different,
                        };
                        self.status.legacy_preview.push(LegacyPreviewItem { relative_path: relative, status });
                    }
                }
                if legacy {
                    remaining -= 1;
                    if remaining == 0 {
                        return Ok(());
                    }
                }
            }
        }
        Ok(())
    }

    fn sync_file(&mut self, relative: &str) -> Result<()> {
        let root = self.status.root_path.clone();
        let file = self.content.0.get(relative);
        let old = self.previous.get(relative);
        let dir = parent_of(relative);
        let target = root.join(relative);
        let state = directory_state(&root, dir, file.is_some())?;
        if state == Directory::Missing {
            self.next.shift_remove(relative);
            return Ok(());
        }
        let entry = if state == Directory::Ready { lstat_if_present(&target)? } else { None };
        if state == Directory::Blocked || entry.as_ref().is_some_and(|entry| !entry.is_file()) {
            self.status.conflict(relative, ConflictReason::PathTypeConflict);
            return Ok(());
        }
        if entry.is_none() {
            let Some((text, meta)) = file else {
                self.next.shift_remove(relative);
                return Ok(());
            };
            if write_atomic(self.io, &target, text.as_bytes(), None)? {
                self.next.insert(relative.to_owned(), meta.clone());
                self.unrecorded.insert(relative.to_owned(), meta.clone());
                self.status.written_count += 1;
            } else {
                self.status.conflict(relative, ConflictReason::UnmanagedExisting);
            }
            return Ok(());
        }
        let Some(old) = old else {
            self.status.conflict(relative, ConflictReason::UnmanagedExisting);
            return Ok(());
        };
        let current = sha256_of(&fs::read(&target)?);
        if let Some((_, meta)) = file
            && current == meta.record.sha256
        {
            // 上次可能在写出文件后、更新清单前中断。路径已受管且内容相同，补记即可。
            self.next.insert(relative.to_owned(), meta.clone());
            self.status.skipped_count += 1;
            return Ok(());
        }
        if current != old.record.sha256 {
            self.status.conflict(relative, ConflictReason::ExternallyModified);
        } else if let Some((text, meta)) = file {
            let mut still_ours = || {
                Ok(directory_state(&root, dir, false)? == Directory::Ready
                    && is_file(&target)?
                    && sha256_of(&fs::read(&target)?) == old.record.sha256)
            };
            if write_atomic(self.io, &target, text.as_bytes(), Some(&mut still_ours))? {
                self.next.insert(relative.to_owned(), meta.clone());
                self.unrecorded.insert(relative.to_owned(), meta.clone());
                self.status.written_count += 1;
            } else {
                self.status.conflict(relative, ConflictReason::ExternallyModified);
            }
        } else {
            remove_if_present(&target)?;
            if old.record.kind == FileKind::DatabaseRow {
                self.touched_rows.insert(dir.to_owned());
            }
            self.next.shift_remove(relative);
            self.status.removed_count += 1;
        }
        Ok(())
    }

    /// 清掉残留的临时文件和删空了的表格行目录。
    fn clean_directories(&self, dirs: &IndexSet<String>) -> Result<()> {
        let root = &self.status.root_path;
        for dir in dirs {
            if (dir.starts_with("databases/") && dir.split('/').count() != 3) || directory_state(root, dir, false)? != Directory::Ready {
                continue;
            }
            let path = root.join(dir);
            for name in dir_names(&path)? {
                let temp = path.join(&name);
                if name.starts_with(TEMP_PREFIX) && is_file(&temp)? {
                    remove_if_present(&temp)?;
                }
            }
        }
        for rows in &self.touched_rows {
            for dir in [rows.as_str(), parent_of(rows)] {
                if directory_state(root, dir, false)? != Directory::Ready {
                    continue;
                }
                if let Err(error) = fs::remove_dir(root.join(dir))
                    && !matches!(io_code(&error), Some("ENOENT" | "ENOTEMPTY" | "EEXIST" | "EBUSY"))
                {
                    return Err(error.into());
                }
            }
        }
        Ok(())
    }
}

/// 把取到的内容写进镜像目录。返回 Err 时整轮中止。
fn export_mirror(
    io: &dyn FileIo,
    content: MirrorContent,
    status: &mut MirrorStatus,
    workspace_id: Option<&str>,
    unrecorded: &mut Managed,
) -> Result<()> {
    let root = status.root_path.clone();
    if directory_state(&root, "", true)? != Directory::Ready {
        status.conflict(".", ConflictReason::PathTypeConflict);
        return Err(AppError::internal("镜像根路径不是普通目录"));
    }
    let manifest_path = root.join(MIRROR_MANIFEST_FILE);
    let mut previous = None;
    let mut original = None;
    if let Some(entry) = lstat_if_present(&manifest_path)? {
        if !entry.is_file() {
            status.conflict(MIRROR_MANIFEST_FILE, ConflictReason::PathTypeConflict);
            return Err(AppError::internal("镜像清单不是普通文件"));
        }
        let read = fs::read(&manifest_path).map_err(AppError::from).and_then(|bytes| {
            let text = original.insert(String::from_utf8_lossy(&bytes).into_owned());
            parse_manifest(text).ok_or_else(|| AppError::internal("镜像清单格式无效"))
        });
        match read {
            Ok(manifest) => previous = Some(manifest),
            Err(error) => status.failure(&error, "无法读取镜像清单，已停止同步"),
        }
        let owner = previous.as_ref().and_then(|manifest| manifest.workspace_id.as_deref());
        if owner.zip(workspace_id).is_some_and(|(owner, mine)| owner != mine) {
            return Err(AppError::internal("镜像清单属于其他工作区，已停止同步"));
        }
    }

    let legacy = previous.is_none() && unrecorded.is_empty();
    let (had_manifest, owner, recorded) = match previous {
        Some(manifest) => (true, manifest.workspace_id, manifest.files),
        None => (false, None, Managed::new()),
    };
    let mut known = recorded.clone();
    known.extend(unrecorded.iter().map(|(relative, meta)| (relative.clone(), meta.clone())));
    let paths: IndexSet<String> = content.0.keys().chain(known.keys()).cloned().collect();
    let mut dirs: IndexSet<String> = ["", "pages", "databases"].map(str::to_owned).into();
    for relative in &paths {
        let dir = parent_of(relative);
        dirs.insert(dir.to_owned());
        dirs.insert(parent_of(dir).to_owned());
    }
    let mut pass = Pass { io, content, status, unrecorded, next: known.clone(), previous: known, touched_rows: IndexSet::new() };
    pass.preview_existing(legacy, &dirs)?;
    if pass.status.last_error.is_some() {
        return Ok(());
    }

    // 后续文件被占用时仍要记录此前成功的写入，否则重试会将自己的文件误判为外部改动。
    if let Err(error) = paths.iter().try_for_each(|relative| pass.sync_file(relative)) {
        pass.status.failure(&error, "文件写入失败，请检查镜像目录");
    }
    let unchanged = had_manifest && owner.as_deref() == workspace_id && pass.next == recorded;
    if !unchanged {
        let manifest = Manifest { version: MANIFEST_VERSION, workspace_id, updated_at: js::iso_time(js::now_ms()), files: &pass.next };
        let text = format!("{}\n", js::to_json_pretty(&manifest));
        let mut untouched =
            || Ok(is_file(&manifest_path)? && original.as_deref() == Some(&*String::from_utf8_lossy(&fs::read(&manifest_path)?)));
        let can_replace: Option<&mut dyn FnMut() -> Result<bool>> = original.is_some().then_some(&mut untouched as _);
        if !write_atomic(io, &manifest_path, text.as_bytes(), can_replace)? {
            return Err(AppError::internal("同步期间镜像清单已变化，已保留现有清单"));
        }
    }
    pass.unrecorded.clear();
    if pass.status.last_error.is_some() {
        return Ok(());
    }
    pass.clean_directories(&dirs)?;
    pass.status.last_synced_at = Some(js::iso_time(js::now_ms()));
    Ok(())
}

/// 每轮导出后收到状态。在导出线程上调用，回调里不要再调用 `flush`、`rebuild`、`close`。
pub type OnStatus = Box<dyn Fn(&MirrorStatus) + Send>;

pub struct MirrorOptions {
    pub data_dir: PathBuf,
    pub collect: Collect,
    pub debounce: Duration,
    pub on_status: Option<OnStatus>,
    pub workspace_id: Option<String>,
    pub mirror_dir_name: Option<String>,
    pub io: &'static dyn FileIo,
}

impl MirrorOptions {
    pub fn new(data_dir: PathBuf, collect: Collect) -> Self {
        Self {
            data_dir,
            collect,
            debounce: Duration::from_millis(400),
            on_status: None,
            workspace_id: None,
            mirror_dir_name: None,
            io: &RealIo,
        }
    }
}

struct State {
    /// 防抖到期时间。
    deadline: Option<Instant>,
    /// 有一轮导出待跑。
    dirty: bool,
    running: bool,
    closed: bool,
    body_saved: bool,
    status: MirrorStatus,
}

struct Shared {
    state: Mutex<State>,
    changed: Condvar,
}

/// 后台导出线程独有的部分。
struct Worker {
    collect: Collect,
    on_status: Option<OnStatus>,
    workspace_id: Option<String>,
    io: &'static dyn FileIo,
    unrecorded: Managed,
    initial_legacy: Option<Vec<LegacyPreviewItem>>,
}

impl Worker {
    fn run(mut self, shared: &Shared) {
        let mut state = shared.state.lock();
        loop {
            if state.deadline.is_some_and(|deadline| deadline <= Instant::now()) {
                state.deadline = None;
                state.dirty = true;
            }
            if state.dirty {
                state.dirty = false;
                state.running = true;
                let includes_body = std::mem::take(&mut state.body_saved) || state.status.body_pending;
                let mut next = MirrorStatus::empty(&state.status.mirror_dir_name, &state.status.root_path);
                next.last_synced_at = state.status.last_synced_at.clone();
                parking_lot::MutexGuard::unlocked(&mut state, || self.pass(&mut next, includes_body));
                state.status = next.clone();
                // 状态先交给回调，`flush` 返回时回调已经跑完。
                if let Some(on_status) = &self.on_status {
                    // 回调 panic 不能带走导出线程。
                    parking_lot::MutexGuard::unlocked(&mut state, || drop(catch_unwind(AssertUnwindSafe(|| on_status(&next)))));
                }
                state.running = false;
                shared.changed.notify_all();
            } else if state.closed {
                return;
            } else if let Some(deadline) = state.deadline {
                shared.changed.wait_until(&mut state, deadline);
            } else {
                shared.changed.wait(&mut state);
            }
        }
    }

    fn pass(&mut self, next: &mut MirrorStatus, includes_body: bool) {
        // 这里接住 panic：线程一旦退出，`flush` 和 `close` 会永远等下去。
        let result = catch_unwind(AssertUnwindSafe(|| {
            let content = (self.collect)()?;
            export_mirror(self.io, content, next, self.workspace_id.as_deref(), &mut self.unrecorded)
        }));
        if let Err(error) = result.unwrap_or_else(|_| Err(AppError::internal("镜像导出异常中止"))) {
            next.failure(&error, "请检查镜像目录和清单是否可用");
        }
        if next.legacy_detected {
            self.initial_legacy = Some(next.legacy_preview.clone());
        } else if let Some(preview) = &self.initial_legacy {
            next.legacy_detected = true;
            next.legacy_preview.clone_from(preview);
        }
        next.body_pending = includes_body && (next.last_error.is_some() || !next.conflicts.is_empty());
    }
}

/// 防抖导出：`schedule` 合并一段时间内的写入；导出串行，导出期间的新请求在本轮结束后补跑一轮。
/// 丢弃时按 `close` 处理。
pub struct MirrorWriter {
    shared: Arc<Shared>,
    debounce: Duration,
    thread: Mutex<Option<JoinHandle<()>>>,
}

impl MirrorWriter {
    /// 创建后立即导出一次。
    pub fn new(options: MirrorOptions) -> Result<Self> {
        let MirrorOptions { data_dir, collect, debounce, on_status, workspace_id, mirror_dir_name, io } = options;
        let name = mirror_dir_name.as_deref().unwrap_or(DEFAULT_MIRROR_DIR);
        if !is_valid_mirror_dir_name(name) {
            return Err(AppError::internal("镜像目录名无效"));
        }
        let status = MirrorStatus::empty(name, &data_dir.join(name));
        let state = State { deadline: None, dirty: true, running: false, closed: false, body_saved: false, status };
        let shared = Arc::new(Shared { state: Mutex::new(state), changed: Condvar::new() });
        let worker = Worker { collect, on_status, workspace_id, io, unrecorded: Managed::new(), initial_legacy: None };
        let background = Arc::clone(&shared);
        let thread = std::thread::Builder::new().name("mirror".into()).spawn(move || worker.run(&background))?;
        Ok(Self { shared, debounce, thread: Mutex::new(Some(thread)) })
    }

    pub fn status(&self) -> MirrorStatus {
        self.shared.state.lock().status.clone()
    }

    pub fn schedule(&self, body_saved: bool) {
        let mut state = self.shared.state.lock();
        if !state.closed {
            state.body_saved |= body_saved;
            state.deadline = Some(Instant::now() + self.debounce);
            self.shared.changed.notify_all();
        }
    }

    /// 让待跑的导出立即开始，并等到没有导出在进行。
    fn settle(&self, state: &mut parking_lot::MutexGuard<'_, State>) {
        self.shared.changed.notify_all();
        while state.running || state.dirty {
            self.shared.changed.wait(state);
        }
    }

    pub fn flush(&self) {
        let mut state = self.shared.state.lock();
        if !state.closed && (state.deadline.is_some() || state.dirty) {
            state.deadline = None;
            state.dirty = true;
        }
        self.settle(&mut state);
    }

    pub fn rebuild(&self) -> Result<MirrorStatus> {
        let mut state = self.shared.state.lock();
        if state.closed {
            return Err(AppError::internal("镜像已关闭"));
        }
        state.deadline = None;
        state.dirty = true;
        self.settle(&mut state);
        Ok(state.status.clone())
    }

    /// 拒绝新的调度，把尚未导出的变更导出一次，等后台线程退出、放开数据库。
    pub fn close(&self) {
        let mut state = self.shared.state.lock();
        state.closed = true;
        if state.deadline.take().is_some() {
            state.dirty = true;
        }
        self.settle(&mut state);
        drop(state);
        if let Some(thread) = self.thread.lock().take() {
            // 线程里的 panic 已经在导出时接住。
            let _ = thread.join();
        }
    }
}

impl Drop for MirrorWriter {
    fn drop(&mut self) {
        self.close();
    }
}
