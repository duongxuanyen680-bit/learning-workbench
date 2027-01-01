//! `local-html://<条目 id>/…`：展台网页只能经这里读到获准的本机文件。

use super::registry::{AuthMode, EntryKind, HtmlEntry, key};
use parking_lot::Mutex;
use serde::Serialize;
use std::collections::{HashMap, VecDeque};
use std::fs::{self, File};
use std::io::{self, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};
use url::Url;
use workbench_core::http::{Body, Request, Response};
use workbench_core::js;
use workbench_core::runtime::paths::{absolute, is_inside, real_path, relative_path_from_url};

pub const LOCAL_HTML_SCHEME: &str = "local-html";

/// 离线策略：只允许同源与 data:/blob:，不放行任何 http(s) 外部来源。
const CSP: &str = "default-src 'self' data: blob:; \
    script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:; \
    style-src 'self' 'unsafe-inline' data: blob:; \
    img-src 'self' data: blob:; \
    font-src 'self' data: blob:; \
    media-src 'self' data: blob:; \
    connect-src 'self' data: blob:; \
    worker-src 'self' blob:; \
    frame-src 'self' about: blob:; \
    object-src 'none'; \
    base-uri 'self'; \
    form-action 'self'";

/// 展台能读取的文件类型。这是白名单，和程序自身资源的类型表无关。
fn content_type(extension: &str) -> Option<&'static str> {
    Some(match extension {
        ".html" | ".htm" => "text/html; charset=utf-8",
        ".css" => "text/css; charset=utf-8",
        ".js" | ".mjs" => "text/javascript; charset=utf-8",
        ".svg" => "image/svg+xml",
        ".png" => "image/png",
        ".jpg" | ".jpeg" => "image/jpeg",
        ".gif" => "image/gif",
        ".webp" => "image/webp",
        ".ico" => "image/x-icon",
        ".avif" => "image/avif",
        ".woff" => "font/woff",
        ".woff2" => "font/woff2",
        ".ttf" => "font/ttf",
        ".otf" => "font/otf",
        ".mp3" => "audio/mpeg",
        ".wav" => "audio/wav",
        ".ogg" => "audio/ogg",
        ".mp4" => "video/mp4",
        ".webm" => "video/webm",
        ".pdf" => "application/pdf",
        ".wasm" => "application/wasm",
        ".vtt" => "text/vtt; charset=utf-8",
        ".srt" => "text/plain; charset=utf-8",
        ".json" => "application/json; charset=utf-8",
        ".csv" => "text/csv; charset=utf-8",
        _ => return None,
    })
}

/// 数据文件，默认不给读，需要单独授权。
fn is_data(extension: &str) -> bool {
    matches!(extension, ".json" | ".csv")
}

fn allowed_by_default(extension: &str) -> bool {
    content_type(extension).is_some() && !is_data(extension)
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum BlockReason {
    ExternalNetwork,
    UnauthorizedSibling,
    DisallowedExtension,
    PathEscape,
    MethodNotAllowed,
}

#[derive(Debug, Clone, Serialize)]
pub struct BlockedEvent {
    pub target: String,
    pub reason: BlockReason,
    pub status: Option<u16>,
    pub at: String,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "kebab-case")]
pub struct BlockedCounts {
    pub external_network: u64,
    pub unauthorized_sibling: u64,
    pub disallowed_extension: u64,
    pub path_escape: u64,
    pub method_not_allowed: u64,
}

#[derive(Debug, Clone, Default, Serialize)]
pub struct BlockedSummary {
    pub total: u64,
    pub counts: BlockedCounts,
    /// 最近的 50 条，新的在前。
    pub recent: VecDeque<BlockedEvent>,
}

/// 网址里的主机部分，带端口。
fn host(url: &Url) -> Option<String> {
    let name = url.host_str().filter(|name| !name.is_empty())?;
    Some(url.port().map_or_else(|| name.to_owned(), |port| format!("{name}:{port}")))
}

/// 记录里不留查询串、锚点和账号。
fn diagnostic_target(target: &str) -> String {
    let short = match Url::parse(target) {
        Ok(url) => format!("{}://{}{}", url.scheme(), host(&url).unwrap_or_default(), url.path()),
        Err(_) => target.split(['?', '#']).next().unwrap_or_default().to_owned(),
    };
    js::utf16_slice(&short, 0, 240)
}

/// 每个条目被拦下的请求，只存在内存里。
#[derive(Default)]
pub struct BlockedTracker(Mutex<HashMap<String, BlockedSummary>>);

impl BlockedTracker {
    pub fn record(&self, entry_id: &str, target: &str, reason: BlockReason, status: Option<u16>) {
        let event = BlockedEvent { target: diagnostic_target(target), reason, status, at: js::iso_time(js::now_ms()) };
        let mut summaries = self.0.lock();
        let summary = summaries.entry(entry_id.to_lowercase()).or_default();
        summary.total += 1;
        let counts = &mut summary.counts;
        *match reason {
            BlockReason::ExternalNetwork => &mut counts.external_network,
            BlockReason::UnauthorizedSibling => &mut counts.unauthorized_sibling,
            BlockReason::DisallowedExtension => &mut counts.disallowed_extension,
            BlockReason::PathEscape => &mut counts.path_escape,
            BlockReason::MethodNotAllowed => &mut counts.method_not_allowed,
        } += 1;
        summary.recent.push_front(event);
        summary.recent.truncate(50);
    }

    pub fn summary(&self, entry_id: &str) -> BlockedSummary {
        self.0.lock().get(&entry_id.to_lowercase()).cloned().unwrap_or_default()
    }

    pub fn clear(&self, entry_id: &str) {
        self.0.lock().remove(&entry_id.to_lowercase());
    }
}

/// `local-html:` 网址指向的条目，其他网址为 None。
pub fn extract_local_html_entry_id(raw: &str) -> Option<String> {
    let url = Url::parse(raw).ok().filter(|url| url.scheme() == LOCAL_HTML_SCHEME)?;
    Some(host(&url)?.to_lowercase())
}

/// 子框只能去 about:blank 或已登记的条目；已经在某个条目里时不能换到别的条目。
/// `current_frame_url` 是发起跳转的框所属的展台网址。
pub fn is_allowed_subframe_navigation_url(target: &str, has_entry: impl Fn(&str) -> bool, current_frame_url: Option<&str>) -> bool {
    if target == "about:blank" {
        return true;
    }
    let Some(id) = extract_local_html_entry_id(target) else { return false };
    has_entry(&id) && current_frame_url.and_then(extract_local_html_entry_id).is_none_or(|current| current == id)
}

/// 小写、含点的后缀；没有后缀或点开头的隐藏文件（如 .env）是空串。
fn extension_of(relative: &str) -> String {
    let name = relative.rsplit('/').next().unwrap_or_default();
    match name.rfind('.') {
        Some(dot) if dot > 0 => name.get(dot..).unwrap_or_default().to_lowercase(),
        _ => String::new(),
    }
}

fn join(base: &Path, relative: &str) -> PathBuf {
    let mut path = base.to_owned();
    path.extend(relative.split('/'));
    path
}

/// 单文件条目额外获准读取的文件：`_assets/<文件名>`，或相对网页所在目录的路径。
fn granted_file<'a>(entry: &'a HtmlEntry, relative: &str) -> Option<&'a str> {
    if entry.kind != EntryKind::File || entry.auth_mode != AuthMode::CompanionAssets {
        return None;
    }
    let mut files = entry.allowed_files.iter().map(String::as_str);
    if let Some(name) = relative.strip_prefix("_assets/").filter(|name| !name.contains('/')) {
        let name = key(name);
        let found = files.clone().find(|file| Path::new(file).file_name().is_some_and(|other| key(other) == name));
        if found.is_some() {
            return found;
        }
    }
    let candidate = key(join(Path::new(&entry.path).parent()?, relative));
    files.find(|file| key(file) == candidate)
}

enum Denied {
    UnauthorizedSibling,
    PathEscape,
    Unreadable,
}

impl From<io::Error> for Denied {
    fn from(_: io::Error) -> Self {
        Self::Unreadable
    }
}

// 单文件先按路径文字判断授权，不通过访问磁盘去试探未授权的同级文件。
fn resolve_target(entry: &HtmlEntry, relative: &str, index_request: bool) -> Result<PathBuf, Denied> {
    let page = Path::new(&entry.path);
    let (root, candidate) = match entry.kind {
        EntryKind::File => {
            let exact = !relative.contains('/') && page.file_name().is_some_and(|name| key(relative) == key(name));
            if index_request && !exact {
                return Err(Denied::UnauthorizedSibling);
            }
            if let Some(file) = if exact { Some(entry.path.as_str()) } else { granted_file(entry, relative) } {
                let real = real_path(Path::new(file))?;
                return if key(&real) == key(file) { Ok(real) } else { Err(Denied::PathEscape) };
            }
            let (AuthMode::CompanionAssets, Some(assets)) = (entry.auth_mode, &entry.assets_dir) else {
                return Err(Denied::UnauthorizedSibling);
            };
            let root = absolute(Path::new(assets))?;
            let candidate = match relative.strip_prefix("_assets/") {
                Some(mounted) => Some(join(&root, mounted)).filter(|path| is_inside(&root, path)).ok_or(Denied::PathEscape)?,
                None => Some(join(page.parent().ok_or(Denied::Unreadable)?, relative))
                    .filter(|path| is_inside(&root, path))
                    .ok_or(Denied::UnauthorizedSibling)?,
            };
            let real_root = real_path(&root)?;
            if key(&real_root) != key(&root) {
                return Err(Denied::PathEscape);
            }
            (real_root, candidate)
        }
        EntryKind::Directory => {
            let root = real_path(page)?;
            if key(&root) != key(page) {
                return Err(Denied::PathEscape);
            }
            let candidate = join(&root, relative);
            if !is_inside(&root, &candidate) {
                return Err(Denied::PathEscape);
            }
            (root, candidate)
        }
    };
    if root.parent().is_none() {
        return Err(Denied::PathEscape);
    }
    let real = real_path(&candidate)?;
    if is_inside(&root, &real) { Ok(real) } else { Err(Denied::PathEscape) }
}

fn plain(status: u16, body: &str) -> Response {
    Response::new(status, "text/plain;charset=UTF-8", body)
}

fn not_found() -> Response {
    plain(404, "Not Found")
}

/// 单段 `bytes=` 范围的首尾字节位置；写法不对或落在文件外为 None。
fn parse_range(header: &str, size: u64) -> Option<(u64, u64)> {
    let (unit, spec) = header.split_at_checked(6)?;
    let (first, last) = spec.split_once('-')?;
    let digits = |text: &str| text.bytes().all(|b| b.is_ascii_digit());
    if !unit.eq_ignore_ascii_case("bytes=") || !digits(first) || !digits(last) || size == 0 || (first.is_empty() && last.is_empty()) {
        return None;
    }
    // 全是数字时只有超出范围会失败。
    let number = |text: &str| text.parse().unwrap_or(u64::MAX);
    let start = if first.is_empty() { size.saturating_sub(number(last)) } else { number(first) };
    let end = if first.is_empty() || last.is_empty() { size - 1 } else { number(last).min(size - 1) };
    // end 不超过 size - 1，所以起点越界时这里也不成立。
    (start <= end).then_some((start, end))
}

fn serve_file(request: &Request<'_>, path: &Path, content_type: &'static str) -> io::Result<Response> {
    let info = fs::metadata(path)?;
    if !info.is_file() {
        return Ok(not_found());
    }
    let size = info.len();
    let head = request.method == "HEAD";
    let mut response = Response { status: 200, headers: vec![("content-type", content_type.into())], body: Body::Empty };
    response = response.header("accept-ranges", "bytes");
    let Some(range) = request.header("range") else {
        if !head {
            response.body = Body::File { file: File::open(path)?, len: size };
        }
        return Ok(response.header("content-length", size.to_string()));
    };
    let Some((start, end)) = parse_range(range.trim_matches([' ', '\t', '\r', '\n']), size) else {
        response.status = 416;
        return Ok(response.header("content-range", format!("bytes */{size}")).header("content-length", "0"));
    };
    let length = end - start + 1;
    response.status = 206;
    if !head {
        let mut file = File::open(path)?;
        file.seek(SeekFrom::Start(start))?;
        let mut bytes = Vec::new();
        file.take(length).read_to_end(&mut bytes)?;
        if bytes.len() as u64 != length {
            return Ok(not_found());
        }
        response.body = Body::Bytes(bytes);
    }
    Ok(response.header("content-range", format!("bytes {start}-{end}/{size}")).header("content-length", length.to_string()))
}

fn respond(request: &Request<'_>, lookup: impl FnOnce(&str) -> Option<HtmlEntry>, blocked: &BlockedTracker) -> Response {
    let url = &request.url;
    if url.scheme() != LOCAL_HTML_SCHEME {
        return not_found();
    }
    let Some(id) = host(url).map(|host| host.to_lowercase()) else { return not_found() };
    let Some(entry) = lookup(&id) else { return not_found() };
    let block = |reason, response: Response| {
        blocked.record(&id, url.as_str(), reason, Some(response.status));
        response
    };
    let forbidden_extension = || block(BlockReason::DisallowedExtension, plain(403, "Forbidden: 该后缀不允许通过 local-html:// 读取"));

    if request.method != "GET" && request.method != "HEAD" {
        return block(BlockReason::MethodNotAllowed, plain(405, "Method Not Allowed").header("allow", "GET, HEAD"));
    }
    let Some(relative) = relative_path_from_url(url.path()) else { return block(BlockReason::PathEscape, not_found()) };
    let extension = extension_of(&relative);
    let data_granted = || entry.allow_data_assets || granted_file(&entry, &relative).is_some();
    if !allowed_by_default(&extension) && !(is_data(&extension) && data_granted()) {
        return forbidden_extension();
    }
    let path = match resolve_target(&entry, &relative, url.path() == "/") {
        Ok(path) => path,
        Err(Denied::UnauthorizedSibling) => {
            return block(BlockReason::UnauthorizedSibling, plain(403, "Forbidden: 未授权访问该本地资源"));
        }
        Err(Denied::PathEscape) => return block(BlockReason::PathEscape, not_found()),
        Err(Denied::Unreadable) => return not_found(),
    };
    // 目录内的链接也不能借用允许的后缀读取受限文件。
    let actual = extension_of(&path.file_name().unwrap_or_default().to_string_lossy());
    if actual != extension && !allowed_by_default(&actual) && !(is_data(&actual) && entry.allow_data_assets) {
        return forbidden_extension();
    }
    content_type(&extension).and_then(|kind| serve_file(request, &path, kind).ok()).unwrap_or_else(not_found)
}

/// 回答一个展台请求。`lookup` 在没有打开的工作区时应当返回 None。
pub fn serve(request: &Request<'_>, lookup: impl FnOnce(&str) -> Option<HtmlEntry>, blocked: &BlockedTracker) -> Response {
    let mut response = respond(request, lookup, blocked)
        .header("cache-control", "no-store")
        .header("content-security-policy", CSP)
        .header("x-content-type-options", "nosniff");
    if request.method == "HEAD" {
        response.body = Body::Empty;
    }
    response
}
