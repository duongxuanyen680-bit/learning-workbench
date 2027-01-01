use crate::domain::dates::DAY_MS;
use crate::domain::ids::{parse_optional_row_id, parse_row_id};
use crate::domain::values::read_record;
use crate::error::{AppError, Result, invalid};
use crate::js::{self, Object, Value};
use crate::text_enum;
use serde::Serialize;

const MAX_PAGE_TITLE_LENGTH: usize = 2000;
const MAX_PAGE_ICON_LENGTH: usize = 32;
pub const TRASH_RETENTION_DAYS: i64 = 30;
pub const TRASH_RETENTION_MS: i64 = TRASH_RETENTION_DAYS * DAY_MS;

pub fn parse_page_title(value: Option<&Value>) -> Result<String> {
    let title = value.and_then(Value::as_str).ok_or_else(|| AppError::validation("Title must be a string"))?;
    if js::code_points(title) > MAX_PAGE_TITLE_LENGTH { invalid("Title is too long") } else { Ok(title.to_owned()) }
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LivePage {
    pub id: String,
    pub parent_id: Option<String>,
    pub title: String,
    pub icon: Option<String>,
    pub is_favorite: bool,
    pub created_at: String,
    pub updated_at: String,
    pub version: i64,
}

text_enum!(TemplateKind { Page = "page", Database = "database" });
text_enum!(SnapshotSource { Auto = "auto", Manual = "manual" });

pub struct PageCreate {
    pub title: String,
    pub icon: Option<String>,
    pub parent_id: Option<String>,
    pub template_id: Option<String>,
}

/// 外层 None 表示不改；`icon` 内层 None 表示去掉图标。
pub struct PagePatch {
    pub title: Option<String>,
    pub icon: Option<Option<String>>,
}

pub struct PageMove {
    pub parent_id: Option<String>,
    pub before_id: Option<String>,
}

pub struct InsertTemplate {
    pub template_id: String,
    pub after_block_id: Option<String>,
}

pub enum TemplateCreate {
    Page {
        title: String,
    },
    /// 表格的行模板。
    Database {
        title: String,
        database_id: String,
    },
}

fn page_body(value: &Value) -> Result<&Object> {
    read_record(value, "Invalid page")
}

fn parse_icon(value: &Value) -> Result<Option<String>> {
    match value {
        Value::Null => Ok(None),
        Value::String(icon) if icon.is_empty() => Ok(None),
        Value::String(icon) if js::code_points(icon) > MAX_PAGE_ICON_LENGTH => invalid("Icon is too long"),
        Value::String(icon) => Ok(Some(icon.to_string())),
        _ => invalid("Icon must be a string"),
    }
}

fn required_title(body: &Object) -> Result<String> {
    if body.has("title") { parse_page_title(body.get("title")) } else { invalid("Title is required") }
}

pub fn parse_page_create(value: &Value) -> Result<PageCreate> {
    let body = page_body(value)?;
    Ok(PageCreate {
        title: required_title(body)?,
        icon: body.get("icon").map(parse_icon).transpose()?.flatten(),
        parent_id: parse_optional_row_id(body.get("parentId"))?,
        template_id: parse_optional_row_id(body.get("templateId"))?,
    })
}

pub fn parse_page_patch(value: &Value) -> Result<PagePatch> {
    let body = page_body(value)?;
    let title = body.get("title").map(|title| parse_page_title(Some(title))).transpose()?;
    let icon = body.get("icon").map(parse_icon).transpose()?;
    if title.is_none() && icon.is_none() {
        return invalid("Page update needs a title or an icon");
    }
    Ok(PagePatch { title, icon })
}

pub fn parse_page_move(value: &Value) -> Result<PageMove> {
    let body = page_body(value)?;
    if !body.has("parentId") {
        return invalid("parentId is required");
    }
    Ok(PageMove { parent_id: parse_optional_row_id(body.get("parentId"))?, before_id: parse_optional_row_id(body.get("beforeId"))? })
}

/// 收藏排在哪一页之前。None 表示最后。
pub fn parse_favorite_place(value: &Value) -> Result<Option<String>> {
    parse_optional_row_id(page_body(value)?.get("beforeId"))
}

pub fn parse_insert_template(value: &Value) -> Result<InsertTemplate> {
    let body = page_body(value)?;
    if !body.has("templateId") || !body.has("afterBlockId") {
        return invalid("Invalid insert");
    }
    Ok(InsertTemplate {
        template_id: parse_row_id(body.get("templateId"))?.to_owned(),
        after_block_id: parse_optional_row_id(body.get("afterBlockId"))?,
    })
}

pub fn parse_template_create(value: &Value) -> Result<TemplateCreate> {
    let body = page_body(value)?;
    let Some(kind) = body.get("kind").and_then(Value::as_str).and_then(TemplateKind::parse) else { return invalid("Invalid template") };
    let title = required_title(body)?;
    match (kind, body.get("databaseId")) {
        (TemplateKind::Page, Some(Value::Null)) => Ok(TemplateCreate::Page { title }),
        (TemplateKind::Database, id @ Some(Value::String(_))) => {
            Ok(TemplateCreate::Database { title, database_id: parse_row_id(id)?.to_owned() })
        }
        _ => invalid("Invalid template"),
    }
}

pub fn parse_snapshot_source(value: &Value) -> Result<SnapshotSource> {
    let source = page_body(value)?.get("source").and_then(Value::as_str);
    source.and_then(SnapshotSource::parse).ok_or_else(|| AppError::validation("Invalid snapshot"))
}
