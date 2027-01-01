use crate::domain::dates::DAY_MS;
use crate::error::{AppError, Result, invalid};
use crate::js::{self, Value};
use serde::Serialize;

const MAX_PAGE_TITLE_LENGTH: usize = 2000;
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
