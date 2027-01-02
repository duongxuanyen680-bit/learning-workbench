use crate::error::{Result, invalid};
use crate::js::Value;

pub const DEFAULT_USER_ID: &str = "usr_default";

/// `/^[A-Za-z0-9_-]{1,80}$/`
pub fn is_row_id(text: &str) -> bool {
    (1..=80).contains(&text.len()) && text.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-')
}

pub fn row_id(text: &str) -> Result<&str> {
    if is_row_id(text) { Ok(text) } else { invalid("Invalid id") }
}

/// 请求体里的编号。没有这个字段时也按格式错误拒绝。
pub fn parse_row_id(value: Option<&Value>) -> Result<&str> {
    row_id(value.and_then(Value::as_str).unwrap_or_default())
}

/// 请求体里可以为 null 的编号。
pub fn parse_optional_row_id(value: Option<&Value>) -> Result<Option<String>> {
    match value {
        None | Some(Value::Null) => Ok(None),
        value => parse_row_id(value).map(|id| Some(id.to_owned())),
    }
}

/// `Idempotency-Key` 头部。没带时为 None。
pub fn create_key(value: Option<&str>) -> Result<Option<String>> {
    match value {
        Some(key) if !is_row_id(key) => invalid("Invalid idempotency key"),
        key => Ok(key.map(str::to_owned)),
    }
}
