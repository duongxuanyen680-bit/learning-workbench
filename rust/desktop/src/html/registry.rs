//! 展台清单：读写 `html-registry.json`，检查登记的路径和授权。

use icu_collator::{Collator, options::CollatorOptions};
use icu_locale_core::locale;
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::io::ErrorKind;
use std::path::{Path, PathBuf};
use workbench_core::error::Result;
use workbench_core::js::{self, Value};
use workbench_core::runtime::data_files::HTML_REGISTRY_FILE;
use workbench_core::runtime::paths::{absolute, compare_key, is_inside, real_path};
use workbench_core::runtime::workspace_files::replace_file;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EntryKind {
    File,
    Directory,
}

impl EntryKind {
    pub(super) fn parse(value: &Value) -> Option<Self> {
        match value.as_str()? {
            "file" => Some(Self::File),
            "directory" => Some(Self::Directory),
            _ => None,
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum AuthMode {
    FileOnly,
    CompanionAssets,
    Directory,
}

/// 字段次序即清单里的书写次序。
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HtmlEntry {
    pub id: String,
    pub kind: EntryKind,
    pub path: String,
    pub title: String,
    pub group: String,
    pub favorite: bool,
    pub auth_mode: AuthMode,
    pub allowed_files: Vec<String>,
    pub assets_dir: Option<String>,
    pub allow_data_assets: bool,
    pub allow_forms: bool,
    pub legacy_auth_pending: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct HtmlEntryView {
    #[serde(flatten)]
    pub entry: HtmlEntry,
    pub files: Vec<String>,
    pub missing: bool,
}

/// 页面发来的授权改动。`assets_dir` 的 `Some(None)` 表示撤掉资源目录。
#[derive(Debug, Default)]
pub struct AuthorizationPatch {
    pub mode: Option<AuthMode>,
    pub allowed_files: Option<Vec<String>>,
    pub assets_dir: Option<Option<String>>,
    pub allow_data_assets: Option<bool>,
    pub allow_forms: Option<bool>,
    pub confirm_legacy: Option<bool>,
}

impl AuthorizationPatch {
    /// 必须是非空对象，且只含认得的键和类型。
    pub fn parse(value: &Value) -> Option<Self> {
        let fields = value.as_object().filter(|fields| !fields.is_empty())?;
        let mut patch = Self::default();
        for (key, item) in fields.iter() {
            match key {
                "mode" => {
                    patch.mode = Some(match item.as_str()? {
                        "file-only" => AuthMode::FileOnly,
                        "companion-assets" => AuthMode::CompanionAssets,
                        _ => return None,
                    });
                }
                "allowedFiles" => {
                    patch.allowed_files =
                        Some(item.as_array()?.iter().map(|path| path.as_str().map(str::to_owned)).collect::<Option<_>>()?);
                }
                "assetsDir" => patch.assets_dir = Some(if item.is_null() { None } else { Some(item.as_str()?.to_owned()) }),
                "allowDataAssets" => patch.allow_data_assets = Some(item.as_bool()?),
                "allowForms" => patch.allow_forms = Some(item.as_bool()?),
                "confirmLegacy" => patch.confirm_legacy = Some(item.as_bool()?),
                _ => return None,
            }
        }
        Some(patch)
    }
}

#[derive(Debug)]
pub struct NewEntry<'a> {
    pub path: &'a str,
    pub kind: Option<EntryKind>,
    pub title: Option<&'a str>,
    pub group: Option<&'a str>,
    pub favorite: bool,
}

#[derive(Debug, Default)]
pub struct EntryUpdate<'a> {
    pub title: Option<&'a str>,
    pub group: Option<&'a str>,
    pub favorite: Option<bool>,
}

/// 改授权或重定位被拒绝的原因。
#[derive(Debug, Clone, Copy)]
pub struct Refusal {
    pub status: u16,
    pub code: &'static str,
    pub message: &'static str,
}

const fn refusal(code: &'static str, message: &'static str) -> Refusal {
    Refusal { status: 400, code, message }
}

pub(super) const NOT_FOUND: Refusal = Refusal { status: 404, code: "NOT_FOUND", message: "未找到该展台项目" };
const BAD_COMPANION: Refusal = refusal("INVALID_PATH", "伴随文件路径无效");

/// 比较路径用的文字。和 `Path` 的比较不同，`a/./b` 与 `a/b` 不相等。
pub(super) fn key(path: impl AsRef<Path>) -> OsString {
    compare_key(path.as_ref()).into_os_string()
}

fn is_filesystem_root(path: &str) -> bool {
    absolute(Path::new(path)).is_ok_and(|path| path.parent().is_none())
}

// `has_root` 与 Node 的 `isAbsolute` 一致，Windows 上 `\dir` 也算。
fn is_absolute_path(path: &str) -> bool {
    !js::trim(path).is_empty() && Path::new(path).has_root()
}

fn is_html_name(name: &Path) -> bool {
    name.extension().is_some_and(|ext| ext.eq_ignore_ascii_case("html") || ext.eq_ignore_ascii_case("htm"))
}

fn lossy(path: impl AsRef<Path>) -> String {
    path.as_ref().to_string_lossy().into_owned()
}

struct Target {
    kind: EntryKind,
    path: String,
    title: String,
}

fn validate_entry_path(candidate: &str, expected: Option<EntryKind>) -> Option<Target> {
    if !is_absolute_path(candidate) {
        return None;
    }
    let real = real_path(Path::new(candidate)).ok()?;
    let info = fs::metadata(&real).ok()?;
    let (kind, title) = if info.is_file() && is_html_name(&real) {
        (EntryKind::File, real.file_stem()?)
    } else if info.is_dir() && real.parent().is_some() {
        (EntryKind::Directory, real.file_name().unwrap_or(real.as_os_str()))
    } else {
        return None;
    };
    expected.is_none_or(|expected| expected == kind).then(|| Target { kind, title: lossy(title), path: lossy(&real) })
}

/// 去重后的真实路径；任何一个不是现有文件就整体拒绝。
fn validate_companion_files(paths: &[String]) -> Option<Vec<String>> {
    let mut files: Vec<(OsString, String)> = Vec::new();
    for path in paths {
        let real = real_path(Path::new(path)).ok()?;
        if !fs::metadata(&real).ok()?.is_file() {
            return None;
        }
        let (name, real) = (key(&real), lossy(&real));
        match files.iter_mut().find(|(other, _)| *other == name) {
            Some(slot) => slot.1 = real,
            None => files.push((name, real)),
        }
    }
    Some(files.into_iter().map(|(_, path)| path).collect())
}

/// 新登记和重定位后的授权：单文件只含它自己。
fn reset_authorization(entry: &mut HtmlEntry) {
    entry.auth_mode = if entry.kind == EntryKind::Directory { AuthMode::Directory } else { AuthMode::FileOnly };
    entry.allowed_files = Vec::new();
    entry.assets_dir = None;
    entry.allow_data_assets = false;
    entry.allow_forms = false;
    entry.legacy_auth_pending = false;
}

fn new_entry(id: String, kind: EntryKind, path: String, title: String, group: String, favorite: bool) -> HtmlEntry {
    let mut entry = HtmlEntry {
        id,
        kind,
        path,
        title,
        group,
        favorite,
        auth_mode: AuthMode::FileOnly,
        allowed_files: Vec::new(),
        assets_dir: None,
        allow_data_assets: false,
        allow_forms: false,
        legacy_auth_pending: false,
    };
    reset_authorization(&mut entry);
    entry
}

fn parse_entry(raw: &Value, version1: bool) -> Option<HtmlEntry> {
    let text = |name| raw.get(name).and_then(Value::as_str);
    let flag = |name| raw.get(name).and_then(Value::as_bool);
    let id = js::trim(text("id").unwrap_or_default()).to_lowercase();
    let kind = EntryKind::parse(raw.get("kind")?)?;
    let path = text("path").filter(|path| is_absolute_path(path))?;
    let title = js::trim(text("title")?);
    if id.is_empty()
        || !id.bytes().all(|b| matches!(b, b'a'..=b'z' | b'0'..=b'9' | b'-'))
        || (kind == EntryKind::Directory && is_filesystem_root(path))
        || title.is_empty()
    {
        return None;
    }
    let path = lossy(absolute(Path::new(path)).ok()?);
    let mut entry = new_entry(id, kind, path, title.to_owned(), js::trim(text("group")?).to_owned(), flag("favorite")?);
    if version1 {
        entry.legacy_auth_pending = kind == EntryKind::File;
        return Some(entry);
    }

    let absolute_text = |value: &Value| value.as_str().filter(|path| is_absolute_path(path)).map(str::to_owned);
    entry.allowed_files = raw.get("allowedFiles")?.as_array()?.iter().map(absolute_text).collect::<Option<_>>()?;
    entry.assets_dir = match raw.get("assetsDir")? {
        Value::Null => None,
        value => Some(absolute_text(value).filter(|dir| !is_filesystem_root(dir))?),
    };
    entry.allow_data_assets = flag("allowDataAssets")?;
    entry.allow_forms = flag("allowForms")?;
    entry.legacy_auth_pending = flag("legacyAuthPending")?;

    let has_grants = !entry.allowed_files.is_empty() || entry.assets_dir.is_some();
    let (mode, name) = match kind {
        EntryKind::Directory => (AuthMode::Directory, "directory"),
        EntryKind::File if has_grants => (AuthMode::CompanionAssets, "companion-assets"),
        EntryKind::File => (AuthMode::FileOnly, "file-only"),
    };
    let pending = entry.legacy_auth_pending;
    if text("authMode") != Some(name)
        || (kind == EntryKind::Directory && (has_grants || pending))
        || (pending && (has_grants || entry.allow_data_assets || entry.allow_forms))
    {
        return None;
    }
    entry.auth_mode = mode;
    Some(entry)
}

/// 清单不存在时是空列表；读不出或内容无效时返回给用户看的原因，按空列表打开。
pub fn read_registry(data_dir: &Path) -> std::result::Result<Vec<HtmlEntry>, &'static str> {
    let bytes = match fs::read(data_dir.join(HTML_REGISTRY_FILE)) {
        Ok(bytes) => bytes,
        Err(error) if error.kind() == ErrorKind::NotFound => return Ok(Vec::new()),
        Err(_) => return Err("没能读取 HTML 展台清单，已按空列表打开"),
    };
    let root = js::parse_json(&String::from_utf8_lossy(&bytes)).ok_or("HTML 展台清单格式损坏，已按空列表打开")?;
    if !matches!(root, Value::Object(_) | Value::Array(_)) {
        return Err("HTML 展台清单结构无效，已按空列表打开");
    }
    let version = root.get("version").and_then(Value::as_f64).filter(|version| *version == 1.0 || *version == 2.0);
    let (Some(version), Some(items)) = (version, root.get("entries").and_then(Value::as_array)) else {
        return Err("HTML 展台清单版本不受支持，已按空列表打开");
    };
    let mut seen = HashSet::new();
    items
        .iter()
        .map(|item| parse_entry(item, version == 1.0).filter(|entry| seen.insert(entry.id.clone())))
        .collect::<Option<_>>()
        .ok_or("HTML 展台清单包含无效条目，已按空列表打开")
}

pub fn write_registry(data_dir: &Path, entries: &[HtmlEntry]) -> Result<()> {
    #[derive(Serialize)]
    struct Payload<'a> {
        version: u8,
        entries: &'a [HtmlEntry],
    }
    let text = format!("{}\n", js::to_json_pretty(&Payload { version: 2, entries }));
    fs::create_dir_all(data_dir)?;
    replace_file(&data_dir.join(HTML_REGISTRY_FILE), text.as_bytes())
}

/// 收集目录里的网页，跟随链接但不离开根目录。
fn scan(root: &Path, dir: &Path, visited: &mut HashSet<PathBuf>, found: &mut Vec<String>) {
    let Ok(items) = fs::read_dir(dir) else { return };
    for item in items.flatten() {
        let name = item.file_name();
        if name.as_encoded_bytes().starts_with(b".") {
            continue;
        }
        let Ok(real) = real_path(&dir.join(&name)) else { continue };
        if !is_inside(root, &real) {
            continue;
        }
        let Ok(info) = fs::metadata(&real) else { continue };
        if info.is_dir() {
            if visited.insert(real.clone()) {
                scan(root, &real, visited, found);
            }
        } else if info.is_file()
            && is_html_name(Path::new(&name))
            && let Ok(relative) = real.strip_prefix(root)
        {
            found.push(relative.iter().map(|part| part.to_string_lossy()).collect::<Vec<_>>().join("/"));
        }
    }
}

/// `localeCompare` 在中文界面下的次序：汉字按拼音。
pub(super) fn sort_names(names: &mut [String]) {
    match Collator::try_new(locale!("zh").into(), CollatorOptions::default()) {
        Ok(collator) => names.sort_by(|a, b| collator.compare(a, b)),
        // 排序数据编进程序里，走不到这里。
        Err(_) => names.sort_by(|a, b| js::compare(a, b)),
    }
}

/// 目录条目里现有的网页。目录本身被换成链接或移走时为 None。
fn directory_files(path: &str) -> Option<Vec<String>> {
    let root = real_path(Path::new(path)).ok()?;
    if !fs::metadata(&root).ok()?.is_dir() || root.parent().is_none() || key(&root) != key(path) {
        return None;
    }
    let mut found = Vec::new();
    scan(&root, &root, &mut HashSet::from([root.clone()]), &mut found);
    sort_names(&mut found);
    Some(found)
}

fn describe(entry: HtmlEntry) -> HtmlEntryView {
    let files = match entry.kind {
        EntryKind::Directory => directory_files(&entry.path),
        EntryKind::File => {
            let path = Path::new(&entry.path);
            let present = fs::metadata(path).is_ok_and(|info| info.is_file());
            present.then(|| path.file_name().map(lossy).into_iter().collect())
        }
    };
    HtmlEntryView { missing: files.is_none(), files: files.unwrap_or_default(), entry }
}

#[derive(Default)]
struct State {
    data_dir: Option<PathBuf>,
    entries: Vec<HtmlEntry>,
    load_error: Option<&'static str>,
}

impl State {
    fn find(&self, id: &str) -> Option<&HtmlEntry> {
        let id = id.to_lowercase();
        self.entries.iter().find(|entry| entry.id == id)
    }

    /// 写盘成功后才换掉内存里的清单。
    fn save(&mut self, entries: Vec<HtmlEntry>) -> Result<()> {
        let dir = self.data_dir.as_deref().ok_or_else(|| std::io::Error::from(ErrorKind::NotFound))?;
        write_registry(dir, &entries)?;
        self.entries = entries;
        self.load_error = None;
        Ok(())
    }

    fn replace(&mut self, entry: &HtmlEntry) -> Result<()> {
        self.save(self.entries.iter().map(|item| if item.id == entry.id { entry.clone() } else { item.clone() }).collect())
    }
}

/// 当前数据目录的展台清单。
#[derive(Default)]
pub struct HtmlRegistry(Mutex<State>);

impl HtmlRegistry {
    pub fn load(&self, data_dir: &Path) {
        let mut state = self.0.lock();
        let dir = absolute(data_dir).unwrap_or_else(|_| data_dir.to_owned());
        (state.entries, state.load_error) = match read_registry(&dir) {
            Ok(entries) => (entries, None),
            Err(message) => (Vec::new(), Some(message)),
        };
        state.data_dir = Some(dir);
    }

    pub fn get(&self, id: &str) -> Option<HtmlEntry> {
        self.0.lock().find(id).cloned()
    }

    /// 全部条目，以及载入清单时的错误。
    pub fn list(&self) -> (Vec<HtmlEntryView>, Option<&'static str>) {
        let (entries, error) = {
            let state = self.0.lock();
            (state.entries.clone(), state.load_error)
        };
        (entries.into_iter().map(describe).collect(), error)
    }

    /// 路径不是可用的网页或目录时为 None。
    pub fn add(&self, input: &NewEntry<'_>) -> Result<Option<HtmlEntryView>> {
        let Some(target) = validate_entry_path(input.path, input.kind) else { return Ok(None) };
        let title = input.title.map(js::trim).filter(|title| !title.is_empty()).map_or(target.title, str::to_owned);
        let group = js::trim(input.group.unwrap_or_default()).to_owned();
        let entry = new_entry(js::random_uuid(), target.kind, target.path, title, group, input.favorite);
        {
            let mut state = self.0.lock();
            let mut next = state.entries.clone();
            next.push(entry.clone());
            state.save(next)?;
        }
        Ok(Some(describe(entry)))
    }

    pub fn update(&self, id: &str, update: &EntryUpdate<'_>) -> Result<Option<HtmlEntryView>> {
        let entry = {
            let mut state = self.0.lock();
            let Some(mut entry) = state.find(id).cloned() else { return Ok(None) };
            if let Some(title) = update.title {
                js::trim(title).clone_into(&mut entry.title);
            }
            if let Some(group) = update.group {
                js::trim(group).clone_into(&mut entry.group);
            }
            entry.favorite = update.favorite.unwrap_or(entry.favorite);
            state.replace(&entry)?;
            entry
        };
        Ok(Some(describe(entry)))
    }

    pub fn update_authorization(&self, id: &str, patch: AuthorizationPatch) -> Result<std::result::Result<HtmlEntryView, Refusal>> {
        let entry = {
            let mut state = self.0.lock();
            let Some(current) = state.find(id).cloned() else { return Ok(Err(NOT_FOUND)) };
            let entry = match authorize(current, patch) {
                Ok(entry) => entry,
                Err(refused) => return Ok(Err(refused)),
            };
            state.replace(&entry)?;
            entry
        };
        Ok(Ok(describe(entry)))
    }

    /// 换到新路径。伴随授权清空，需要用户先确认新内容可信。
    pub fn relocate(&self, id: &str, path: &str, trust_confirmed: bool) -> Result<std::result::Result<HtmlEntryView, Refusal>> {
        let entry = {
            let mut state = self.0.lock();
            let Some(mut entry) = state.find(id).cloned() else { return Ok(Err(NOT_FOUND)) };
            if !trust_confirmed {
                return Ok(Err(refusal("CONFIRM_REQUIRED", "请确认新路径内容可信后再重定位")));
            }
            let Some(target) = validate_entry_path(path, Some(entry.kind)) else {
                return Ok(Err(refusal("INVALID_PATH", "新路径无效或与原条目类型不符")));
            };
            let allow_forms = entry.allow_forms;
            reset_authorization(&mut entry);
            entry.allow_forms = allow_forms;
            entry.path = target.path;
            state.replace(&entry)?;
            entry
        };
        Ok(Ok(describe(entry)))
    }

    pub fn remove(&self, id: &str) -> Result<bool> {
        let id = id.to_lowercase();
        let mut state = self.0.lock();
        let next: Vec<_> = state.entries.iter().filter(|entry| entry.id != id).cloned().collect();
        if next.len() == state.entries.len() {
            return Ok(false);
        }
        state.save(next)?;
        Ok(true)
    }
}

/// 按改动算出新的授权，检查次序决定同时出错时报哪一个。
fn authorize(mut entry: HtmlEntry, patch: AuthorizationPatch) -> std::result::Result<HtmlEntry, Refusal> {
    let file = entry.kind == EntryKind::File;
    if file && patch.allowed_files.as_ref().is_some_and(|files| !files.iter().all(|path| is_absolute_path(path))) {
        return Err(BAD_COMPANION);
    }
    let confirms = patch.confirm_legacy == Some(true)
        || patch.mode.is_some()
        || patch.allowed_files.is_some()
        || patch.assets_dir.is_some()
        || patch.allow_data_assets.is_some()
        || patch.allow_forms.is_some();
    entry.allow_data_assets = patch.allow_data_assets.unwrap_or(entry.allow_data_assets);
    entry.allow_forms = patch.allow_forms.unwrap_or(entry.allow_forms);
    if !file {
        if patch.mode.is_some() || patch.allowed_files.is_some() || patch.assets_dir.is_some() {
            return Err(refusal("INVALID_INPUT", "目录条目不支持单文件授权设置"));
        }
    } else {
        if patch.mode == Some(AuthMode::FileOnly) {
            if patch.allowed_files.as_ref().is_some_and(|files| !files.is_empty()) || matches!(patch.assets_dir, Some(Some(_))) {
                return Err(refusal("INVALID_INPUT", "仅授权当前文件时不能添加伴随资源"));
            }
            entry.allowed_files.clear();
            entry.assets_dir = None;
        }
        if let Some(files) = &patch.allowed_files {
            entry.allowed_files = validate_companion_files(files).ok_or(BAD_COMPANION)?;
        }
        if let Some(dir) = patch.assets_dir {
            entry.assets_dir = match dir {
                None => None,
                Some(dir) => {
                    let target = validate_entry_path(&dir, Some(EntryKind::Directory));
                    Some(target.ok_or(refusal("INVALID_PATH", "资源目录路径无效"))?.path)
                }
            };
        }
        let has_grants = !entry.allowed_files.is_empty() || entry.assets_dir.is_some();
        entry.auth_mode = if has_grants { AuthMode::CompanionAssets } else { AuthMode::FileOnly };
    }
    if confirms {
        entry.legacy_auth_pending = false;
    }
    Ok(entry)
}
