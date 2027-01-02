//! 反向链接：哪些页面的正文提到了这一页。

use serde::Serialize;

use super::User;
use super::pages::get_page;
use super::paging::{CursorField, CursorPage, encode_cursor, page_args, page_of};
use crate::domain::blocks::read_block_content;
use crate::error::{AppError, Result};
use crate::http::ListQuery;
use crate::js::{self, Value};

const SNIPPET_LIMIT: usize = 160;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Backlink {
    pub page_id: String,
    pub title: String,
    pub snippet: String,
}

fn collect_snippet<'a>(value: &'a Value, parts: &mut Vec<&'a str>) {
    match value {
        Value::String(text) => parts.push(text),
        Value::Array(items) => items.iter().for_each(|item| collect_snippet(item, parts)),
        Value::Object(record) if record.get("type").and_then(Value::as_str) != Some("pageMention") => {
            parts.extend(record.get("text").and_then(Value::as_str));
            for (key, child) in record.iter() {
                if !matches!(key, "text" | "styles" | "props" | "type") && !matches!(child, Value::String(_)) {
                    collect_snippet(child, parts);
                }
            }
        }
        _ => {}
    }
}

/// 引用块正文的前两行，最多 160 个字。
fn block_snippet(content_json: &str) -> String {
    let Some(stored) = js::parse_json(content_json) else { return String::new() };
    let (_, content) = read_block_content(stored);
    let mut parts = Vec::new();
    collect_snippet(&content, &mut parts);
    let joined = parts.concat();
    let lines = joined.split('\n').take(2).collect::<Vec<_>>().join("\n");
    if lines.chars().nth(SNIPPET_LIMIT).is_none() {
        return lines;
    }
    lines.chars().take(SNIPPET_LIMIT - 1).chain(['…']).collect()
}

/// 页面不存在时为 None。
pub fn list_backlinks(user: &User, page_id: &str, query: &ListQuery) -> Result<Option<CursorPage<Backlink>>> {
    if get_page(user, page_id)?.is_none() {
        return Ok(None);
    }
    let args = page_args(query, [CursorField::Time, CursorField::Id])?;
    // 游标格式已经检查过，最多 15 位数字。
    let start = args
        .start
        .map(|[stamp, id]| Ok::<_, AppError>((stamp.parse::<i64>().map_err(|_| AppError::validation("Invalid cursor"))?, id)))
        .transpose()?;
    let (stamp, after_id) = start.as_ref().map_or((0, ""), |(stamp, id)| (*stamp, id));
    let rows = user.db.all(
        "SELECT source.id AS page_id, source.title AS title, source.updated_at AS updated_at,
                (
                  SELECT block.content_json
                  FROM blocks AS block
                  JOIN page_links AS inner_link
                    ON inner_link.user_id = block.user_id
                   AND inner_link.source_block_id = block.id
                  WHERE block.user_id = source.user_id
                    AND block.page_id = source.id
                    AND block.deleted_at IS NULL
                    AND inner_link.target_page_id = ?
                    AND inner_link.source_page_id = source.id
                  ORDER BY block.updated_at DESC, block.id DESC
                  LIMIT 1
                ) AS content_json
         FROM page_links AS link
         JOIN pages AS source
           ON source.user_id = link.user_id
          AND source.id = link.source_page_id
          AND source.deleted_at IS NULL
          AND source.is_template = 0
         JOIN blocks AS block
           ON block.user_id = link.user_id
          AND block.id = link.source_block_id
          AND block.page_id = source.id
          AND block.deleted_at IS NULL
         WHERE link.user_id = ?
           AND link.target_page_id = ?
           AND link.source_page_id != link.target_page_id
           AND (
             ? IS NULL
             OR source.updated_at < ?
             OR (source.updated_at = ? AND source.id < ?)
           )
         GROUP BY source.id, source.user_id, source.title, source.updated_at
         ORDER BY source.updated_at DESC, source.id DESC
         LIMIT ?",
        crate::binds![page_id, user.id, page_id, start.as_ref().map(|_| 0), stamp, stamp, after_id, args.page_size + 1],
        |row| {
            let backlink = Backlink {
                page_id: row.text("page_id")?,
                title: row.text("title")?,
                snippet: block_snippet(&row.text_or_null("content_json")?.unwrap_or_default()),
            };
            Ok((row.int("updated_at")?, backlink))
        },
    )?;
    let cursor_of = |(updated, link): &(i64, Backlink)| encode_cursor(&[&updated.to_string(), &link.page_id]);
    Ok(Some(page_of(rows, args.page_size, cursor_of, |(_, link)| link)))
}
