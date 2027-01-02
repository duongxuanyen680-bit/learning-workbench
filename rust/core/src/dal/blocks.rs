//! 内容块的读取、保存，以及跟着块走的页面链接和搜索索引。

use std::collections::{HashMap, HashSet};

use super::User;
use super::db::{Bind, Row, Statement, marks};
use super::paging::{CursorField, CursorPage, encode_cursor, page_args, page_of};
use super::search::{SearchKind, search_upsert};
use crate::domain::blocks::{
    BlockDiff, BlockSnapshot, BlockType, PageBlock, PlannedUpsert, mention_page_ids, plan_block_diff, read_block_content,
};
use crate::domain::files::{extract_block_text, file_reference_allowed, index_text};
use crate::error::{Result, invalid};
use crate::http::ListQuery;
use crate::js::{self, Object, Value};

/// 库里的一个内容块，内容是未解析的 JSON 文字。
#[derive(Debug, Clone, PartialEq)]
pub struct StoredBlock {
    pub id: String,
    pub parent_block_id: Option<String>,
    pub sort_key: String,
    pub kind: String,
    pub content_json: String,
}

pub fn stored_block(row: &Row) -> Result<StoredBlock> {
    Ok(StoredBlock {
        id: row.text("id")?,
        parent_block_id: row.text_or_null("parent_block_id")?,
        sort_key: row.text("sort_key")?,
        kind: row.text("type")?,
        content_json: row.text("content_json")?,
    })
}

pub fn live_blocks(user: &User, page_id: &str) -> Result<Vec<StoredBlock>> {
    user.db.all(
        "SELECT id, parent_block_id, sort_key, type, content_json
         FROM blocks
         WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL
         ORDER BY COALESCE(parent_block_id, ''), sort_key, id",
        crate::binds![user.id, page_id],
        stored_block,
    )
}

/// 属性里的一个文字值。
fn prop<'a>(props: &'a Object, key: &str) -> Option<&'a str> {
    props.get(key).and_then(Value::as_str)
}

/// databaseBlock 指向的表格编号，其他块为 None。
pub fn linked_database_id(kind: &str, content_json: &str) -> Option<String> {
    if kind != BlockType::DatabaseBlock.as_str() {
        return None;
    }
    let (props, _) = read_block_content(js::parse_json(content_json)?);
    prop(&props, "databaseId").map(str::to_owned)
}

pub fn replace_block_link_statements(user: &User, page_id: &str, block_id: &str, content_json: &str) -> Vec<Statement> {
    let parsed = js::parse_json(content_json).unwrap_or(Value::Null);
    let delete = Statement::new("DELETE FROM page_links WHERE user_id = ? AND source_block_id = ?", crate::binds![user.id, block_id]);
    let inserts = mention_page_ids(&parsed).into_iter().map(|target| {
        Statement::new(
            "INSERT INTO page_links (user_id, source_page_id, source_block_id, target_page_id)
             SELECT ?, ?, ?, ?
             WHERE EXISTS (
               SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
             )",
            crate::binds![user.id, page_id, block_id, target, user.id, page_id],
        )
    });
    std::iter::once(delete).chain(inserts).collect()
}

pub fn copied_block_statements(user: &User, page_id: &str, blocks: &[StoredBlock], timestamp: i64) -> Vec<Statement> {
    blocks
        .iter()
        .flat_map(|block| {
            let insert = Statement::new(
                "INSERT INTO blocks (
                   user_id, id, page_id, parent_block_id, sort_key, position, type, content_json, updated_at, version
                 )
                 SELECT ?, ?, ?, ?, ?, 0, ?, ?, ?, 1
                 WHERE EXISTS (
                   SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
                 )",
                crate::binds![
                    user.id,
                    block.id,
                    page_id,
                    block.parent_block_id,
                    block.sort_key,
                    block.kind,
                    block.content_json,
                    timestamp,
                    user.id,
                    page_id
                ],
            );
            std::iter::once(insert).chain(replace_block_link_statements(user, page_id, &block.id, &block.content_json))
        })
        .collect()
}

/// 内容读不出来时是空文字。
pub fn block_plain_text(content_json: &str) -> String {
    js::parse_json(content_json).map_or_else(String::new, |stored| extract_block_text(&read_block_content(stored).1))
}

/// 与页面写入放在同一事务中，页面和搜索索引一起成功或一起回滚。页面没有写入时不留索引。
pub fn index_written_page(user: &User, page_id: &str, title: Option<&str>, blocks: &[StoredBlock]) -> Vec<Statement> {
    let upsert = |kind: SearchKind, doc_id: &str, text: &str| {
        let indexed = index_text(text);
        if indexed.is_empty() {
            return search_upsert(user, kind, doc_id, Some(page_id), "");
        }
        Statement::new(
            "INSERT INTO search_docs (user_id, kind, doc_id, page_id, text)
             SELECT ?, ?, ?, ?, ?
             WHERE EXISTS (SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL)
             ON CONFLICT (user_id, kind, doc_id) DO UPDATE SET page_id = excluded.page_id, text = excluded.text",
            crate::binds![user.id, kind, doc_id, page_id, indexed, user.id, page_id],
        )
    };
    let title = title.map(|title| upsert(SearchKind::Page, page_id, title));
    let blocks = blocks.iter().map(|block| upsert(SearchKind::Block, &block.id, &block_plain_text(&block.content_json)));
    title.into_iter().chain(blocks).collect()
}

/// 删掉表格块时，表格里的行页面一起进回收站。
fn trash_rows_for_block(user: &User, database_id: &str, block_id: &str, timestamp: i64) -> [Statement; 2] {
    [
        Statement::new(
            "DELETE FROM search_docs
             WHERE user_id = ? AND page_id IN (
               SELECT id FROM pages WHERE user_id = ? AND database_id = ? AND deleted_at IS NULL
             )",
            crate::binds![user.id, user.id, database_id],
        ),
        Statement::new(
            "UPDATE pages
             SET deleted_at = ?, trashed_root = id, trash_block_id = ?, create_key = NULL, updated_at = ?, version = version + 1
             WHERE user_id = ? AND database_id = ? AND deleted_at IS NULL",
            crate::binds![timestamp, block_id, timestamp, user.id, database_id],
        ),
    ]
}

pub fn restore_row_statements(user: &User, block_id: &str, timestamp: i64) -> Result<Vec<Statement>> {
    let rows = user.db.all(
        "SELECT id, title FROM pages
         WHERE user_id = ? AND trash_block_id = ? AND deleted_at IS NOT NULL AND trashed_root = id",
        crate::binds![user.id, block_id],
        |row| Ok((row.text("id")?, row.text("title")?)),
    )?;
    let restore = Statement::new(
        "UPDATE pages
         SET deleted_at = NULL, trashed_root = NULL, trash_block_id = NULL, updated_at = ?, version = version + 1
         WHERE user_id = ? AND trash_block_id = ? AND deleted_at IS NOT NULL AND trashed_root = id",
        crate::binds![timestamp, user.id, block_id],
    );
    let index = rows.iter().map(|(id, title)| search_upsert(user, SearchKind::Page, id, Some(id), title));
    Ok(std::iter::once(restore).chain(index).collect())
}

fn page_exists(user: &User, page_id: &str) -> Result<bool> {
    user.db.exists("SELECT id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL", crate::binds![user.id, page_id])
}

fn page_block(row: &Row) -> Result<PageBlock> {
    let (props, content) = read_block_content(row.json("content_json")?);
    Ok(PageBlock {
        id: row.text("id")?,
        parent_block_id: row.text_or_null("parent_block_id")?,
        sort_key: row.text("sort_key")?,
        kind: row.text("type")?,
        props,
        content,
        version: row.int("version")?,
        updated_at: row.iso("updated_at")?,
    })
}

/// 页面不存在时为 None。
pub fn list_page_blocks(user: &User, page_id: &str, query: &ListQuery) -> Result<Option<CursorPage<PageBlock>>> {
    if !page_exists(user, page_id)? {
        return Ok(None);
    }
    let args = page_args(query, [CursorField::Parent, CursorField::SortKey, CursorField::Id])?;
    let [after_parent, after_key, after_id] = args.start.unwrap_or_default();
    let blocks = user.db.all(
        "SELECT id, parent_block_id, sort_key, type, content_json, version, updated_at
         FROM blocks
         WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL
           AND (
             COALESCE(parent_block_id, '') > ?
             OR (
               COALESCE(parent_block_id, '') = ?
               AND (sort_key > ? OR (sort_key = ? AND id > ?))
             )
           )
         ORDER BY COALESCE(parent_block_id, ''), sort_key, id
         LIMIT ?",
        crate::binds![user.id, page_id, after_parent, after_parent, after_key, after_key, after_id, args.page_size + 1],
        page_block,
    )?;
    let cursor_of = |last: &PageBlock| encode_cursor(&[last.parent_block_id.as_deref().unwrap_or(""), &last.sort_key, &last.id]);
    Ok(Some(page_of(blocks, args.page_size, cursor_of, |block| block)))
}

/// 保存一批改动，返回写入后的块。页面不存在或改到了别处的块时为 None。
/// 版本在读取之后又变了时整批回滚，返回约束错误。
pub fn apply_block_diff(user: &User, page_id: &str, diff: BlockDiff) -> Result<Option<Vec<PageBlock>>> {
    if !page_exists(user, page_id)? {
        return Ok(None);
    }
    let mut stored_content = HashMap::new();
    let existing = user.db.all(
        "SELECT id, parent_block_id, version, type, content_json, deleted_at
         FROM blocks
         WHERE user_id = ? AND page_id = ?",
        crate::binds![user.id, page_id],
        |row| {
            let id = row.text("id")?;
            let kind = row.text("type")?;
            stored_content.insert(id.clone(), (kind.clone(), row.text("content_json")?));
            Ok(BlockSnapshot {
                id,
                parent_block_id: row.text_or_null("parent_block_id")?,
                kind,
                version: row.int("version")?,
                deleted: !row.is_null("deleted_at")?,
            })
        },
    )?;
    let mut params: Vec<_> = diff.ids().map(|id| id.bind()).collect();
    let sql = format!("SELECT id FROM blocks WHERE id IN ({}) AND NOT (user_id = ? AND page_id = ?)", marks(params.len()));
    params.extend(crate::binds![user.id, page_id]);
    let foreign: HashSet<String> = user.db.all(&sql, params, |row| row.text("id"))?.into_iter().collect();
    let Some(plan) = plan_block_diff(&existing, &foreign, diff)? else {
        return Ok(None);
    };
    assert_file_references(user, page_id, &plan.upserts)?;
    assert_database_blocks(user, page_id, &plan.upserts)?;
    // 改动 0 行的写入也算批内成功，这条语句让版本对不上时整批回滚。
    let rollback = || {
        Statement::new(
            "INSERT INTO blocks (user_id, id, page_id, position, type, content_json)
             SELECT NULL, NULL, NULL, NULL, NULL, NULL
             WHERE changes() = 0",
            vec![],
        )
    };
    let mut statements = Vec::new();
    for item in &plan.deletes {
        if let Some((kind, content_json)) = stored_content.get(&item.id)
            && let Some(database) = linked_database_id(kind, content_json).filter(|id| !id.is_empty())
        {
            statements.extend(trash_rows_for_block(user, &database, &item.id, user.now));
        }
        statements.extend([
            Statement::new(
                "UPDATE blocks
                 SET deleted_at = ?, trashed_root = ?, version = version + 1
                 WHERE user_id = ? AND page_id = ? AND id = ? AND version = ? AND deleted_at IS NULL",
                crate::binds![user.now, item.trashed_root, user.id, page_id, item.id, item.base_version],
            ),
            rollback(),
            search_upsert(user, SearchKind::Block, &item.id, Some(page_id), ""),
        ]);
    }
    for item in &plan.upserts {
        let block = &item.block;
        if item.restore && block.kind == BlockType::DatabaseBlock {
            statements.extend(restore_row_statements(user, &block.id, user.now)?);
        }
        let parent = &block.parent_block_id;
        let kind = block.kind.as_str();
        statements.push(match item.previous_version {
            // 主键是 (user_id, id)。别人已经用了这个编号时不写入。
            None => Statement::new(
                "INSERT INTO blocks (
                   user_id, id, page_id, parent_block_id, sort_key, position, type, content_json, updated_at, version
                 )
                 SELECT ?, ?, ?, ?, ?, 0, ?, ?, ?, 1
                 WHERE NOT EXISTS (SELECT 1 FROM blocks WHERE id = ?)",
                crate::binds![user.id, block.id, page_id, parent, block.sort_key, kind, block.content_json, user.now, block.id],
            ),
            // 移进和移出回收站都会让 version 加一，所以版本对得上就说明删除状态没变过。
            Some(previous) => Statement::new(
                "UPDATE blocks
                 SET parent_block_id = ?, sort_key = ?, position = 0, type = ?, content_json = ?,
                     updated_at = ?, version = version + 1, deleted_at = NULL, trashed_root = NULL
                 WHERE user_id = ? AND page_id = ? AND id = ? AND version = ?",
                crate::binds![parent, block.sort_key, kind, block.content_json, user.now, user.id, page_id, block.id, previous],
            ),
        });
        statements.push(rollback());
        statements.push(search_upsert(user, SearchKind::Block, &block.id, Some(page_id), &extract_block_text(&block.content)));
        statements.extend(replace_block_link_statements(user, page_id, &block.id, &block.content_json));
    }
    user.db.batch(statements)?;
    let updated_at = js::iso_time(user.now);
    Ok(Some(
        plan.upserts
            .into_iter()
            .map(|item| {
                let version = item.version();
                let block = item.block;
                PageBlock {
                    id: block.id,
                    parent_block_id: block.parent_block_id,
                    sort_key: block.sort_key,
                    kind: block.kind.as_str().to_owned(),
                    props: block.props,
                    content: block.content,
                    version,
                    updated_at: updated_at.clone(),
                }
            })
            .collect(),
    ))
}

/// 这些块现在存着的类型和属性。
fn stored_props(user: &User, page_id: &str, upserts: &[&PlannedUpsert]) -> Result<HashMap<String, (String, Object)>> {
    let sql = format!("SELECT id, type, content_json FROM blocks WHERE user_id = ? AND page_id = ? AND id IN ({})", marks(upserts.len()));
    let mut params = crate::binds![user.id, page_id];
    params.extend(upserts.iter().map(|item| item.block.id.bind()));
    let rows =
        user.db.all(&sql, params, |row| Ok((row.text("id")?, (row.text("type")?, read_block_content(row.json("content_json")?).0))))?;
    Ok(rows.into_iter().collect())
}

/// 附件块只能指向自己的、传完了的、类型对得上的文件。原样保留指向已删除文件的块可以。
fn assert_file_references(user: &User, page_id: &str, upserts: &[PlannedUpsert]) -> Result<()> {
    let linked: Vec<&PlannedUpsert> = upserts.iter().filter(|item| item.block.kind.holds_file()).collect();
    if linked.is_empty() {
        return Ok(());
    }
    let previous = stored_props(user, page_id, &linked)?;
    for item in linked {
        let file_id = prop(&item.block.props, "fileId").unwrap_or_default();
        let claimed = prop(&item.block.props, "contentType").unwrap_or_default();
        let kind = item.block.kind.as_str();
        let file = user.db.first(
            "SELECT content_type, status FROM files WHERE user_id = ? AND id = ?",
            crate::binds![user.id, file_id],
            |row| Ok((row.text("content_type")?, row.text("status")?)),
        )?;
        let allowed = match &file {
            Some((content_type, status)) => status == "ready" && claimed == content_type && file_reference_allowed(kind, content_type),
            None => previous.get(&item.block.id).is_some_and(|(previous_kind, props)| {
                prop(props, "fileId") == Some(file_id) && previous_kind == kind && claimed == prop(props, "contentType").unwrap_or_default()
            }),
        };
        if !allowed {
            return invalid("File reference is not allowed");
        }
    }
    Ok(())
}

/// 新指向一个表格时，它必须是嵌在本页的表格。
fn assert_database_blocks(user: &User, page_id: &str, upserts: &[PlannedUpsert]) -> Result<()> {
    let linked: Vec<&PlannedUpsert> = upserts.iter().filter(|item| item.block.kind == BlockType::DatabaseBlock).collect();
    if linked.is_empty() {
        return Ok(());
    }
    let previous = stored_props(user, page_id, &linked)?;
    for item in linked {
        let database = prop(&item.block.props, "databaseId").unwrap_or_default();
        if previous.get(&item.block.id).and_then(|(_, props)| prop(props, "databaseId")) == Some(database) {
            continue;
        }
        let inline_here = user.db.exists(
            "SELECT 1 FROM databases WHERE user_id = ? AND id = ? AND placement = 'inline' AND page_id = ?",
            crate::binds![user.id, database, page_id],
        )?;
        if !inline_here {
            return invalid("Database block is not allowed");
        }
    }
    Ok(())
}
