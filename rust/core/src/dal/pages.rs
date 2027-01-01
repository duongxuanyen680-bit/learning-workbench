use super::blocks::{copied_block_statements, index_written_page, live_blocks};
use super::db::{Row, Statement};
use super::page_copy::{CopyRows, assert_copy_limit, copy_blocks, copy_inline_databases, indexed_copy};
use super::paging::{CursorField, CursorPage, encode_cursor, page_args, page_of};
use super::{User, insert_once};
use crate::binds;
use crate::domain::pages::{LivePage, PageCreate, PageMove, PagePatch};
use crate::domain::sort_key::sort_key_between;
use crate::error::{AppError, Result, invalid};
use crate::http::ListQuery;
use crate::js;

pub const LIVE_COLUMNS: &str = "id, parent_id, title, icon, is_favorite, created_at, updated_at, version";

pub fn live_page(row: &Row) -> Result<LivePage> {
    Ok(LivePage {
        id: row.text("id")?,
        parent_id: row.text_or_null("parent_id")?,
        title: row.text("title")?,
        icon: row.text_or_null("icon")?,
        is_favorite: row.int("is_favorite")? == 1,
        created_at: row.iso("created_at")?,
        updated_at: row.iso("updated_at")?,
        version: row.int("version")?,
    })
}

pub fn get_page(user: &User, id: &str) -> Result<Option<LivePage>> {
    user.db.first(
        &format!("SELECT {LIVE_COLUMNS} FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL"),
        binds![user.id, id],
        live_page,
    )
}

/// 在用的页面是不是表格的一行。页面不存在时为 None。
pub fn is_database_row(user: &User, id: &str) -> Result<Option<bool>> {
    user.db.first("SELECT database_id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL", binds![user.id, id], |row| {
        Ok(!row.is_null("database_id")?)
    })
}

/// 同一父级下排在 `upper` 之前的最后一个键。`upper` 为 None 时取整组最后一个。
fn last_sibling_key(user: &User, id: &str, parent_id: Option<&str>, upper: Option<&str>) -> Result<Option<String>> {
    user.db.first(
        "SELECT sort_key FROM pages
         WHERE user_id = ? AND deleted_at IS NULL AND id != ?
           AND ((? IS NULL AND parent_id IS NULL) OR parent_id = ?)
           AND (? IS NULL OR sort_key < ?)
         ORDER BY sort_key DESC LIMIT 1",
        binds![user.id, id, parent_id, parent_id, upper, upper],
        |row| row.text("sort_key"),
    )
}

/// 新页面排在父级下最后时用的键。
pub fn tail_key(user: &User, id: &str, parent_id: Option<&str>) -> Result<String> {
    sort_key_between(last_sibling_key(user, id, parent_id, None)?.as_deref(), None)
}

/// 按创建键找已经建好的页面。来源或标题对不上说明键被用在了别的请求上。
pub fn replay_plain_page(user: &User, create_key: &str, title: &str, origin: Option<&str>, is_template: bool) -> Result<Option<LivePage>> {
    let found = user.db.first(
        &format!(
            "SELECT {LIVE_COLUMNS}, origin_page_id, is_template FROM pages
             WHERE user_id = ? AND create_key = ? AND deleted_at IS NULL AND database_id IS NULL"
        ),
        binds![user.id, create_key],
        |row| {
            let same = row.text_or_null("origin_page_id")?.as_deref() == origin && (row.int("is_template")? == 1) == is_template;
            Ok((live_page(row)?, same))
        },
    )?;
    match found {
        Some((_, false)) => invalid("Idempotency key was reused with a different page"),
        Some((page, _)) if page.title != title => invalid("Idempotency key was reused with a different title"),
        found => Ok(found.map(|(page, _)| page)),
    }
}

pub fn list_page_tree(user: &User, query: &ListQuery) -> Result<CursorPage<LivePage>> {
    let page = page_args(query, [CursorField::Parent, CursorField::SortKey, CursorField::Id])?;
    let [parent, key, id] = page.start.unwrap_or_default();
    let rows = user.db.all(
        &format!(
            "SELECT {LIVE_COLUMNS}, sort_key FROM pages
             WHERE user_id = ? AND deleted_at IS NULL AND database_id IS NULL AND is_template = 0
               AND (COALESCE(parent_id, '') > ?
                 OR (COALESCE(parent_id, '') = ? AND (sort_key > ? OR (sort_key = ? AND id > ?))))
             ORDER BY COALESCE(parent_id, ''), sort_key, id LIMIT ?"
        ),
        binds![user.id, parent, parent, key, key, id, page.page_size + 1],
        |row| Ok((live_page(row)?, row.text("sort_key")?)),
    )?;
    let cursor = |(page, key): &(LivePage, String)| encode_cursor(&[page.parent_id.as_deref().unwrap_or(""), key, &page.id]);
    Ok(page_of(rows, page.page_size, cursor, |(page, _)| page))
}

pub fn list_favorite_pages(user: &User, query: &ListQuery) -> Result<CursorPage<LivePage>> {
    let page = page_args(query, [CursorField::SortKey, CursorField::Id])?;
    let [key, id] = page.start.unwrap_or_default();
    let rows = user.db.all(
        &format!(
            "SELECT {LIVE_COLUMNS}, favorite_sort_key FROM pages
             WHERE user_id = ? AND deleted_at IS NULL AND is_favorite = 1 AND is_template = 0
               AND favorite_sort_key IS NOT NULL
               AND (favorite_sort_key > ? OR (favorite_sort_key = ? AND id > ?))
             ORDER BY favorite_sort_key, id LIMIT ?"
        ),
        binds![user.id, key, key, id, page.page_size + 1],
        |row| Ok((live_page(row)?, row.text("favorite_sort_key")?)),
    )?;
    Ok(page_of(rows, page.page_size, |(page, key)| encode_cursor(&[key, &page.id]), |(page, _)| page))
}

pub fn create_page(user: &User, input: &PageCreate, create_key: Option<&str>) -> Result<Option<LivePage>> {
    let origin = input.template_id.as_deref();
    let replay = create_key.filter(|_| origin.is_some()).map(|key| move || replay_plain_page(user, key, &input.title, origin, false));
    insert_once(replay.as_ref().map(|replay| replay as _), || {
        let id = js::random_uuid();
        let mut copied = Default::default();
        if let Some(template) = origin {
            let is_template = user.db.exists(
                "SELECT id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND is_template = 1 AND database_id IS NULL",
                binds![user.id, template],
            )?;
            if !is_template {
                return Ok(None);
            }
            let blocks = live_blocks(user, template)?;
            assert_copy_limit(&blocks)?;
            copied = copy_inline_databases(user, template, &id, copy_blocks(&blocks, template, &id), CopyRows::SchemaOnly)?;
        }
        let parent = input.parent_id.as_deref();
        let insert = Statement::new(
            format!(
                "INSERT INTO pages (user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
                   created_at, updated_at, version, create_key, origin_page_id)
                 SELECT ?, ?, ?, 0, ?, ?, 0, ?, ?, ?, 1, ?, ?
                 WHERE ? IS NULL OR EXISTS (
                   SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND database_id IS NULL)
                 RETURNING {LIVE_COLUMNS}"
            ),
            binds![
                user.id,
                id,
                parent,
                input.title,
                input.icon,
                tail_key(user, &id, parent)?,
                user.now,
                user.now,
                create_key,
                origin,
                parent,
                user.id,
                parent
            ],
        );
        let mut statements = vec![insert];
        statements.append(&mut copied.statements);
        statements.extend(copied_block_statements(user, &id, &copied.blocks, user.now));
        statements.extend(index_written_page(user, &id, Some(&input.title), &copied.blocks));
        user.db.batch_returning(statements, live_page)
    })
}

pub fn duplicate_page(user: &User, source_id: &str) -> Result<Option<LivePage>> {
    let Some(source) = get_page(user, source_id)? else { return Ok(None) };
    let unsupported = user.db.exists(
        "SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND (database_id IS NOT NULL OR is_template = 1)
         UNION ALL SELECT 1 FROM databases WHERE user_id = ? AND page_id = ? AND placement = 'page'",
        binds![user.id, source_id, user.id, source_id],
    )?;
    if unsupported {
        return Err(AppError::conflict("Only ordinary pages can be duplicated"));
    }
    let id = js::random_uuid();
    let parent = source.parent_id.as_deref();
    let key = tail_key(user, &id, parent)?;
    let blocks = copy_blocks(&live_blocks(user, source_id)?, source_id, &id);
    let mut copied = copy_inline_databases(user, source_id, &id, blocks, CopyRows::WithRows)?;
    let mut statements = vec![Statement::new(
        format!(
            "INSERT INTO pages (user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
               created_at, updated_at, version) VALUES (?, ?, ?, 0, ?, ?, 0, ?, ?, ?, 1) RETURNING {LIVE_COLUMNS}"
        ),
        binds![user.id, id, parent, source.title, source.icon, key, user.now, user.now],
    )];
    statements.append(&mut copied.statements);
    statements.extend(indexed_copy(user, &id, &source.title, &copied.blocks));
    user.db.batch_returning(statements, live_page)
}

pub fn update_page(user: &User, id: &str, patch: &PagePatch) -> Result<Option<LivePage>> {
    let mut statements = vec![Statement::new(
        format!(
            "UPDATE pages
             SET title = COALESCE(?, title), icon = CASE WHEN ? = 1 THEN ? ELSE icon END,
                 updated_at = ?, version = version + 1
             WHERE user_id = ? AND id = ? AND deleted_at IS NULL RETURNING {LIVE_COLUMNS}"
        ),
        binds![patch.title, patch.icon.is_some(), patch.icon.as_ref().and_then(Option::as_ref), user.now, user.id, id],
    )];
    statements.extend(index_written_page(user, id, patch.title.as_deref(), &[]));
    user.db.batch_returning(statements, live_page)
}

pub fn move_page(user: &User, id: &str, to: &PageMove) -> Result<Option<LivePage>> {
    match is_database_row(user, id)? {
        None => return Ok(None),
        Some(true) => return invalid("Database row cannot be moved"),
        Some(false) => {}
    }
    let parent = to.parent_id.as_deref();
    if let Some(parent) = parent
        && is_database_row(user, parent)? != Some(false)
    {
        return Ok(None);
    }
    let mut upper = None;
    if let Some(before) = &to.before_id {
        if before == id {
            return invalid("beforeId must be a different page");
        }
        let found = user.db.first(
            "SELECT parent_id, sort_key FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL",
            binds![user.id, before],
            |row| Ok((row.text_or_null("parent_id")?, row.text("sort_key")?)),
        )?;
        let Some((before_parent, key)) = found else { return Ok(None) };
        if before_parent != to.parent_id {
            return invalid("beforeId is not under parentId");
        }
        upper = Some(key);
    }
    let lower = last_sibling_key(user, id, parent, upper.as_deref())?;
    let key = sort_key_between(lower.as_deref(), upper.as_deref())?;
    let moved = user.db.first(
        &format!(
            "WITH RECURSIVE chain(id) AS (
               SELECT id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
               UNION ALL
               SELECT ancestor.parent_id FROM pages ancestor
               JOIN chain ON ancestor.user_id = ? AND ancestor.id = chain.id
               WHERE ancestor.parent_id IS NOT NULL
             )
             UPDATE pages
             SET parent_id = ?, sort_key = ?, updated_at = ?, version = version + 1
             WHERE user_id = ? AND id = ? AND deleted_at IS NULL
               AND (? IS NULL OR NOT EXISTS (SELECT 1 FROM chain WHERE id = ?))
             RETURNING {LIVE_COLUMNS}"
        ),
        binds![user.id, parent, user.id, parent, key, user.now, user.id, id, parent, id],
        live_page,
    )?;
    if moved.is_none()
        && let Some(parent) = parent
        && get_page(user, id)?.is_some()
        && get_page(user, parent)?.is_some()
    {
        return Err(AppError::conflict("Cannot move a page under itself or a descendant"));
    }
    Ok(moved)
}

pub fn favorite_page(user: &User, id: &str, before_id: Option<&str>) -> Result<Option<LivePage>> {
    if get_page(user, id)?.is_none() {
        return Ok(None);
    }
    let mut upper = None;
    if let Some(before) = before_id {
        if before == id {
            return invalid("beforeId must be a different page");
        }
        let found = user.db.first(
            "SELECT is_favorite, favorite_sort_key FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL",
            binds![user.id, before],
            |row| Ok(if row.int("is_favorite")? == 1 { row.text_or_null("favorite_sort_key")? } else { None }),
        )?;
        let Some(key) = found else { return Ok(None) };
        upper = Some(key.ok_or_else(|| AppError::validation("beforeId is not in favorites"))?);
    }
    let lower = user.db.first(
        "SELECT favorite_sort_key FROM pages
         WHERE user_id = ? AND deleted_at IS NULL AND is_favorite = 1 AND id != ?
           AND favorite_sort_key IS NOT NULL AND (? IS NULL OR favorite_sort_key < ?)
         ORDER BY favorite_sort_key DESC LIMIT 1",
        binds![user.id, id, upper, upper],
        |row| row.text("favorite_sort_key"),
    )?;
    set_favorite(user, id, Some(&sort_key_between(lower.as_deref(), upper.as_deref())?))
}

/// 键为 None 时取消收藏。
pub fn set_favorite(user: &User, id: &str, key: Option<&str>) -> Result<Option<LivePage>> {
    user.db.first(
        &format!(
            "UPDATE pages SET is_favorite = ?, favorite_sort_key = ?, updated_at = ?, version = version + 1
             WHERE user_id = ? AND id = ? AND deleted_at IS NULL RETURNING {LIVE_COLUMNS}"
        ),
        binds![key.is_some(), key, user.now, user.id, id],
        live_page,
    )
}
