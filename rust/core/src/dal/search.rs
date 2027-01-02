//! 全文索引 `search_docs` 的写入、重建和查询。

use std::collections::HashMap;

use serde::Serialize;

use super::User;
use super::db::{Bind, Statement, marks};
use crate::domain::blocks::read_block_content;
use crate::domain::files::{MAX_SEARCH_RESULTS, SearchMode, SearchQuery, extract_block_text, index_text, search_snippet};
use crate::error::Result;
use crate::text_enum;

text_enum!(SearchKind { Page = "page", Block = "block", File = "file" });

/// 写入一条索引。文字为空时删除这条索引。
pub fn search_upsert(user: &User, kind: SearchKind, doc_id: &str, page_id: Option<&str>, text: &str) -> Statement {
    let indexed = index_text(text);
    if indexed.is_empty() {
        return Statement::new(
            "DELETE FROM search_docs WHERE user_id = ? AND kind = ? AND doc_id = ?",
            crate::binds![user.id, kind, doc_id],
        );
    }
    Statement::new(
        "INSERT INTO search_docs (user_id, kind, doc_id, page_id, text)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_id, kind, doc_id) DO UPDATE SET page_id = excluded.page_id, text = excluded.text",
        crate::binds![user.id, kind, doc_id, page_id, indexed],
    )
}

/// `user.id` 后面接一串编号。
fn user_and_ids(user: &User, ids: &[String]) -> Vec<rusqlite::types::Value> {
    std::iter::once(user.id.bind()).chain(ids.iter().map(Bind::bind)).collect()
}

/// 删除这些页面的页面和块索引，附件的保留。没有页面时为 None。
pub fn delete_search_for_pages(user: &User, page_ids: &[String]) -> Option<Statement> {
    (!page_ids.is_empty()).then(|| {
        let sql = format!("DELETE FROM search_docs WHERE user_id = ? AND page_id IN ({}) AND kind <> 'file'", marks(page_ids.len()));
        Statement::new(sql, user_and_ids(user, page_ids))
    })
}

/// 按现有的页面、块和附件重写这些页面的索引。附件已经提取出的正文保留。
pub fn rebuild_search(user: &User, page_ids: &[String]) -> Result<()> {
    if page_ids.is_empty() {
        return Ok(());
    }
    let pages = marks(page_ids.len());
    let titles = user.db.all(
        &format!("SELECT id, title FROM pages WHERE user_id = ? AND deleted_at IS NULL AND id IN ({pages})"),
        user_and_ids(user, page_ids),
        |row| Ok((row.text("id")?, row.text("title")?)),
    )?;
    let blocks = user.db.all(
        &format!("SELECT id, page_id, content_json FROM blocks WHERE user_id = ? AND deleted_at IS NULL AND page_id IN ({pages})"),
        user_and_ids(user, page_ids),
        |row| Ok((row.text("id")?, row.text("page_id")?, row.json("content_json")?)),
    )?;
    let files = user.db.all(
        &format!(
            "SELECT id, page_id, name FROM files WHERE user_id = ? AND status = 'ready' AND name IS NOT NULL AND page_id IN ({pages})"
        ),
        user_and_ids(user, page_ids),
        |row| Ok((row.text("id")?, row.text("page_id")?, row.text("name")?)),
    )?;
    let mut kept = HashMap::new();
    if !files.is_empty() {
        let ids: Vec<String> = files.iter().map(|(id, ..)| id.clone()).collect();
        let sql = format!(
            "SELECT d.doc_id AS doc_id, d.text AS text
             FROM search_docs d
             JOIN file_text t ON t.user_id = d.user_id AND t.file_id = d.doc_id
             WHERE d.user_id = ? AND d.kind = 'file' AND t.state = 'done' AND d.doc_id IN ({})",
            marks(ids.len())
        );
        kept.extend(user.db.all(&sql, user_and_ids(user, &ids), |row| Ok((row.text("doc_id")?, row.text("text")?)))?);
    }
    let delete = format!("DELETE FROM search_docs WHERE user_id = ? AND page_id IN ({pages})");
    let mut statements = vec![Statement::new(delete, user_and_ids(user, page_ids))];
    let upsert = |kind, id: &str, page: &str, text: &str| (!text.is_empty()).then(|| search_upsert(user, kind, id, Some(page), text));
    statements.extend(titles.iter().filter_map(|(id, title)| upsert(SearchKind::Page, id, id, title)));
    statements.extend(
        blocks
            .into_iter()
            .filter_map(|(id, page, stored)| upsert(SearchKind::Block, &id, &page, &extract_block_text(&read_block_content(stored).1))),
    );
    statements.extend(files.iter().filter_map(|(id, page, name)| upsert(SearchKind::File, id, page, kept.get(id).unwrap_or(name))));
    user.db.batch(statements)?;
    Ok(())
}

/// 回收站里和模板里的内容不出现在结果里。
const LIVE_SEARCH: &str = "(
  (d.kind = 'file' AND (
    d.page_id IS NULL OR EXISTS (
      SELECT 1 FROM pages AS live
      WHERE live.user_id = d.user_id AND live.id = d.page_id AND live.deleted_at IS NULL AND live.is_template = 0
    )
  ))
  OR (d.kind = 'page' AND EXISTS (
    SELECT 1 FROM pages AS live
    WHERE live.user_id = d.user_id AND live.id = d.doc_id AND live.deleted_at IS NULL AND live.is_template = 0
  ))
  OR (d.kind = 'block' AND EXISTS (
    SELECT 1 FROM pages AS live
    WHERE live.user_id = d.user_id AND live.id = d.page_id AND live.deleted_at IS NULL AND live.is_template = 0
  ) AND EXISTS (
    SELECT 1 FROM blocks AS live_block
    WHERE live_block.user_id = d.user_id AND live_block.id = d.doc_id AND live_block.deleted_at IS NULL
  ))
)";

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchHit {
    pub kind: SearchKind,
    pub id: String,
    pub page_id: Option<String>,
    pub title: String,
    pub snippet: String,
}

/// 命中超过这个数时按主键顺序逐条核对，凑够一页就停；命中少时先取出全部命中再排序。两种走法结果相同。
const MANY_MATCHES: usize = 500;

fn has_many_matches(user: &User, pattern: &str) -> Result<bool> {
    let sql = "SELECT 1 FROM search_fts WHERE search_fts MATCH ? LIMIT 1 OFFSET ?";
    user.db.exists(sql, crate::binds![pattern, MANY_MATCHES])
}

/// 汉字没有大小写，含有这些字就等于全文索引命中。
fn is_han_only(needle: &str) -> bool {
    needle.chars().all(|c| ('\u{4e00}'..='\u{9fff}').contains(&c))
}

pub fn search(user: &User, query: &SearchQuery) -> Result<Vec<SearchHit>> {
    // 索引里的文件文字是文件名加正文，标题只取文件名。
    let title = "CASE d.kind
        WHEN 'block' THEN COALESCE((SELECT p.title FROM pages p WHERE p.user_id = d.user_id AND p.id = d.page_id), '')
        WHEN 'file' THEN COALESCE((SELECT f.name FROM files f WHERE f.user_id = d.user_id AND f.id = d.doc_id), '')
        ELSE d.text END";
    let select = format!("SELECT d.kind, d.doc_id, d.page_id, d.text, {title} AS title");
    let (from, params) = match query.mode {
        // 全文索引会略过空字符，LIKE 遇到空字符就停，所以带空字符的文字仍然查索引。
        SearchMode::Match if is_han_only(&query.needle) && has_many_matches(user, &query.pattern)? => (
            "FROM search_docs d INDEXED BY sqlite_autoindex_search_docs_1
             WHERE d.user_id = ? AND (d.text LIKE ?
               OR (instr(d.text, char(0)) > 0 AND d.rowid IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ?)))",
            crate::binds![user.id, format!("%{}%", query.needle), query.pattern, MAX_SEARCH_RESULTS],
        ),
        SearchMode::Match if has_many_matches(user, &query.pattern)? => (
            "FROM search_docs d INDEXED BY sqlite_autoindex_search_docs_1
             WHERE d.user_id = ? AND d.rowid IN (SELECT rowid FROM search_fts WHERE search_fts MATCH ?)",
            crate::binds![user.id, query.pattern, MAX_SEARCH_RESULTS],
        ),
        SearchMode::Match => (
            "FROM search_fts JOIN search_docs d ON d.rowid = search_fts.rowid WHERE search_fts MATCH ? AND d.user_id = ?",
            crate::binds![query.pattern, user.id, MAX_SEARCH_RESULTS],
        ),
        SearchMode::Like => (
            "FROM search_docs d WHERE d.user_id = ? AND d.text LIKE ? ESCAPE '\\'",
            crate::binds![user.id, query.pattern, MAX_SEARCH_RESULTS],
        ),
    };
    let sql = format!("{select} {from} AND {LIVE_SEARCH} ORDER BY d.kind, d.doc_id LIMIT ?");
    user.db.all(&sql, params, |row| {
        Ok(SearchHit {
            kind: row.parsed("kind", SearchKind::parse)?,
            id: row.text("doc_id")?,
            page_id: row.text_or_null("page_id")?,
            title: row.text("title")?,
            snippet: search_snippet(row.str("text")?, &query.needle),
        })
    })
}
