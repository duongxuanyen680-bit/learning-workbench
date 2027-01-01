//! 游标分页。游标是各排序字段用换行连接后的 base64url。

use crate::domain::ids::is_row_id;
use crate::error::{AppError, Result, invalid};
use crate::http::{BAD_PAGE_SIZE, ListQuery, MAX_PAGE_SIZE};
use crate::js;
use base64::Engine;
use base64::engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig};
use serde::Serialize;

const MAX_CURSOR: usize = 768;

/// 解码时不检查末尾多余的位，与 atob 一致。
const BASE64_URL: GeneralPurpose = GeneralPurpose::new(
    &base64::alphabet::URL_SAFE,
    GeneralPurposeConfig::new()
        .with_encode_padding(false)
        .with_decode_padding_mode(DecodePaddingMode::RequireNone)
        .with_decode_allow_trailing_bits(true),
);

#[derive(Debug, Clone, Copy)]
pub enum CursorField {
    Id,
    SortKey,
    /// 毫秒时间戳，最多 15 位。
    Time,
    /// 父级编号，空表示顶层。
    Parent,
    /// 变更的种类。
    ChangeKind,
}

impl CursorField {
    fn accepts(self, text: &str) -> bool {
        match self {
            Self::Id => is_row_id(text),
            Self::SortKey => !text.is_empty() && text.bytes().all(|b| b.is_ascii_alphanumeric()),
            Self::Time => {
                text == "0" || ((1..=15).contains(&text.len()) && !text.starts_with('0') && text.bytes().all(|b| b.is_ascii_digit()))
            }
            Self::Parent => text.is_empty() || is_row_id(text),
            Self::ChangeKind => matches!(text, "block" | "file" | "page"),
        }
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CursorPage<T> {
    pub items: Vec<T>,
    pub next_cursor: Option<String>,
}

pub struct PageArgs<const N: usize> {
    pub page_size: usize,
    /// 上一页最后一行的排序字段。从头开始时为 None。
    pub start: Option<[String; N]>,
}

pub fn encode_cursor(fields: &[&str]) -> String {
    BASE64_URL.encode(fields.join("\n"))
}

pub fn page_args<const N: usize>(query: &ListQuery, fields: [CursorField; N]) -> Result<PageArgs<N>> {
    let page_size = query.page_size.unwrap_or(MAX_PAGE_SIZE);
    if !(1..=MAX_PAGE_SIZE).contains(&page_size) {
        return invalid(BAD_PAGE_SIZE);
    }
    let start = query.cursor.as_deref().filter(|cursor| !cursor.is_empty()).map(|cursor| decode(cursor, fields)).transpose()?;
    Ok(PageArgs { page_size: page_size as usize, start })
}

fn decode<const N: usize>(cursor: &str, fields: [CursorField; N]) -> Result<[String; N]> {
    let bytes = if cursor.len() > MAX_CURSOR { None } else { BASE64_URL.decode(cursor).ok() };
    bytes
        .and_then(|bytes| js::decode_utf8(&bytes).split('\n').map(str::to_owned).collect::<Vec<_>>().try_into().ok())
        .filter(|values: &[String; N]| values.iter().zip(fields).all(|(value, field)| field.accepts(value)))
        .ok_or_else(|| AppError::validation("Invalid cursor"))
}

/// 查询时多取一行；多出来的那行说明还有下一页，游标取自本页最后一行。
pub fn page_of<R, T>(mut rows: Vec<R>, page_size: usize, cursor_of: impl FnOnce(&R) -> String, into: impl FnMut(R) -> T) -> CursorPage<T> {
    let more = rows.len() > page_size;
    rows.truncate(page_size);
    let next_cursor = rows.last().filter(|_| more).map(cursor_of);
    CursorPage { items: rows.into_iter().map(into).collect(), next_cursor }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cursors_round_trip_and_reject_bad_fields() {
        let query = |cursor: &str| ListQuery { cursor: Some(cursor.into()), page_size: None };
        let cursor = encode_cursor(&["", "a0", "page-1"]);
        let fields = [CursorField::Parent, CursorField::SortKey, CursorField::Id];
        assert_eq!(page_args(&query(&cursor), fields).unwrap().start.unwrap(), ["", "a0", "page-1"]);
        assert!(page_args(&query(&cursor), [CursorField::Id]).is_err());
        assert!(page_args(&query("a"), [CursorField::Id]).is_err());
        assert!(page_args(&query("YQ=="), [CursorField::Id]).is_err());
        assert!(page_args(&query(&encode_cursor(&["01"])), [CursorField::Time]).is_err());
        assert!(page_args(&query(""), [CursorField::Id]).unwrap().start.is_none());
    }
}
