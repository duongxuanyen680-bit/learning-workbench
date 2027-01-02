use super::blocks::{block_plain_text, copied_block_statements, index_written_page, live_blocks};
use super::db::{Statement, marks};
use super::page_copy::{CopyRows, MAX_COPIED_BLOCKS, assert_copy_limit, copy_blocks, copy_inline_databases, place_copied_roots};
use super::pages::{LIVE_COLUMNS, get_page, is_database_row, live_page, replay_plain_page, tail_key};
use super::paging::{CursorField, CursorPage, encode_cursor, page_args, page_of};
use super::search::{SearchKind, search_upsert};
use super::snapshots::take_snapshot;
use super::{ROLLBACK_IF_UNCHANGED, User, insert_once};
use crate::binds;
use crate::dal::db::Bind;
use crate::domain::pages::{InsertTemplate, LivePage, SnapshotSource, TemplateCreate, TemplateKind};
use crate::error::{AppError, Result, invalid};
use crate::http::ListQuery;
use crate::js::{self, Value};
use serde::Serialize;
use std::collections::HashSet;

/// 表格行模板和别处的插入撞上同一个排序键时重试几次。
const INSERT_ATTEMPTS: usize = 5;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Template {
    id: String,
    title: String,
    kind: TemplateKind,
    /// 页面模板不属于任何表格。
    database_id: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TemplateCreated {
    #[serde(flatten)]
    template: Template,
    page_id: String,
}

fn created(page: LivePage, database_id: Option<&str>) -> TemplateCreated {
    let kind = if database_id.is_some() { TemplateKind::Database } else { TemplateKind::Page };
    let template = Template { id: page.id.clone(), title: page.title, kind, database_id: database_id.map(str::to_owned) };
    TemplateCreated { template, page_id: page.id }
}

pub fn create_template(user: &User, input: &TemplateCreate, create_key: Option<&str>) -> Result<Option<TemplateCreated>> {
    match input {
        TemplateCreate::Page { title } => {
            let replay = create_key.map(|key| move || replay_plain_page(user, key, title, None, true));
            let page = insert_once(replay.as_ref().map(|replay| replay as _), || {
                let id = js::random_uuid();
                let insert = Statement::new(
                    format!(
                        "INSERT INTO pages (user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
                           created_at, updated_at, version, is_template, create_key, origin_page_id)
                         VALUES (?, ?, NULL, 0, ?, NULL, 0, ?, ?, ?, 1, 1, ?, NULL) RETURNING {LIVE_COLUMNS}"
                    ),
                    binds![user.id, id, title, tail_key(user, &id, None)?, user.now, user.now, create_key],
                );
                let mut statements = vec![insert];
                statements.extend(index_written_page(user, &id, Some(title), &[]));
                user.db.batch_returning(statements, live_page)
            })?;
            Ok(page.map(|page| created(page, None)))
        }
        TemplateCreate::Database { title, database_id } => create_row_template(user, title, database_id),
    }
}

fn create_row_template(user: &User, title: &str, database: &str) -> Result<Option<TemplateCreated>> {
    const HOST: &str = "SELECT owned.page_id FROM databases AS owned
        JOIN pages AS host ON host.user_id = owned.user_id AND host.id = owned.page_id AND host.deleted_at IS NULL
        WHERE owned.user_id = ? AND owned.id = ? AND owned.placement IN ('page', 'inline')";
    for _ in 0..INSERT_ATTEMPTS {
        let Some(host) = user.db.first(HOST, binds![user.id, database], |row| row.text("page_id"))? else { return Ok(None) };
        let id = js::random_uuid();
        let key = tail_key(user, &id, Some(&host))?;
        let insert = Statement::new(
            format!(
                "INSERT INTO pages (user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
                   created_at, updated_at, version, database_id, create_key, is_template)
                 SELECT ?, ?, ?, 0, ?, NULL, 0, ?, ?, ?, 1, ?, NULL, 1
                 WHERE EXISTS ({HOST})
                   AND NOT EXISTS (SELECT 1 FROM pages WHERE user_id = ? AND deleted_at IS NULL AND parent_id = ? AND sort_key = ?)
                 RETURNING {LIVE_COLUMNS}"
            ),
            binds![user.id, id, host, title, key, user.now, user.now, database, user.id, database, user.id, host, key],
        );
        let mut statements = vec![insert];
        statements.extend(index_written_page(user, &id, Some(title), &[]));
        if let Some(page) = user.db.batch_returning(statements, live_page)? {
            return Ok(Some(created(page, Some(database))));
        }
    }
    Err(AppError::conflict("Template was not created"))
}

pub fn save_page_as_template(user: &User, page_id: &str, create_key: Option<&str>) -> Result<Option<TemplateCreated>> {
    let Some(source) = get_page(user, page_id)? else { return Ok(None) };
    if is_database_row(user, page_id)? != Some(false) {
        return Ok(None);
    }
    let title = &source.title;
    let replay = create_key.map(|key| move || replay_plain_page(user, key, title, Some(page_id), true));
    let page = insert_once(replay.as_ref().map(|replay| replay as _), || {
        let blocks = live_blocks(user, page_id)?;
        assert_copy_limit(&blocks)?;
        let id = js::random_uuid();
        let mut copied = copy_inline_databases(user, page_id, &id, copy_blocks(&blocks, page_id, &id), CopyRows::SchemaOnly)?;
        let insert = Statement::new(
            format!(
                "INSERT INTO pages (user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
                   created_at, updated_at, version, is_template, create_key, origin_page_id)
                 VALUES (?, ?, NULL, 0, ?, ?, 0, ?, ?, ?, 1, 1, ?, ?) RETURNING {LIVE_COLUMNS}"
            ),
            binds![user.id, id, title, source.icon, tail_key(user, &id, None)?, user.now, user.now, create_key, page_id],
        );
        let mut statements = vec![insert];
        statements.append(&mut copied.statements);
        statements.extend(copied_block_statements(user, &id, &copied.blocks, user.now));
        statements.extend(index_written_page(user, &id, Some(title), &copied.blocks));
        user.db.batch_returning(statements, live_page)
    })?;
    Ok(page.map(|page| created(page, None)))
}

fn inserted_blocks_gone() -> AppError {
    AppError::conflict("Inserted blocks are gone")
}

/// 同一个键已经插入过时返回那次插入的块。
fn replay_insert(user: &User, create_key: &str, page_id: &str) -> Result<Option<Vec<String>>> {
    let stored = user.db.first(
        "SELECT page_id, block_ids_json FROM page_inserts WHERE user_id = ? AND create_key = ?",
        binds![user.id, create_key],
        |row| Ok((row.text("page_id")?, js::parse_json(row.str("block_ids_json")?))),
    )?;
    let Some((stored_page, ids)) = stored else { return Ok(None) };
    let ids = ids.as_ref().and_then(Value::as_array).ok_or_else(inserted_blocks_gone)?;
    let ids: Vec<String> = ids.iter().map(|id| id.as_str().map(str::to_owned).ok_or_else(inserted_blocks_gone)).collect::<Result<_>>()?;
    if stored_page != page_id {
        return invalid("Idempotency key was reused with a different page");
    }
    if ids.is_empty() {
        return Ok(Some(ids));
    }
    let mut params = binds![user.id, page_id];
    params.extend(ids.iter().map(Bind::bind));
    let sql = format!("SELECT id FROM blocks WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL AND id IN ({})", marks(ids.len()));
    let live: HashSet<String> = user.db.all(&sql, params, |row| row.text("id"))?.into_iter().collect();
    if ids.iter().all(|id| live.contains(id)) { Ok(Some(ids)) } else { Err(inserted_blocks_gone()) }
}

/// 把模板内容插入页面，返回新块的编号。插入前先存一份快照。
pub fn insert_template(user: &User, page_id: &str, input: &InsertTemplate, create_key: &str) -> Result<Option<Vec<String>>> {
    if get_page(user, page_id)?.is_none() {
        return Ok(None);
    }
    if let Some(ids) = replay_insert(user, create_key, page_id)? {
        return Ok(Some(ids));
    }
    let template = input.template_id.as_str();
    let usable = user.db.first(
        "SELECT is_template, database_id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL",
        binds![user.id, template],
        |row| Ok(row.int_or_null("is_template")? == Some(1) && row.is_null("database_id")?),
    )?;
    match usable {
        None => return Ok(None),
        Some(false) => return invalid("Page template is required"),
        Some(true) => {}
    }
    let current = live_blocks(user, page_id)?;
    let added = live_blocks(user, template)?;
    if current.len() + added.len() > MAX_COPIED_BLOCKS {
        return invalid("Too many blocks");
    }
    let after = input.after_block_id.as_deref();
    if after.is_some_and(|after| !current.iter().any(|block| block.id == after)) {
        return invalid("Block was not found");
    }
    if take_snapshot(user, page_id, SnapshotSource::Manual, None)?.is_none() {
        return Ok(None);
    }
    let mut copied = copy_inline_databases(user, template, page_id, copy_blocks(&added, template, page_id), CopyRows::SchemaOnly)?;
    place_copied_roots(&mut copied.blocks, &current, after)?;
    let ids: Vec<String> = copied.blocks.iter().map(|block| block.id.clone()).collect();
    let mut statements = copied.statements;
    statements.extend(copied_block_statements(user, page_id, &copied.blocks, user.now));
    statements.extend([
        Statement::new(
            "INSERT INTO page_inserts (user_id, page_id, create_key, block_ids_json) VALUES (?, ?, ?, ?)",
            binds![user.id, page_id, create_key, js::to_json(&ids)],
        ),
        Statement::new(
            "UPDATE pages SET updated_at = ?, version = version + 1 WHERE user_id = ? AND id = ? AND deleted_at IS NULL",
            binds![user.now, user.id, page_id],
        ),
        Statement::new(ROLLBACK_IF_UNCHANGED, vec![]),
    ]);
    statements.extend(
        copied
            .blocks
            .iter()
            .map(|block| search_upsert(user, SearchKind::Block, &block.id, Some(page_id), &block_plain_text(&block.content_json))),
    );
    match user.db.batch(statements) {
        Err(error) if error.is_create_key_conflict() => {
            replay_insert(user, create_key, page_id)?.map(Some).ok_or_else(inserted_blocks_gone)
        }
        Err(error) => Err(error),
        Ok(_) => Ok(Some(ids)),
    }
}

/// `database` 为 None 时列页面模板，否则列这个表格的行模板。
pub fn list_templates(user: &User, database: Option<&str>, query: &ListQuery) -> Result<CursorPage<Template>> {
    let page = page_args(query, [CursorField::Id])?;
    let [after] = page.start.unwrap_or_default();
    let kind = if database.is_some() { TemplateKind::Database } else { TemplateKind::Page };
    let rows = user.db.all(
        "SELECT id, title, database_id FROM pages
         WHERE user_id = ? AND deleted_at IS NULL AND is_template = 1 AND database_id IS ? AND id > ?
         ORDER BY id ASC LIMIT ?",
        binds![user.id, database, after, page.page_size + 1],
        |row| Ok(Template { id: row.text("id")?, title: row.text("title")?, kind, database_id: row.text_or_null("database_id")? }),
    )?;
    Ok(page_of(rows, page.page_size, |template| encode_cursor(&[&template.id]), |template| template))
}
