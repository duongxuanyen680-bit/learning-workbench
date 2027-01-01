use super::blocks::{StoredBlock, block_plain_text, linked_database_id, live_blocks, replace_block_link_statements, stored_block};
use super::db::{Row, Statement, marks};
use super::page_copy::assert_copy_limit;
use super::pages::get_page;
use super::paging::{CursorField, CursorPage, encode_cursor, page_args, page_of};
use super::search::{SearchKind, search_upsert};
use super::{BIND_CHUNK, User, sha256_hex};
use crate::binds;
use crate::dal::db::Bind;
use crate::domain::blocks::{PageBlock, read_block_content};
use crate::domain::dates::{day_number, today_taipei};
use crate::domain::pages::{LivePage, SnapshotSource};
use crate::error::{AppError, Result};
use crate::http::ListQuery;
use crate::js;
use serde::Serialize;
use std::collections::{HashMap, HashSet};

const MAX_SNAPSHOTS: usize = 30;
const SNAPSHOT_DAY_LIMIT: i64 = 30;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotHead {
    id: String,
    created_at: String,
    source: SnapshotSource,
}

#[derive(Serialize)]
pub struct SnapshotSaved {
    #[serde(flatten)]
    head: SnapshotHead,
    /// 内容和已有的一份相同时不再存，为 false。
    saved: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotDetail {
    #[serde(flatten)]
    head: SnapshotHead,
    title: Option<String>,
    icon: Option<String>,
    blocks: Vec<PageBlock>,
    next_cursor: Option<String>,
}

fn snapshot_head(row: &Row) -> Result<SnapshotHead> {
    Ok(SnapshotHead { id: row.text("id")?, created_at: row.iso("created_at")?, source: row.parsed("source", SnapshotSource::parse)? })
}

/// 已有的快照存着这个摘要，字段和顺序都不能变。
fn content_hash(page: &LivePage, blocks: &[StoredBlock]) -> String {
    #[derive(Serialize)]
    #[serde(rename_all = "camelCase")]
    struct Block<'a> {
        id: &'a str,
        parent_block_id: Option<&'a str>,
        sort_key: &'a str,
        #[serde(rename = "type")]
        kind: &'a str,
        content_json: &'a str,
    }
    #[derive(Serialize)]
    struct Payload<'a> {
        title: &'a str,
        icon: Option<&'a str>,
        blocks: Vec<Block<'a>>,
    }
    let blocks = blocks.iter().map(|block| Block {
        id: &block.id,
        parent_block_id: block.parent_block_id.as_deref(),
        sort_key: &block.sort_key,
        kind: &block.kind,
        content_json: &block.content_json,
    });
    sha256_hex(&js::to_json(&Payload { title: &page.title, icon: page.icon.as_deref(), blocks: blocks.collect() }))
}

/// 留下最新 30 份，更早的在 30 天内每天留一份。返回该删的。
fn outdated_snapshots(mut heads: Vec<(i64, String)>, now: i64, protect: Option<&str>) -> Result<Vec<String>> {
    heads.sort_by(|a, b| b.cmp(a));
    let today = day_number(&today_taipei(now)?)?;
    let mut seen = HashSet::new();
    let mut outdated = Vec::new();
    for (index, (created_at, id)) in heads.into_iter().enumerate() {
        let day = today_taipei(created_at)?;
        let recent = today - day_number(&day)? < SNAPSHOT_DAY_LIMIT;
        let first_of_day = seen.insert(day);
        if index >= MAX_SNAPSHOTS && !(first_of_day && recent) && protect != Some(id.as_str()) {
            outdated.push(id);
        }
    }
    Ok(outdated)
}

fn same_content(user: &User, page_id: &str, hash: &str) -> Result<Option<SnapshotSaved>> {
    let head = user.db.first(
        "SELECT id, created_at, source FROM page_snapshots
         WHERE user_id = ? AND page_id = ? AND content_hash = ? ORDER BY created_at DESC, id DESC LIMIT 1",
        binds![user.id, page_id, hash],
        snapshot_head,
    )?;
    Ok(head.map(|head| SnapshotSaved { head, saved: false }))
}

/// 存一份当前内容。`protect` 是清理旧快照时不能删的那一份。
pub fn take_snapshot(user: &User, page_id: &str, source: SnapshotSource, protect: Option<&str>) -> Result<Option<SnapshotSaved>> {
    let Some(page) = get_page(user, page_id)? else { return Ok(None) };
    let blocks = live_blocks(user, page_id)?;
    assert_copy_limit(&blocks)?;
    let hash = content_hash(&page, &blocks);
    if let Some(existing) = same_content(user, page_id, &hash)? {
        return Ok(Some(existing));
    }
    let id = js::random_uuid();
    let mut heads =
        user.db.all("SELECT id, created_at FROM page_snapshots WHERE user_id = ? AND page_id = ?", binds![user.id, page_id], |row| {
            Ok((row.int("created_at")?, row.text("id")?))
        })?;
    heads.push((user.now, id.clone()));
    let mut outdated = outdated_snapshots(heads, user.now, protect)?;
    outdated.retain(|old| *old != id);

    let mut statements = vec![Statement::new(
        "INSERT INTO page_snapshots (user_id, id, page_id, created_at, source, content_hash, title, icon) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        binds![user.id, id, page_id, user.now, source, hash, page.title, page.icon],
    )];
    statements.extend(blocks.iter().map(|block| {
        Statement::new(
            "INSERT INTO page_snapshot_blocks (user_id, snapshot_id, block_id, parent_block_id, sort_key, type, content_json)
             VALUES (?, ?, ?, ?, ?, ?, ?)",
            binds![user.id, id, block.id, block.parent_block_id, block.sort_key, block.kind, block.content_json],
        )
    }));
    for group in outdated.chunks(BIND_CHUNK) {
        let marks = marks(group.len());
        let ids = || group.iter().map(Bind::bind);
        statements.push(Statement::new(
            format!("DELETE FROM page_snapshot_blocks WHERE user_id = ? AND snapshot_id IN ({marks})"),
            binds![user.id].into_iter().chain(ids()).collect(),
        ));
        statements.push(Statement::new(
            format!("DELETE FROM page_snapshots WHERE user_id = ? AND page_id = ? AND id IN ({marks})"),
            binds![user.id, page_id].into_iter().chain(ids()).collect(),
        ));
    }
    match user.db.batch(statements) {
        // 同时存了两次相同内容，用先写进去的那份。
        Err(error) if error.is_constraint() => same_content(user, page_id, &hash)?.map(Some).ok_or(error),
        Err(error) => Err(error),
        Ok(_) => Ok(Some(SnapshotSaved { head: SnapshotHead { id, created_at: js::iso_time(user.now), source }, saved: true })),
    }
}

pub fn list_snapshots(user: &User, page_id: &str, query: &ListQuery) -> Result<Option<CursorPage<SnapshotHead>>> {
    if get_page(user, page_id)?.is_none() {
        return Ok(None);
    }
    let page = page_args(query, [CursorField::Time, CursorField::Id])?;
    let resumed = page.start.is_some();
    let [time, after] = page.start.unwrap_or_default();
    let time = time.parse::<i64>().unwrap_or(0);
    let rows = user.db.all(
        "SELECT id, created_at, source FROM page_snapshots
         WHERE user_id = ? AND page_id = ?
           AND (? = 0 OR created_at < ? OR (created_at = ? AND id < ?))
         ORDER BY created_at DESC, id DESC LIMIT ?",
        binds![user.id, page_id, resumed, time, time, after, page.page_size + 1],
        |row| Ok((snapshot_head(row)?, row.int("created_at")?)),
    )?;
    Ok(Some(page_of(rows, page.page_size, |(head, time)| encode_cursor(&[&time.to_string(), &head.id]), |(head, _)| head)))
}

pub fn get_snapshot(user: &User, page_id: &str, id: &str, query: &ListQuery) -> Result<Option<SnapshotDetail>> {
    if get_page(user, page_id)?.is_none() {
        return Ok(None);
    }
    let header = user.db.first(
        "SELECT id, created_at, source, title, icon FROM page_snapshots WHERE user_id = ? AND id = ? AND page_id = ?",
        binds![user.id, id, page_id],
        |row| Ok((snapshot_head(row)?, row.text_or_null("title")?, row.text_or_null("icon")?)),
    )?;
    let Some((head, title, icon)) = header else { return Ok(None) };
    let page = page_args(query, [CursorField::Parent, CursorField::SortKey, CursorField::Id])?;
    let [parent, key, after] = page.start.unwrap_or_default();
    let rows = user.db.all(
        "SELECT block_id, parent_block_id, sort_key, type, content_json FROM page_snapshot_blocks
         WHERE user_id = ? AND snapshot_id = ?
           AND (COALESCE(parent_block_id, '') > ?
             OR (COALESCE(parent_block_id, '') = ? AND (sort_key > ? OR (sort_key = ? AND block_id > ?))))
         ORDER BY COALESCE(parent_block_id, ''), sort_key, block_id LIMIT ?",
        binds![user.id, id, parent, parent, key, key, after, page.page_size + 1],
        |row| {
            let (props, content) = read_block_content(row.json("content_json")?);
            Ok(PageBlock {
                id: row.text("block_id")?,
                parent_block_id: row.text_or_null("parent_block_id")?,
                sort_key: row.text("sort_key")?,
                kind: row.text("type")?,
                props,
                content,
                version: 1,
                updated_at: head.created_at.clone(),
            })
        },
    )?;
    let cursor = |block: &PageBlock| encode_cursor(&[block.parent_block_id.as_deref().unwrap_or(""), &block.sort_key, &block.id]);
    let blocks = page_of(rows, page.page_size, cursor, |block| block);
    Ok(Some(SnapshotDetail { head, title, icon, blocks: blocks.items, next_cursor: blocks.next_cursor }))
}

type LinkedDatabases = HashMap<String, Option<String>>;

fn linked_databases(blocks: &[StoredBlock]) -> LinkedDatabases {
    let linked = blocks.iter().filter(|block| block.kind == "databaseBlock");
    linked.map(|block| (block.id.clone(), linked_database_id(&block.kind, &block.content_json))).collect()
}

pub fn restore_snapshot(user: &User, page_id: &str, id: &str) -> Result<bool> {
    let Some(page) = get_page(user, page_id)? else { return Ok(false) };
    let header = user.db.first(
        "SELECT title, icon FROM page_snapshots WHERE user_id = ? AND id = ? AND page_id = ?",
        binds![user.id, id, page_id],
        |row| Ok((row.text_or_null("title")?, row.text_or_null("icon")?)),
    )?;
    let Some((title, icon)) = header else { return Ok(false) };
    let snapshot = user.db.all(
        "SELECT block_id AS id, parent_block_id, sort_key, type, content_json FROM page_snapshot_blocks WHERE user_id = ? AND snapshot_id = ?",
        binds![user.id, id],
        stored_block,
    )?;
    let live = live_blocks(user, page_id)?;
    // 快照只存了内联表格的指向，没有存表格内容，所以必须还是页面上的那几个。
    let (current, wanted) = (linked_databases(&live), linked_databases(&snapshot));
    let mismatch = || AppError::conflict("Database block does not match");
    if current.len() != wanted.len() {
        return Err(mismatch());
    }
    let missing_file = user.db.exists(
        "SELECT 1 FROM page_snapshot_blocks b
         LEFT JOIN files f ON f.user_id = b.user_id AND f.id = json_extract(b.content_json, '$.props.fileId') AND f.status = 'ready'
         WHERE b.user_id = ? AND b.snapshot_id = ? AND json_extract(b.content_json, '$.props.fileId') IS NOT NULL
           AND f.id IS NULL LIMIT 1",
        binds![user.id, id],
    )?;
    if missing_file {
        return Err(AppError::conflict("Missing snapshot attachment"));
    }
    if wanted != current || wanted.values().any(Option::is_none) {
        return Err(mismatch());
    }
    let latest = user.db.first(
        "SELECT content_hash FROM page_snapshots WHERE user_id = ? AND page_id = ? ORDER BY created_at DESC, id DESC LIMIT 1",
        binds![user.id, page_id],
        |row| row.text("content_hash"),
    )?;
    if latest != Some(content_hash(&page, &live)) {
        take_snapshot(user, page_id, SnapshotSource::Auto, Some(id))?;
    }
    // 包括回收站里的块：同一编号只能改，不能再插入。
    let present: HashSet<String> = user
        .db
        .all("SELECT id FROM blocks WHERE user_id = ? AND page_id = ?", binds![user.id, page_id], |row| row.text("id"))?
        .into_iter()
        .collect();

    let mut statements = Vec::new();
    for block in &snapshot {
        statements.push(if present.contains(&block.id) {
            Statement::new(
                "UPDATE blocks SET parent_block_id = ?, sort_key = ?, position = 0, type = ?, content_json = ?,
                   updated_at = ?, version = version + 1, deleted_at = NULL, trashed_root = NULL
                 WHERE user_id = ? AND page_id = ? AND id = ?",
                binds![block.parent_block_id, block.sort_key, block.kind, block.content_json, user.now, user.id, page_id, block.id],
            )
        } else {
            Statement::new(
                "INSERT INTO blocks (user_id, id, page_id, parent_block_id, sort_key, position, type, content_json, updated_at, version)
                 VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 1)",
                binds![user.id, block.id, page_id, block.parent_block_id, block.sort_key, block.kind, block.content_json, user.now],
            )
        });
        statements.push(search_upsert(user, SearchKind::Block, &block.id, Some(page_id), &block_plain_text(&block.content_json)));
        statements.extend(replace_block_link_statements(user, page_id, &block.id, &block.content_json));
    }
    let kept: HashSet<&str> = snapshot.iter().map(|block| block.id.as_str()).collect();
    for block in live.iter().filter(|block| !kept.contains(block.id.as_str())) {
        statements.extend([
            Statement::new("DELETE FROM search_docs WHERE user_id = ? AND kind = 'block' AND doc_id = ?", binds![user.id, block.id]),
            Statement::new("DELETE FROM page_links WHERE user_id = ? AND source_block_id = ?", binds![user.id, block.id]),
            Statement::new("DELETE FROM blocks WHERE user_id = ? AND page_id = ? AND id = ?", binds![user.id, page_id, block.id]),
        ]);
    }
    if let Some(title) = title {
        statements.push(Statement::new(
            "UPDATE pages SET title = ?, icon = ?, updated_at = ?, version = version + 1 WHERE user_id = ? AND id = ? AND deleted_at IS NULL",
            binds![title, icon, user.now, user.id, page_id],
        ));
        statements.push(search_upsert(user, SearchKind::Page, page_id, Some(page_id), &title));
    }
    user.db.batch(statements)?;
    Ok(true)
}
