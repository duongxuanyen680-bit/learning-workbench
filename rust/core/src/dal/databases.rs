//! 表格本身：建表、读结构、换视图，以及页面和表格的关系。

use super::db::Statement;
use super::paging::{CursorField, CursorPage, encode_cursor, page_args, page_of};
use super::{ROLLBACK_IF_UNCHANGED, User};
use crate::binds;
use crate::domain::databases::{DatabaseCreate, DatabaseCreated, DatabaseDetail, PageDatabaseLink, Placement};
use crate::domain::formula_syntax::display_formula;
use crate::domain::properties::{DatabaseProperty, FormulaConfig, PropertyConfig, PropertyType};
use crate::domain::views::{ViewConfig, ViewType, parse_view_config, read_view_config, view_json};
use crate::error::{AppError, Result, refusals};
use crate::http::ListQuery;
use crate::js::{self, Value};
use serde::Serialize;
use std::collections::HashMap;

/// 没删掉的页面上的表。
pub fn visible_database(user: &User, id: &str) -> Result<Option<DatabaseCreated>> {
    user.db.first(
        "SELECT databases.id, databases.page_id, databases.placement FROM databases
         JOIN pages AS host ON host.user_id = databases.user_id AND host.id = databases.page_id AND host.deleted_at IS NULL
         WHERE databases.user_id = ? AND databases.id = ? AND databases.placement IN ('page', 'inline')",
        binds![user.id, id],
        |row| Ok(DatabaseCreated { id: row.text("id")?, page_id: row.text("page_id")?, placement: row.parsed("placement", Placement::parse)? }),
    )
}

/// 接口里的公式写列名，库里写列编号。
pub fn show_formulas(mut properties: Vec<DatabaseProperty>) -> Vec<DatabaseProperty> {
    let names: HashMap<String, String> = properties.iter().map(|property| (property.id.clone(), property.name.clone())).collect();
    for property in &mut properties {
        if let PropertyConfig::Formula(Some(FormulaConfig { source })) = &mut property.config {
            *source = display_formula(source, |id| names.get(id).cloned());
        }
    }
    properties
}

/// 表的列，按显示次序。公式是库里的写法。
pub fn property_rows(user: &User, database_id: &str) -> Result<Vec<DatabaseProperty>> {
    let rows = user.db.all(
        "SELECT id, type, name, config_json FROM database_properties WHERE user_id = ? AND database_id = ? ORDER BY sort_key, id",
        binds![user.id, database_id],
        |row| {
            let Some(kind) = PropertyType::parse(row.str("type")?) else { return Ok(None) };
            let config = PropertyConfig::read(kind, &stored_config(row.str("config_json")?));
            Ok(Some(DatabaseProperty { id: row.text("id")?, name: row.text("name")?, config }))
        },
    )?;
    Ok(rows.into_iter().flatten().collect())
}

/// 存下的设置读不出来时当作没有设置。
fn stored_config(json: &str) -> Value {
    js::parse_json(json).unwrap_or(Value::Null)
}

pub fn stored_view(user: &User, database_id: &str, properties: &[DatabaseProperty]) -> Result<(ViewConfig, ViewType)> {
    let view = user.db.first(
        "SELECT config_json, type FROM database_views WHERE user_id = ? AND database_id = ? ORDER BY id LIMIT 1",
        binds![user.id, database_id],
        |row| {
            let config = read_view_config(&stored_config(row.str("config_json")?), properties);
            Ok((config, ViewType::parse(row.str("type")?).unwrap_or(ViewType::Table)))
        },
    )?;
    Ok(view.unwrap_or_else(|| (ViewConfig::default(), ViewType::Table)))
}

/// 能不能在这个页面上放表。页面不存在时为 None。整页的表要求页面上什么都没有。
fn host_accepts(user: &User, input: &DatabaseCreate) -> Result<Option<bool>> {
    user.db.first(
        "SELECT
           EXISTS(SELECT 1 FROM blocks WHERE blocks.user_id = pages.user_id AND blocks.page_id = pages.id AND blocks.deleted_at IS NULL)
           OR EXISTS(SELECT 1 FROM databases WHERE databases.user_id = pages.user_id AND databases.page_id = pages.id) AS occupied
         FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND database_id IS NULL",
        binds![user.id, input.page_id],
        |row| Ok(input.placement == Placement::Inline || row.int("occupied")? == 0),
    )
}

pub fn create_database(user: &User, input: DatabaseCreate) -> Result<Option<DatabaseCreated>> {
    let refusal = || AppError::validation(refusals::PAGE_NOT_EMPTY);
    match host_accepts(user, &input)? {
        None => return Ok(None),
        Some(false) => return Err(refusal()),
        Some(true) => {}
    }
    let id = js::random_uuid();
    let page = &input.page_id;
    // 写入时再查一次页面。同时放两张整页的表由唯一索引挡住。
    let written = user.db.batch(vec![
        Statement::new(
            "INSERT INTO databases (user_id, id, page_id, placement)
             SELECT ?, ?, ?, ?
             WHERE EXISTS (SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND database_id IS NULL)
               AND (? = 'inline' OR (
                 NOT EXISTS (SELECT 1 FROM blocks WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL)
                 AND NOT EXISTS (SELECT 1 FROM databases WHERE user_id = ? AND page_id = ?)))",
            binds![
                user.id,
                id,
                page,
                input.placement.as_str(),
                user.id,
                page,
                input.placement.as_str(),
                user.id,
                page,
                user.id,
                page
            ],
        ),
        Statement::new(ROLLBACK_IF_UNCHANGED, Vec::new()),
        Statement::new(
            "INSERT INTO database_views (user_id, id, database_id, type, config_json) VALUES (?, ?, ?, 'table', ?)",
            binds![user.id, js::random_uuid(), id, view_json(&ViewConfig::default())],
        ),
    ]);
    match written {
        Ok(_) => Ok(Some(DatabaseCreated { id, page_id: input.page_id, placement: input.placement })),
        Err(error) if error.is_constraint() => match host_accepts(user, &input)? {
            None => Ok(None),
            Some(false) => Err(refusal()),
            Some(true) => Err(error),
        },
        Err(error) => Err(error),
    }
}

pub fn get_database(user: &User, id: &str) -> Result<Option<DatabaseDetail>> {
    let Some(database) = visible_database(user, id)? else { return Ok(None) };
    let properties = property_rows(user, id)?;
    let (view, view_type) = stored_view(user, id, &properties)?;
    Ok(Some(DatabaseDetail {
        database,
        properties: show_formulas(properties),
        filters: view.filters,
        sorts: view.sorts,
        view_type,
        group_property_id: view.group_property_id.flatten(),
        cover_property_id: view.cover_property_id.flatten(),
        date_property_id: view.date_property_id.flatten(),
        filter: view.filter.flatten(),
    }))
}

pub fn page_database_link(user: &User, page_id: &str) -> Result<Option<PageDatabaseLink>> {
    let owned = user.db.first(
        "SELECT databases.id, databases.placement FROM databases
         JOIN pages ON pages.user_id = databases.user_id AND pages.id = databases.page_id AND pages.deleted_at IS NULL
         WHERE databases.user_id = ? AND databases.page_id = ? AND databases.placement = 'page'",
        binds![user.id, page_id],
        |row| Ok(DatabaseCreated { id: row.text("id")?, page_id: page_id.to_owned(), placement: row.parsed("placement", Placement::parse)? }),
    )?;
    if let Some(database) = owned {
        return Ok(Some(PageDatabaseLink::Owner(database)));
    }
    let page = user.db.first(
        "SELECT pages.database_id, pages.parent_id, inline_db.id AS inline_id FROM pages
         LEFT JOIN databases AS inline_db
           ON inline_db.user_id = pages.user_id AND inline_db.page_id = pages.id AND inline_db.placement = 'inline'
         WHERE pages.user_id = ? AND pages.id = ? AND pages.deleted_at IS NULL",
        binds![user.id, page_id],
        |row| Ok((row.text_or_null("database_id")?, row.text_or_null("parent_id")?, row.text_or_null("inline_id")?)),
    )?;
    Ok(match page {
        Some((None, _, Some(id))) => {
            Some(PageDatabaseLink::Owner(DatabaseCreated { id, page_id: page_id.to_owned(), placement: Placement::Inline }))
        }
        Some((Some(database_id), Some(host_page_id), _)) => visible_database(user, &database_id)?
            .filter(|database| database.page_id == host_page_id)
            .map(|_| PageDatabaseLink::Row { database_id, host_page_id }),
        _ => None,
    })
}

/// 表的结构或视图变了，放着它的页面算改过一次。
pub fn touch_host(user: &User, database_id: &str) -> Statement {
    Statement::new(
        "UPDATE pages SET updated_at = ?, version = version + 1
         WHERE user_id = ? AND id = (SELECT page_id FROM databases WHERE user_id = ? AND id = ?)",
        binds![user.now, user.id, user.id, database_id],
    )
}

pub fn replace_database_view(user: &User, id: &str, body: &Value) -> Result<Option<ViewConfig>> {
    if visible_database(user, id)?.is_none() {
        return Ok(None);
    }
    let config = parse_view_config(body, &property_rows(user, id)?)?;
    let changed = user.db.batch(vec![
        Statement::new(
            "UPDATE database_views SET config_json = ?, type = ? WHERE user_id = ? AND database_id = ?",
            binds![view_json(&config), config.view_type.unwrap_or(ViewType::Table).as_str(), user.id, id],
        ),
        Statement::new(ROLLBACK_IF_UNCHANGED, Vec::new()),
        touch_host(user, id),
    ]);
    match changed {
        Ok(_) => Ok(Some(config)),
        // 表刚被删掉。
        Err(error) if error.is_constraint() => Ok(None),
        Err(error) => Err(error),
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VisibleDatabase {
    pub id: String,
    pub page_id: String,
    pub title: String,
}

pub fn list_visible_databases(user: &User, query: &ListQuery) -> Result<CursorPage<VisibleDatabase>> {
    let page = page_args(query, [CursorField::Id])?;
    let [after] = page.start.unwrap_or_default();
    let rows = user.db.all(
        "SELECT databases.id, databases.page_id, host.title FROM databases
         JOIN pages AS host
           ON host.user_id = databases.user_id AND host.id = databases.page_id AND host.deleted_at IS NULL AND host.is_template = 0
         WHERE databases.user_id = ? AND databases.placement IN ('page', 'inline') AND databases.id > ?
         ORDER BY databases.id LIMIT ?",
        binds![user.id, after, page.page_size + 1],
        |row| Ok(VisibleDatabase { id: row.text("id")?, page_id: row.text("page_id")?, title: row.text("title")? }),
    )?;
    Ok(page_of(rows, page.page_size, |row| encode_cursor(&[&row.id]), |row| row))
}
