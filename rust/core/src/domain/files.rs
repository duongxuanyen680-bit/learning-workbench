//! 附件的类型规则、请求解析，以及搜索用到的文字处理。

use serde::Serialize;

use crate::error::{AppError, Result, invalid, refusals};
use crate::js::{self, Object, Value};
use crate::text_enum;

use super::ids::parse_row_id;
use super::values::{has_control_character, read_record};

pub const MAX_FILE_BYTES: i64 = 104_857_600;
pub const MAX_USER_FILE_BYTES: i64 = 5_368_709_120;
pub const PENDING_FILE_MS: i64 = 15 * 60 * 1000;
pub const MAX_SEARCH_RESULTS: usize = 20;
pub const MAX_FILE_TEXT_BYTES: usize = 1_000_000;
const MAX_FILE_NAME_LENGTH: usize = 200;
const MAX_SEARCH_QUERY: usize = 80;
const MAX_FILE_TEXT_CODE_POINTS: usize = 100_000;

text_enum!(
    /// 附件在页面里用的内容块。
    FileBlockType { Image = "imageBlock", Pdf = "pdfBlock", File = "fileBlock" }
);

text_enum!(FileStatus { Pending = "pending", Ready = "ready" });

text_enum!(
    /// 附件里文字的提取进度。
    FileTextState { Pending = "pending", Done = "done", Scanned = "scanned", Failed = "failed", None = "none" }
);

/// 一种可以上传的文件。`extensions` 的第一个是默认后缀，`block` 是它在页面里默认显示成的内容块。
struct FileRule {
    content_type: &'static str,
    extensions: &'static [&'static str],
    inline: bool,
    block: FileBlockType,
    /// 文件头的识别办法。纯文本没有固定的文件头，为 None。
    magic: Option<fn(&[u8]) -> bool>,
}

const fn rule(
    content_type: &'static str,
    extensions: &'static [&'static str],
    inline: bool,
    block: FileBlockType,
    magic: Option<fn(&[u8]) -> bool>,
) -> FileRule {
    FileRule { content_type, extensions, inline, block, magic }
}

fn zip_magic(head: &[u8]) -> bool {
    head.starts_with(b"PK\x03\x04")
}

const FILE_RULES: [FileRule; 10] = {
    use FileBlockType::{File, Image, Pdf};
    [
        rule("application/pdf", &["pdf"], true, Pdf, Some(|head| head.starts_with(b"%PDF"))),
        rule("image/png", &["png"], true, Image, Some(|head| head.starts_with(b"\x89PNG\r\n\x1a\n"))),
        rule("image/jpeg", &["jpg", "jpeg"], true, Image, Some(|head| head.starts_with(b"\xff\xd8\xff"))),
        rule("image/gif", &["gif"], true, Image, Some(|head| head.starts_with(b"GIF87a") || head.starts_with(b"GIF89a"))),
        rule("image/webp", &["webp"], true, Image, Some(|head| head.starts_with(b"RIFF") && head.get(8..12) == Some(b"WEBP"))),
        rule("application/vnd.openxmlformats-officedocument.wordprocessingml.document", &["docx"], false, File, Some(zip_magic)),
        rule("application/vnd.openxmlformats-officedocument.presentationml.presentation", &["pptx"], false, File, Some(zip_magic)),
        rule("application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", &["xlsx"], false, File, Some(zip_magic)),
        rule("text/plain", &["txt"], false, File, None),
        rule("text/markdown", &["md", "markdown"], false, File, None),
    ]
};

fn rule_for(content_type: &str) -> Option<&'static FileRule> {
    FILE_RULES.iter().find(|rule| rule.content_type == content_type)
}

/// 这种文件在页面里默认显示成的内容块。不支持的类型为 None。
pub fn file_block_type_of(content_type: &str) -> Option<FileBlockType> {
    rule_for(content_type).map(|rule| rule.block)
}

pub fn file_object_key(user_id: &str, file_id: &str) -> String {
    format!("{user_id}/{file_id}")
}

pub fn is_text_file_type(content_type: &str) -> bool {
    rule_for(content_type).is_some_and(|rule| rule.magic.is_none())
}

/// 像图片、压缩包、音视频等二进制文件的开头。
fn binary_head(head: &[u8]) -> bool {
    FILE_RULES.iter().any(|rule| rule.magic.is_some_and(|magic| magic(head)))
        || head.starts_with(b"ID3")
        || matches!(head, [0xff, second, ..] if second & 0xe0 == 0xe0)
        || head.get(4..8) == Some(b"ftyp")
}

fn markup_head(head: &[u8]) -> bool {
    let Ok(text) = std::str::from_utf8(head) else { return false };
    let start = text.trim_start_matches(js::is_space).as_bytes();
    ["<svg", "<html", "<!doctype", "<script", "<?xml"]
        .iter()
        .any(|tag| start.get(..tag.len()).is_some_and(|prefix| prefix.eq_ignore_ascii_case(tag.as_bytes())))
}

/// 内容与声明的类型相符时返回这个类型。`head` 是文件开头的字节，`text_ok` 表示整个文件可以当文字读。
pub fn match_stored_type(declared: &str, head: &[u8], text_ok: bool) -> Option<&'static str> {
    let rule = rule_for(declared)?;
    let matches = match rule.magic {
        Some(magic) => magic(head),
        None => text_ok && !binary_head(head) && !markup_head(head),
    };
    matches.then_some(rule.content_type)
}

/// `Content-Disposition` 的类别。
pub fn file_disposition(content_type: &str) -> &'static str {
    if rule_for(content_type).is_some_and(|rule| rule.inline) { "inline" } else { "attachment" }
}

pub fn file_reference_allowed(block_type: &str, content_type: &str) -> bool {
    rule_for(content_type).is_some_and(|rule| block_type == rule.block.as_str() || block_type == FileBlockType::File.as_str())
}

/// 先看文件名后缀，再看系统给出的类型，都不支持时返回 None。
pub fn upload_content_type(file_name: &str, declared: &str) -> Option<&'static str> {
    let extension = file_name
        .rsplit_once('.')
        .filter(|(stem, extension)| {
            !extension.is_empty() && !extension.contains(['/', '\\']) && !stem.is_empty() && !stem.ends_with(['/', '\\'])
        })
        .map(|(_, extension)| extension.to_lowercase());
    FILE_RULES
        .iter()
        .find(|rule| extension.as_deref().is_some_and(|extension| rule.extensions.contains(&extension)))
        .or_else(|| rule_for(declared))
        .map(|rule| rule.content_type)
}

/// 附件块的三个属性。
#[derive(Debug)]
pub struct FileProps<'a> {
    pub file_id: &'a str,
    pub name: &'a str,
    pub content_type: &'a str,
}

pub fn file_block_props<'a>(props: &'a Object, content: Option<&Value>) -> Result<FileProps<'a>> {
    let text = |key| props.get(key).and_then(Value::as_str);
    let refused = || AppError::validation("File reference is not allowed");
    if content != Some(&Value::Null) || props.len() != 3 {
        return Err(refused());
    }
    let (Some(file_id), Some(name), Some(content_type)) = (text("fileId"), text("name"), text("contentType")) else {
        return Err(refused());
    };
    Ok(FileProps { file_id: super::ids::row_id(file_id)?, name, content_type })
}

#[derive(Debug)]
pub struct FileCreate<'a> {
    pub name: String,
    pub content_type: &'static str,
    pub byte_count: i64,
    pub page_id: Option<&'a str>,
}

fn parse_file_name(value: Option<&Value>) -> Result<String> {
    let name: String =
        value.and_then(Value::as_str).unwrap_or_default().chars().filter(|c| !has_control_character(c.encode_utf8(&mut [0; 4]))).collect();
    if !(1..=MAX_FILE_NAME_LENGTH).contains(&js::code_points(&name)) {
        return invalid("File name is invalid");
    }
    Ok(name)
}

fn parse_file_byte_count(value: Option<&Value>) -> Result<i64> {
    match value.and_then(Value::as_f64).and_then(js::safe_integer) {
        Some(count) if count > MAX_FILE_BYTES => invalid(refusals::FILE_TOO_LARGE),
        Some(count) if count >= 1 => Ok(count),
        _ => invalid(refusals::FILE_SIZE),
    }
}

pub fn parse_file_create(value: &Value) -> Result<FileCreate<'_>> {
    let body = read_record(value, "Invalid file")?;
    if !["name", "contentType", "byteCount"].iter().all(|key| body.has(key)) {
        return invalid("Invalid file");
    }
    let name = parse_file_name(body.get("name"))?;
    let Some(rule) = body.get("contentType").and_then(Value::as_str).and_then(rule_for) else {
        return invalid(refusals::FILE_TYPE);
    };
    let byte_count = parse_file_byte_count(body.get("byteCount"))?;
    let page_id = match body.get("pageId") {
        None | Some(Value::Null) => None,
        page_id => Some(parse_row_id(page_id)?),
    };
    Ok(FileCreate { name, content_type: rule.content_type, byte_count, page_id })
}

/// 内容里所有 `text` 字段的文字，按出现次序一行一段。
pub fn extract_block_text(content: &Value) -> String {
    fn visit<'a>(value: &'a Value, parts: &mut Vec<&'a str>) {
        match value {
            Value::Array(items) => items.iter().for_each(|item| visit(item, parts)),
            Value::Object(record) => {
                parts.extend(record.get("text").and_then(Value::as_str));
                record.iter().filter(|(key, _)| *key != "text").for_each(|(_, item)| visit(item, parts));
            }
            _ => {}
        }
    }
    if let Value::String(text) = content {
        return text.clone();
    }
    let mut parts = Vec::new();
    visit(content, &mut parts);
    parts.join("\n")
}

/// 查询不超过两个字时全文索引查不到，改用 LIKE。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchMode {
    Like,
    Match,
}

#[derive(Debug)]
pub struct SearchQuery {
    pub needle: String,
    pub mode: SearchMode,
    pub pattern: String,
}

pub fn parse_search_query(value: Option<&str>) -> Result<SearchQuery> {
    let Some(needle) = value.filter(|value| !value.is_empty()) else {
        return invalid("Search query is empty");
    };
    let length = js::code_points(needle);
    if length > MAX_SEARCH_QUERY {
        return invalid("Search query is too long");
    }
    let (mode, pattern) = if length <= 2 {
        let escaped = needle.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_");
        (SearchMode::Like, format!("%{escaped}%"))
    } else {
        (SearchMode::Match, format!("\"{}\"", needle.replace('"', "\"\"")))
    };
    Ok(SearchQuery { needle: needle.to_owned(), mode, pattern })
}

/// 命中处前 20 字到后 40 字；没有命中时取开头 80 字。字数按码点计。
pub fn search_snippet(text: &str, needle: &str) -> String {
    let found = text.find(needle).map(|at| js::code_points(text.get(..at).unwrap_or_default()));
    let (start, length) = match found {
        Some(at) => (at.saturating_sub(20), at.min(20) + js::code_points(needle) + 40),
        None => (0, 80),
    };
    text.chars().skip(start).take(length).collect()
}

/// 写进全文索引的文字。索引和原文相同。
pub fn index_text(text: &str) -> &str {
    text
}

#[derive(Debug, PartialEq, Eq)]
pub enum FileTextCommand {
    Failed,
    Scanned,
    Text(String),
}

pub fn parse_file_text_post(content_type: Option<&str>, bytes: &[u8]) -> Result<FileTextCommand> {
    let refused = || AppError::validation("Text body is invalid");
    let media = content_type.and_then(|value| value.split(';').next()).map(|value| js::trim(value).to_lowercase()).unwrap_or_default();
    if !matches!(media.as_str(), "" | "text/plain" | "application/json") {
        return Err(refused());
    }
    let text = std::str::from_utf8(bytes).map_err(|_| refused())?;
    let text = text.strip_prefix('\u{feff}').unwrap_or(text);
    if media == "application/json" {
        let parsed = js::parse_json(text).ok_or_else(refused)?;
        let failed = parsed.as_object().is_some_and(|body| body.len() == 1 && body.get("failed") == Some(&Value::Bool(true)));
        return if failed { Ok(FileTextCommand::Failed) } else { Err(refused()) };
    }
    let text = text.char_indices().nth(MAX_FILE_TEXT_CODE_POINTS).and_then(|(end, _)| text.get(..end)).unwrap_or(text);
    Ok(if js::trim(text).is_empty() { FileTextCommand::Scanned } else { FileTextCommand::Text(text.to_owned()) })
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FileMeta {
    pub id: String,
    pub name: String,
    pub content_type: String,
    pub byte_count: i64,
    pub page_id: Option<String>,
    pub status: FileStatus,
    pub created_at: String,
    pub updated_at: String,
}

#[cfg(test)]
mod tests {
    use super::*;

    fn cases(group: &str) -> Vec<Value> {
        let all = js::parse_json(include_str!("files_cases.json")).unwrap();
        all.get(group).and_then(Value::as_array).unwrap().to_vec()
    }

    fn text<'a>(case: &'a Value, key: &str) -> &'a str {
        case.get(key).and_then(Value::as_str).unwrap()
    }

    fn bytes(case: &Value, key: &str) -> Vec<u8> {
        let items = case.get(key).and_then(Value::as_array).unwrap();
        items.iter().map(|item| item.as_f64().unwrap() as u8).collect()
    }

    /// 成功写成 `[结果]`，拒绝写成错误文字，与生成脚本一致。
    fn outcome<T>(result: Result<T>, value: impl FnOnce(T) -> Value) -> Value {
        match result {
            Ok(found) => Value::Array(vec![value(found)]),
            Err(error) => Value::from(error.to_string()),
        }
    }

    fn object<const N: usize>(fields: [(&str, Value); N]) -> Value {
        let mut object = Object::new();
        fields.into_iter().for_each(|(key, value)| {
            object.set(key, value);
        });
        Value::Object(object)
    }

    #[test]
    fn block_text_and_snippets_match() {
        for case in cases("extract") {
            assert_eq!(extract_block_text(case.get("content").unwrap()), text(&case, "text"), "{case:?}");
        }
        for case in cases("snippet") {
            let found = search_snippet(text(&case, "text"), text(&case, "needle"));
            assert_eq!(found, text(&case, "snippet"), "{case:?}");
        }
    }

    #[test]
    fn stored_types_and_upload_names_match() {
        for case in cases("stored") {
            let text_ok = case.get("textOk").and_then(Value::as_bool).unwrap();
            let found = match_stored_type(text(&case, "declared"), &bytes(&case, "head"), text_ok);
            assert_eq!(Value::from(found), *case.get("type").unwrap(), "{case:?}");
        }
        for case in cases("upload") {
            let found = upload_content_type(text(&case, "name"), text(&case, "declared"));
            assert_eq!(Value::from(found), *case.get("type").unwrap(), "{case:?}");
        }
        for case in cases("disposition") {
            let content_type = text(&case, "type");
            assert_eq!(file_disposition(content_type), text(&case, "disposition"), "{case:?}");
            assert_eq!(is_text_file_type(content_type), case.get("text") == Some(&Value::Bool(true)), "{case:?}");
            let allowed: Vec<Value> =
                FileBlockType::ALL.iter().map(|block| Value::from(file_reference_allowed(block.as_str(), content_type))).collect();
            assert_eq!(Value::Array(allowed), *case.get("allowed").unwrap(), "{case:?}");
        }
    }

    #[test]
    fn request_parsing_matches() {
        for case in cases("create") {
            let found = outcome(parse_file_create(case.get("body").unwrap()), |file| {
                object([
                    ("name", file.name.into()),
                    ("contentType", file.content_type.into()),
                    ("byteCount", (file.byte_count as f64).into()),
                    ("pageId", file.page_id.into()),
                ])
            });
            assert_eq!(found, *case.get("result").unwrap(), "{case:?}");
        }
        for case in cases("props") {
            let props = case.get("props").and_then(Value::as_object).unwrap();
            let found = outcome(file_block_props(props, case.get("content")), |file| {
                object([("fileId", file.file_id.into()), ("name", file.name.into()), ("contentType", file.content_type.into())])
            });
            assert_eq!(found, *case.get("result").unwrap(), "{case:?}");
        }
        for case in cases("search") {
            let found = outcome(parse_search_query(case.get("value").unwrap().as_str()), |query| {
                let mode = if query.mode == SearchMode::Like { "like" } else { "match" };
                object([("needle", query.needle.into()), ("mode", mode.into()), ("pattern", query.pattern.into())])
            });
            assert_eq!(found, *case.get("result").unwrap(), "{case:?}");
        }
        for case in cases("fileText") {
            let content_type = case.get("contentType").unwrap().as_str();
            let found = outcome(parse_file_text_post(content_type, &bytes(&case, "bytes")), |command| match command {
                FileTextCommand::Failed => object([("kind", "failed".into())]),
                FileTextCommand::Scanned => object([("kind", "scanned".into())]),
                FileTextCommand::Text(text) => object([("kind", "text".into()), ("text", text.into())]),
            });
            assert_eq!(found, *case.get("result").unwrap(), "{case:?}");
        }
    }

    #[test]
    fn long_file_text_is_cut_by_code_points() {
        let long = "😀".repeat(MAX_FILE_TEXT_CODE_POINTS + 5);
        let FileTextCommand::Text(kept) = parse_file_text_post(None, long.as_bytes()).unwrap() else {
            panic!("expected text");
        };
        assert_eq!(js::code_points(&kept), MAX_FILE_TEXT_CODE_POINTS);
    }
}
