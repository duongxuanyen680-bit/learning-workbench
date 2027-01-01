use super::User;
use super::blocks::{block_plain_text, restore_row_statements};
use super::db::{Db, Row, Statement, marks};
use super::file_references::FILE_REFERENCES;
use super::pages::{LIVE_COLUMNS, live_page};
use super::paging::{CursorField, CursorPage, encode_cursor, page_args, page_of};
use super::search::{SearchKind, delete_search_for_pages, rebuild_search, search_upsert};
use crate::binds;
use crate::dal::db::Bind;
use crate::domain::pages::{LivePage, TRASH_RETENTION_MS};
use crate::error::{AppError, Result};
use crate::http::ListQuery;
use crate::js;
use crate::runtime::object_store::ObjectStore;
use rusqlite::types::Value;
use serde::Serialize;
use std::collections::HashSet;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashPage {
    id: String,
    parent_id: Option<String>,
    title: String,
    icon: Option<String>,
    deleted_at: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TrashBlock {
    id: String,
    page_id: String,
    page_title: String,
    #[serde(rename = "type")]
    kind: String,
    title: String,
    deleted_at: String,
}

fn trash_block(row: &Row) -> Result<TrashBlock> {
    let kind = row.text("type")?;
    let text = block_plain_text(row.str("content_json")?);
    let title = match js::utf16_slice(js::trim(&text), 0, 80) {
        title if !title.is_empty() => title,
        _ if kind == "databaseBlock" => "内联数据库".to_owned(),
        _ => "内容".to_owned(),
    };
    Ok(TrashBlock {
        id: row.text("id")?,
        page_id: row.text("page_id")?,
        page_title: row.text_or_null("page_title")?.unwrap_or_default(),
        kind,
        title,
        deleted_at: js::iso_time(row.int_or_null("deleted_at")?.unwrap_or(0)),
    })
}

/// 要彻底删除哪些页面。表格的行跟着宿主页一起删，普通子页面改挂到顶层。
struct Doomed<'a> {
    condition: &'a str,
    params: Vec<Value>,
}

fn delete_pages(user: &User, doomed: &Doomed) -> Result<bool> {
    let condition = doomed.condition;
    let cte = format!(
        "WITH RECURSIVE {FILE_REFERENCES}, seed(id) AS (SELECT id FROM pages WHERE user_id = ? AND {condition}),
         doomed(id) AS (
           SELECT id FROM seed
           UNION
           SELECT child.id FROM pages AS child
           JOIN doomed ON child.user_id = ? AND child.parent_id = doomed.id AND child.database_id IS NOT NULL
         )"
    );
    let with_seed = |rest: Vec<Value>| [binds![user.id], doomed.params.clone(), binds![user.id], rest].concat();
    let protected = user.db.exists(
        &format!(
            "{cte}
             SELECT 1 FROM databases WHERE user_id = ? AND placement = 'inline' AND page_id IN doomed
             UNION ALL SELECT 1 FROM pages WHERE user_id = ? AND id IN doomed AND trash_block_id IS NOT NULL
             UNION ALL SELECT 1 FROM page_snapshots WHERE user_id = ? AND page_id IN doomed
             UNION ALL SELECT 1 FROM files f WHERE f.user_id = ? AND f.page_id IN doomed
               AND EXISTS (SELECT 1 FROM file_refs r WHERE r.user_id = f.user_id AND r.file_id = f.id AND r.page_id NOT IN doomed)
             LIMIT 1"
        ),
        with_seed(binds![user.id, user.id, user.id, user.id]),
    )?;
    if protected {
        return Err(AppError::conflict("Page has protected references"));
    }
    let keys = user.db.all(
        &format!("{cte} SELECT r2_key FROM files WHERE user_id = ? AND page_id IN (SELECT id FROM doomed)"),
        with_seed(binds![user.id]),
        |row| row.text("r2_key"),
    )?;

    // 清掉上下级关系之后，靠 purge_pages 记住要删哪些页。
    let token = js::random_uuid();
    let ids = "(SELECT id FROM purge_pages WHERE token = ?)";
    let owned = format!("(SELECT id FROM databases WHERE user_id = ? AND page_id IN {ids})");
    let by_page =
        |table: &str| Statement::new(format!("DELETE FROM {table} WHERE user_id = ? AND page_id IN {ids}"), binds![user.id, token]);
    let by_database = |table: &str| {
        Statement::new(format!("DELETE FROM {table} WHERE user_id = ? AND database_id IN {owned}"), binds![user.id, user.id, token])
    };
    let statements = vec![
        Statement::new(format!("{cte} INSERT INTO purge_pages (token, id) SELECT ?, id FROM doomed"), with_seed(binds![token])),
        by_page("page_properties"),
        Statement::new(
            format!(
                "DELETE FROM page_properties WHERE user_id = ? AND property_id IN (
                   SELECT prop.id FROM database_properties AS prop
                   JOIN databases AS owned ON owned.user_id = prop.user_id AND owned.id = prop.database_id
                   WHERE owned.user_id = ? AND owned.page_id IN {ids})"
            ),
            binds![user.id, user.id, token],
        ),
        by_database("database_views"),
        by_database("database_properties"),
        by_database("csv_imports"),
        by_page("databases"),
        Statement::new(
            format!("DELETE FROM page_links WHERE user_id = ? AND (source_page_id IN {ids} OR target_page_id IN {ids})"),
            binds![user.id, token, token],
        ),
        Statement::new(
            format!(
                "DELETE FROM page_snapshot_blocks WHERE user_id = ? AND snapshot_id IN (
                   SELECT id FROM page_snapshots WHERE user_id = ? AND page_id IN {ids})"
            ),
            binds![user.id, user.id, token],
        ),
        by_page("page_snapshots"),
        by_page("blocks"),
        by_page("search_docs"),
        by_page("files"),
        Statement::new(format!("UPDATE pages SET parent_id = NULL WHERE user_id = ? AND id IN {ids}"), binds![user.id, token]),
        Statement::new(
            format!(
                "UPDATE pages SET parent_id = NULL
                 WHERE user_id = ? AND database_id IS NULL
                   AND id NOT IN (SELECT id FROM pages WHERE user_id = ? AND {condition})
                   AND parent_id IN (SELECT id FROM pages WHERE user_id = ? AND {condition})"
            ),
            [binds![user.id, user.id], doomed.params.clone(), binds![user.id], doomed.params.clone()].concat(),
        ),
        Statement::new(
            "INSERT OR IGNORE INTO page_deletions (user_id, id, updated_at) SELECT ?, id, ? FROM purge_pages WHERE token = ?",
            binds![user.id, user.now, token],
        ),
        Statement::new(format!("DELETE FROM pages WHERE user_id = ? AND id IN {ids}"), binds![user.id, token]),
        Statement::new("DELETE FROM purge_pages WHERE token = ?", binds![token]),
    ];
    let removed = user.db.batch(statements)?;
    for key in keys {
        user.objects.delete(&key)?;
    }
    Ok(removed.iter().rev().nth(1).is_some_and(|count| *count > 0))
}

/// 删除这些删除根，连同一起删掉的子块。
fn delete_block_roots(user: &User, roots: &[String]) -> Result<()> {
    let marks = marks(roots.len());
    let group = format!("(id IN ({marks}) OR trashed_root IN ({marks}))");
    let params = |owners: Vec<Value>| owners.into_iter().chain(roots.iter().chain(roots).map(Bind::bind)).collect();
    user.db.batch(vec![
        Statement::new(
            format!(
                "DELETE FROM page_links WHERE user_id = ? AND source_block_id IN (SELECT id FROM blocks WHERE user_id = ? AND {group})"
            ),
            params(binds![user.id, user.id]),
        ),
        Statement::new(
            format!(
                "DELETE FROM search_docs WHERE user_id = ? AND kind = 'block'
                   AND doc_id IN (SELECT id FROM blocks WHERE user_id = ? AND {group})"
            ),
            params(binds![user.id, user.id]),
        ),
        Statement::new(format!("DELETE FROM blocks WHERE user_id = ? AND deleted_at IS NOT NULL AND {group}"), params(binds![user.id])),
    ])?;
    Ok(())
}

fn purge_expired(user: &User) -> Result<()> {
    let cutoff = user.now - TRASH_RETENTION_MS;
    let pages =
        user.db.all("SELECT id FROM pages WHERE user_id = ? AND deleted_at < ? AND id = trashed_root", binds![user.id, cutoff], |row| {
            row.text("id")
        })?;
    for id in pages {
        let doomed = Doomed { condition: "trashed_root = ? AND deleted_at < ?", params: binds![id, cutoff] };
        match delete_pages(user, &doomed) {
            // 还被引用的页面留在回收站。
            Ok(_) | Err(AppError::Conflict(_)) => {}
            Err(error) => return Err(error),
        }
    }
    let blocks = user.db.all(
        "SELECT id FROM blocks
         WHERE user_id = ? AND deleted_at IS NOT NULL AND deleted_at < ? AND trashed_root = id
           AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.user_id = blocks.user_id
             AND b.trashed_root = blocks.id AND b.type = 'databaseBlock')",
        binds![user.id, cutoff],
        |row| row.text("id"),
    )?;
    if blocks.is_empty() { Ok(()) } else { delete_block_roots(user, &blocks) }
}

/// 清掉所有用户在回收站里放满期限的页面。
pub fn purge_expired_pages(db: &Db, objects: &ObjectStore, now: i64) -> Result<()> {
    let cutoff = now - TRASH_RETENTION_MS;
    let users = db.all(
        "SELECT user_id FROM pages WHERE deleted_at IS NOT NULL AND deleted_at < ?
         UNION SELECT user_id FROM blocks WHERE deleted_at IS NOT NULL AND deleted_at < ?",
        binds![cutoff, cutoff],
        |row| row.text("user_id"),
    )?;
    users.iter().try_for_each(|id| purge_expired(&User { db, objects, id, now }))
}

/// 把页面和它的子页面移进回收站。页面不存在时为 false。
pub fn move_page_to_trash(user: &User, id: &str) -> Result<bool> {
    let ids = user.db.all(
        "WITH RECURSIVE subtree(id) AS (
           SELECT id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
           UNION ALL
           SELECT child.id FROM pages child
           JOIN subtree ON child.user_id = ? AND child.parent_id = subtree.id AND child.deleted_at IS NULL
         )
         UPDATE pages
         SET deleted_at = ?, trashed_root = ?, create_key = NULL, updated_at = ?, version = version + 1
         WHERE user_id = ? AND id IN (SELECT id FROM subtree) RETURNING id",
        binds![user.id, id, user.id, user.now, id, user.now, user.id],
        |row| row.text("id"),
    )?;
    if let Some(drop) = delete_search_for_pages(user, &ids) {
        user.db.batch(vec![drop])?;
    }
    Ok(!ids.is_empty())
}

pub fn list_trash(user: &User, query: &ListQuery) -> Result<CursorPage<TrashPage>> {
    let page = page_args(query, [CursorField::Time, CursorField::Id])?;
    let resumed = page.start.is_some();
    let [time, after] = page.start.unwrap_or_default();
    let time = time.parse::<i64>().unwrap_or(0);
    purge_expired(user)?;
    let rows = user.db.all(
        "SELECT id, parent_id, title, icon, deleted_at FROM pages
         WHERE user_id = ? AND deleted_at IS NOT NULL AND trashed_root = id AND is_template = 0
           AND (? = 0 OR deleted_at < ? OR (deleted_at = ? AND id > ?))
         ORDER BY deleted_at DESC, id ASC LIMIT ?",
        binds![user.id, resumed, time, time, after, page.page_size + 1],
        |row| {
            let deleted_at = row.int("deleted_at")?;
            let page = TrashPage {
                id: row.text("id")?,
                parent_id: row.text_or_null("parent_id")?,
                title: row.text("title")?,
                icon: row.text_or_null("icon")?,
                deleted_at: js::iso_time(deleted_at),
            };
            Ok((page, deleted_at))
        },
    )?;
    Ok(page_of(rows, page.page_size, |(page, deleted_at)| encode_cursor(&[&deleted_at.to_string(), &page.id]), |(page, _)| page))
}

const TRASH_BLOCK: &str = "SELECT b.id, b.page_id, b.type, b.content_json, b.deleted_at, b.trashed_root,
         p.title AS page_title, p.deleted_at AS page_deleted
       FROM blocks AS b LEFT JOIN pages AS p ON p.user_id = b.user_id AND p.id = b.page_id";

pub fn list_trash_blocks(user: &User) -> Result<Vec<TrashBlock>> {
    user.db.all(
        &format!(
            "{TRASH_BLOCK} WHERE b.user_id = ? AND b.deleted_at IS NOT NULL AND b.trashed_root = b.id
               AND COALESCE(p.is_template, 0) = 0
             ORDER BY b.deleted_at DESC, b.id ASC"
        ),
        binds![user.id],
        trash_block,
    )
}

pub fn restore_trash_block(user: &User, id: &str) -> Result<Option<TrashBlock>> {
    let found = user.db.first(&format!("{TRASH_BLOCK} WHERE b.user_id = ? AND b.id = ?"), binds![user.id, id], |row| {
        Ok((trash_block(row)?, row.is_null("deleted_at")?, row.text_or_null("trashed_root")?, !row.is_null("page_deleted")?))
    })?;
    let Some((block, is_live, root, host_deleted)) = found else { return Ok(None) };
    if is_live {
        return Ok(Some(block));
    }
    if root.as_deref() != Some(id) {
        return Ok(None);
    }
    if host_deleted {
        return Err(AppError::conflict("Host page is in the trash"));
    }
    // 整页都是表格的页面不显示正文，恢复出来的块没有地方可看。
    let host_is_database = user
        .db
        .exists("SELECT 1 FROM databases WHERE user_id = ? AND page_id = ? AND placement = 'page'", binds![user.id, block.page_id])?;
    if host_is_database {
        return Err(AppError::conflict("Host page is a database"));
    }
    let group = user.db.all(
        "SELECT id, page_id, parent_block_id, content_json FROM blocks
         WHERE user_id = ? AND trashed_root = ? AND deleted_at IS NOT NULL",
        binds![user.id, id],
        |row| Ok((row.text("id")?, row.text("page_id")?, row.text_or_null("parent_block_id")?, row.text("content_json")?)),
    )?;
    assert_parents_live(user, &block.page_id, group.iter().map(|(id, _, parent, _)| (id.as_str(), parent.as_deref())))?;

    let mut statements = vec![
        Statement::new(
            "UPDATE blocks SET deleted_at = NULL, trashed_root = NULL, updated_at = ?, version = version + 1
             WHERE user_id = ? AND trashed_root = ? AND deleted_at IS NOT NULL",
            binds![user.now, user.id, id],
        ),
        // 读取之后别处可能已经清掉它，这时整批回滚。
        Statement::new(super::ROLLBACK_IF_UNCHANGED, vec![]),
    ];
    for (id, page, _, content) in &group {
        statements.push(search_upsert(user, SearchKind::Block, id, Some(page), &block_plain_text(content)));
    }
    if block.kind == "databaseBlock" {
        statements.extend(restore_row_statements(user, id, user.now)?);
    }
    user.db.batch(statements)?;
    Ok(Some(block))
}

/// 上级块不在这次恢复里时必须还在页面上，否则恢复后整页读不出来。
fn assert_parents_live<'a>(user: &User, page: &str, group: impl Iterator<Item = (&'a str, Option<&'a str>)> + Clone) -> Result<()> {
    let restoring: HashSet<&str> = group.clone().map(|(id, _)| id).collect();
    let parents: HashSet<&str> = group.filter_map(|(_, parent)| parent).filter(|parent| !restoring.contains(parent)).collect();
    if parents.is_empty() {
        return Ok(());
    }
    let mut params = binds![user.id, page];
    params.extend(parents.iter().map(Bind::bind));
    let sql =
        format!("SELECT id FROM blocks WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL AND id IN ({})", marks(parents.len()));
    let live = user.db.all(&sql, params, |row| row.text("id"))?;
    if live.len() < parents.len() { Err(AppError::conflict("Parent block is in the trash")) } else { Ok(()) }
}

/// 块已经不在时也算删除成功。
pub fn purge_trash_block(user: &User, id: &str) -> Result<bool> {
    let found = user.db.first("SELECT user_id, deleted_at, trashed_root FROM blocks WHERE id = ?", binds![id], |row| {
        let mine = row.str("user_id")? == user.id && !row.is_null("deleted_at")?;
        Ok(mine && row.text_or_null("trashed_root")?.as_deref() == Some(id))
    })?;
    match found {
        None => return Ok(true),
        Some(false) => return Ok(false),
        Some(true) => {}
    }
    let linked = "SELECT 1 FROM blocks WHERE user_id = ? AND trashed_root = ? AND type = 'databaseBlock'";
    if user.db.exists(linked, binds![user.id, id])? {
        return Err(AppError::conflict("Page has protected references"));
    }
    delete_block_roots(user, &[id.to_owned()])?;
    Ok(true)
}

/// 是回收站里的一个删除根时返回它的上级页面。
fn trash_root_parent(user: &User, id: &str) -> Result<Option<Option<String>>> {
    user.db.first(
        "SELECT parent_id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NOT NULL AND trashed_root = id",
        binds![user.id, id],
        |row| row.text_or_null("parent_id"),
    )
}

/// 恢复页面和一起删掉的子页面。上级页面不在了就放到顶层。
pub fn restore_page(user: &User, id: &str) -> Result<Option<LivePage>> {
    let Some(parent) = trash_root_parent(user, id)? else { return Ok(None) };
    let restored = user.db.all(
        &format!(
            "UPDATE pages
             SET parent_id = CASE
                   WHEN id = ? AND ? IS NOT NULL AND NOT EXISTS (
                     SELECT 1 FROM pages AS live_parent
                     WHERE live_parent.user_id = ? AND live_parent.id = ? AND live_parent.deleted_at IS NULL
                   ) THEN NULL ELSE parent_id END,
                 deleted_at = NULL, trashed_root = NULL, trash_block_id = NULL, updated_at = ?, version = version + 1
             WHERE user_id = ? AND trashed_root = ? RETURNING {LIVE_COLUMNS}"
        ),
        binds![id, parent, user.id, parent, user.now, user.id, id],
        live_page,
    )?;
    let ids: Vec<String> = restored.iter().map(|page| page.id.clone()).collect();
    rebuild_search(user, &ids)?;
    Ok(restored.into_iter().find(|page| page.id == id))
}

pub fn purge_page(user: &User, id: &str) -> Result<bool> {
    if trash_root_parent(user, id)?.is_none() {
        return Ok(false);
    }
    delete_pages(user, &Doomed { condition: "trashed_root = ?", params: binds![id] })
}
