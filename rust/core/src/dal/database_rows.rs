//! 表格的行：新建、移走、改单元格和分页读取。

use super::blocks::{StoredBlock, copied_block_statements, index_written_page, live_blocks};
use super::database_table::{Rows, computed_table, load_rows, needs_computing, ordered_table};
use super::databases::{property_rows, visible_database};
use super::db::{Bind, Statement, marks};
use super::page_copy::{assert_copy_limit, copy_blocks};
use super::pages::{LIVE_COLUMNS, live_page, tail_key};
use super::paging::{CursorField, CursorPage, encode_cursor, page_args};
use super::trash::move_page_to_trash;
use super::{BIND_CHUNK, ROLLBACK_IF_UNCHANGED, User, parse_id_list};
use crate::binds;
use crate::domain::cells::{CellRequest, EncodedCell, MAX_RELATION_LINKS, encode_cell};
use crate::domain::database_rows::{DatabaseQueryRow, to_public_row};
use crate::domain::databases::{DatabaseCreated, RowCreate};
use crate::domain::pages::LivePage;
use crate::domain::properties::{DatabaseProperty, PropertyConfig, RelationConfig};
use crate::error::{AppError, Result, invalid};
use crate::http::ListQuery;
use crate::js;
use serde_json::value::RawValue;
use std::collections::{HashMap, HashSet};
use std::sync::Arc;

const INSERT_ATTEMPTS: usize = 5;
const BAD_VALUE: &str = "Invalid property value";

/// 在表尾插入一行，`key` 是表尾的排序键。表还在、这个位置也没被占时才写入，并返回这一行。
pub fn insert_row_statement(
    user: &User,
    database: &DatabaseCreated,
    id: &str,
    title: &str,
    create_key: Option<&str>,
    is_template: bool,
    key: &str,
) -> Statement {
    let host = &database.page_id;
    Statement::new(
        format!(
            "INSERT INTO pages (user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
               created_at, updated_at, version, database_id, create_key, is_template)
             SELECT ?, ?, ?, 0, ?, NULL, 0, ?, ?, ?, 1, ?, ?, ?
             WHERE EXISTS (
                 SELECT 1 FROM databases AS owned
                 JOIN pages AS host ON host.user_id = owned.user_id AND host.id = owned.page_id AND host.deleted_at IS NULL
                 WHERE owned.user_id = ? AND owned.id = ? AND owned.placement IN ('page', 'inline'))
               AND NOT EXISTS (SELECT 1 FROM pages WHERE user_id = ? AND deleted_at IS NULL AND parent_id = ? AND sort_key = ?)
             RETURNING {LIVE_COLUMNS}"
        ),
        binds![
            user.id,
            id,
            host,
            title,
            key,
            user.now,
            user.now,
            database.id,
            create_key,
            is_template,
            user.id,
            database.id,
            user.id,
            host,
            key
        ],
    )
}

/// 用同一个创建键建过的行。标题不同说明键用错了。
fn row_for_create_key(user: &User, database_id: &str, create_key: &str, title: &str) -> Result<Option<LivePage>> {
    let row = user.db.first(
        &format!("SELECT {LIVE_COLUMNS} FROM pages WHERE user_id = ? AND database_id = ? AND create_key = ? AND deleted_at IS NULL"),
        binds![user.id, database_id, create_key],
        live_page,
    )?;
    if row.as_ref().is_some_and(|row| row.title != title) {
        return invalid("Idempotency key was reused with a different title");
    }
    Ok(row)
}

/// 行模板的正文。模板不存在时为 None。
fn template_blocks(user: &User, database_id: &str, template: &str) -> Result<Option<Vec<StoredBlock>>> {
    let exists = user.db.exists(
        "SELECT id FROM pages WHERE user_id = ? AND id = ? AND database_id = ? AND deleted_at IS NULL AND is_template = 1",
        binds![user.id, template, database_id],
    )?;
    if !exists {
        return Ok(None);
    }
    let blocks = live_blocks(user, template)?;
    if blocks.iter().any(|block| block.kind == "databaseBlock") {
        return invalid("Database block is not allowed");
    }
    assert_copy_limit(&blocks)?;
    Ok(Some(blocks))
}

pub fn create_row(user: &User, database_id: &str, input: &RowCreate, create_key: Option<&str>) -> Result<Option<LivePage>> {
    let title = &input.title;
    let existing = || create_key.map_or(Ok(None), |key| row_for_create_key(user, database_id, key, title));
    if visible_database(user, database_id)?.is_none() {
        return Ok(None);
    }
    if let Some(row) = existing()? {
        return Ok(Some(row));
    }
    let template = match input.template_id.as_deref() {
        Some(id) => match template_blocks(user, database_id, id)? {
            Some(blocks) => Some((id, blocks)),
            None => return Ok(None),
        },
        None => None,
    };
    for _ in 0..INSERT_ATTEMPTS {
        let Some(database) = visible_database(user, database_id)? else { return Ok(None) };
        let id = js::random_uuid();
        let key = tail_key(user, &id, Some(&database.page_id))?;
        let mut statements = vec![insert_row_statement(user, &database, &id, title, create_key, false, &key)];
        if let Some((template, blocks)) = &template {
            let copied = copy_blocks(blocks, template, &id);
            statements.push(Statement::new(
                "INSERT INTO page_properties (user_id, page_id, property_id, value_json)
                 SELECT ?, ?, property_id, value_json FROM page_properties
                 WHERE user_id = ? AND page_id = ? AND EXISTS (SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL)",
                binds![user.id, id, user.id, template, user.id, id],
            ));
            statements.extend(copied_block_statements(user, &id, &copied, user.now));
            statements.extend(index_written_page(user, &id, None, &copied));
        }
        match user.db.batch_returning(statements, live_page) {
            Ok(Some(row)) => return Ok(Some(row)),
            Ok(None) => {}
            Err(error) if error.is_create_key_conflict() => {
                return existing()?.map(Some).ok_or_else(|| AppError::conflict("Create key is in progress"));
            }
            Err(error) => return Err(error),
        }
        if let Some(row) = existing()? {
            return Ok(Some(row));
        }
    }
    Err(AppError::conflict("Row was not created"))
}

fn is_live_row(user: &User, database_id: &str, page_id: &str) -> Result<bool> {
    user.db.exists(
        "SELECT id FROM pages WHERE user_id = ? AND id = ? AND database_id = ? AND deleted_at IS NULL",
        binds![user.id, page_id, database_id],
    )
}

pub fn trash_row(user: &User, database_id: &str, page_id: &str) -> Result<bool> {
    Ok(is_live_row(user, database_id, page_id)? && visible_database(user, database_id)?.is_some() && move_page_to_trash(user, page_id)?)
}

fn write_cell(user: &User, page_id: &str, property_id: &str, json: &str) -> Statement {
    Statement::new(
        "INSERT INTO page_properties (user_id, page_id, property_id, value_json) VALUES (?, ?, ?, ?)
         ON CONFLICT (user_id, page_id, property_id) DO UPDATE SET value_json = excluded.value_json",
        binds![user.id, page_id, property_id, json],
    )
}

/// 在关联列里写编号，连同改动那一行的时间。
pub fn write_links(user: &User, page_id: &str, property_id: &str, links: &[String]) -> [Statement; 2] {
    [
        write_cell(user, page_id, property_id, &js::to_json(links)),
        Statement::new(
            "UPDATE pages SET updated_at = ?, version = version + 1 WHERE user_id = ? AND id = ? AND deleted_at IS NULL",
            binds![user.now, user.id, page_id],
        ),
    ]
}

/// 对每批编号执行一次 `sql`，`?*` 处填入这一批。
fn for_ids<T>(user: &User, sql: &str, first: &str, ids: &[&str], mut read: impl FnMut(&super::db::Row) -> Result<T>) -> Result<Vec<T>> {
    let mut out = Vec::new();
    for chunk in ids.chunks(BIND_CHUNK) {
        let mut binds = binds![user.id, first];
        binds.extend(chunk.iter().map(Bind::bind));
        out.extend(user.db.all(&sql.replace("?*", &marks(chunk.len())), binds, &mut read)?);
    }
    Ok(out)
}

/// 改关联时要检查目标行都在，并把双向关联的另一头改成一致。
fn relation_writes(
    user: &User,
    page_id: &str,
    property: &DatabaseProperty,
    relation: &RelationConfig,
    next: &[String],
) -> Result<Vec<Statement>> {
    let next_ids: Vec<&str> = next.iter().map(String::as_str).collect();
    let found = for_ids(
        user,
        "SELECT id FROM pages WHERE user_id = ? AND database_id = ? AND deleted_at IS NULL AND id IN (?*)",
        &relation.target_database_id,
        &next_ids,
        |row| row.text("id"),
    )?;
    if found.into_iter().collect::<HashSet<_>>().len() != next.len() {
        return invalid(BAD_VALUE);
    }
    let Some(reverse) = relation.reverse_property_id.as_deref().filter(|_| relation.two_way) else { return Ok(Vec::new()) };
    let current = user.db.first(
        "SELECT value_json FROM page_properties WHERE user_id = ? AND page_id = ? AND property_id = ?",
        binds![user.id, page_id, property.id],
        |row| Ok(parse_id_list(row.str("value_json")?)),
    )?;
    let current = current.unwrap_or_default();
    let mut changed: Vec<(&str, bool)> = Vec::new();
    for (from, other, is_added) in [(next, current.as_slice(), true), (current.as_slice(), next, false)] {
        for id in from.iter().filter(|id| !other.contains(id)) {
            if !(id == page_id && reverse == property.id) && changed.iter().all(|(seen, _)| seen != id) {
                changed.push((id, is_added));
            }
        }
    }
    let ids: Vec<&str> = changed.iter().map(|(id, _)| *id).collect();
    let links: HashMap<String, Vec<String>> = for_ids(
        user,
        "SELECT page_id, value_json FROM page_properties WHERE user_id = ? AND property_id = ? AND page_id IN (?*)",
        reverse,
        &ids,
        |row| Ok((row.text("page_id")?, parse_id_list(row.str("value_json")?))),
    )?
    .into_iter()
    .collect();
    let mut writes = Vec::new();
    for (id, is_added) in changed {
        let previous = links.get(id).map(Vec::as_slice).unwrap_or_default();
        let mut list = previous.to_vec();
        if !is_added {
            list.retain(|item| item != page_id);
        } else if !list.iter().any(|item| item == page_id) {
            list.push(page_id.to_owned());
        }
        if list.len() > MAX_RELATION_LINKS {
            return invalid(BAD_VALUE);
        }
        if list != previous {
            writes.extend(write_links(user, id, reverse, &list));
        }
    }
    Ok(writes)
}

pub fn set_cell(user: &User, database_id: &str, page_id: &str, input: &CellRequest) -> Result<Option<DatabaseQueryRow>> {
    if visible_database(user, database_id)?.is_none() {
        return Ok(None);
    }
    let properties = property_rows(user, database_id)?;
    let Some(property) = properties.iter().find(|property| property.id == input.property_id) else { return Ok(None) };
    if !is_live_row(user, database_id, page_id)? {
        return Ok(None);
    }
    let encoded = encode_cell(property, &input.value)?;
    if let EncodedCell::Write { file_id: Some(file), .. } = &encoded
        && !user.db.exists("SELECT id FROM files WHERE user_id = ? AND id = ? AND status = 'ready'", binds![user.id, file])?
    {
        return invalid(BAD_VALUE);
    }
    let mut statements = vec![
        Statement::new(
            "UPDATE pages SET updated_at = ?, version = version + 1 WHERE user_id = ? AND id = ? AND database_id = ? AND deleted_at IS NULL",
            binds![user.now, user.id, page_id, database_id],
        ),
        Statement::new(ROLLBACK_IF_UNCHANGED, Vec::new()),
        match &encoded {
            EncodedCell::Clear => Statement::new(
                "DELETE FROM page_properties WHERE user_id = ? AND property_id = ? AND page_id = ?",
                binds![user.id, property.id, page_id],
            ),
            EncodedCell::Write { json, .. } => write_cell(user, page_id, &property.id, json),
        },
    ];
    if let PropertyConfig::Relation(relation) = &property.config {
        let relation = relation.as_ref().ok_or_else(|| AppError::validation(BAD_VALUE))?;
        let next = match &encoded {
            EncodedCell::Write { json, .. } => parse_id_list(json),
            EncodedCell::Clear => Vec::new(),
        };
        statements.extend(relation_writes(user, page_id, property, relation, &next)?);
    }
    match user.db.batch(statements) {
        Ok(_) => database_row(user, database_id, page_id, &properties),
        Err(error) if error.is_constraint() => Ok(None),
        Err(error) => Err(error),
    }
}

/// 一行，连同算出来的列。
fn database_row(user: &User, database_id: &str, page_id: &str, properties: &[DatabaseProperty]) -> Result<Option<DatabaseQueryRow>> {
    let wanted = if needs_computing(properties) { Rows::AllAnd(page_id) } else { Rows::Only(page_id) };
    let rows = load_rows(user, database_id, properties, wanted)?;
    let Some(row) = rows.iter().find(|row| row.id == page_id) else { return Ok(None) };
    let computed = computed_table(user, database_id, properties, &rows)?;
    Ok(Some(to_public_row(row, properties, computed.get(page_id))))
}

pub fn query_rows(user: &User, database_id: &str, query: &ListQuery, unfiltered: bool) -> Result<Option<CursorPage<Arc<RawValue>>>> {
    // 表不存在先于游标不对。
    let Some(table) = ordered_table(user, database_id, unfiltered)? else { return Ok(None) };
    let page = page_args(query, [CursorField::Id])?;
    let start = match page.start {
        Some([after]) => match table.rows.iter().position(|row| row.id == after) {
            Some(index) => index + 1,
            None => return invalid("Invalid cursor"),
        },
        None => 0,
    };
    let rest = table.rows.get(start..).unwrap_or_default();
    let items = rest.get(..page.page_size).unwrap_or(rest);
    let more = rest.len() > items.len();
    Ok(Some(CursorPage {
        items: items.iter().map(|row| row.json.clone()).collect(),
        next_cursor: items.last().filter(|_| more).map(|row| encode_cursor(&[&row.id])),
    }))
}
