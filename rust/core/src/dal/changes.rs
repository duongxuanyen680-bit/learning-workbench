use super::User;
use super::paging::{CursorField, CursorPage, encode_cursor, page_args, page_of};
use crate::binds;
use crate::error::Result;
use crate::http::ListQuery;
use crate::js;
use crate::text_enum;
use serde::Serialize;

text_enum!(ChangeKind { Block = "block", File = "file", Page = "page" });

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChangeRow {
    pub kind: ChangeKind,
    pub id: String,
    pub updated_at: String,
    pub deleted: bool,
}

/// `since` 毫秒起改动过的页面、内容块和附件，按时间排列。
pub fn list_changes(user: &User, since: i64, query: &ListQuery) -> Result<CursorPage<ChangeRow>> {
    let page = page_args(query, [CursorField::Time, CursorField::ChangeKind, CursorField::Id])?;
    let resumed = page.start.is_some();
    let [time, kind, id] = page.start.unwrap_or_default();
    let time = time.parse::<i64>().unwrap_or(0);
    let rows = user.db.all(
        "SELECT kind, id, updated_at, deleted FROM (
           SELECT 'page' AS kind, id, updated_at, CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END AS deleted
           FROM pages WHERE user_id = ? AND updated_at >= ?
           UNION ALL
           SELECT 'block' AS kind, id, updated_at, CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END AS deleted
           FROM blocks WHERE user_id = ? AND updated_at >= ?
           UNION ALL
           SELECT 'file' AS kind, id, COALESCE(updated_at, 0) AS updated_at, 0 AS deleted
           FROM files WHERE user_id = ? AND COALESCE(updated_at, 0) >= ?
           UNION ALL
           SELECT 'page' AS kind, id, updated_at, 1 AS deleted
           FROM page_deletions WHERE user_id = ? AND updated_at >= ?
         ) AS change_row
         WHERE (? = 0 OR updated_at > ? OR (updated_at = ? AND kind > ?) OR (updated_at = ? AND kind = ? AND id > ?))
         ORDER BY updated_at, kind, id LIMIT ?",
        binds![
            user.id,
            since,
            user.id,
            since,
            user.id,
            since,
            user.id,
            since,
            resumed,
            time,
            time,
            kind,
            time,
            kind,
            id,
            page.page_size + 1
        ],
        |row| Ok((row.parsed("kind", ChangeKind::parse)?, row.text("id")?, row.int("updated_at")?, row.int("deleted")? == 1)),
    )?;
    Ok(page_of(
        rows,
        page.page_size,
        |(kind, id, updated_at, _)| encode_cursor(&[&updated_at.to_string(), kind.as_str(), id]),
        |(kind, id, updated_at, deleted)| ChangeRow { kind, id, updated_at: js::iso_time(updated_at), deleted },
    ))
}
