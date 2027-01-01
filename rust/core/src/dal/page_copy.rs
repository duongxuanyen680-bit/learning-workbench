//! 复制页面内容：换编号、改指向，内联表格连同属性和视图一起复制。

use super::User;
use super::blocks::{StoredBlock, block_plain_text, copied_block_statements, linked_database_id, live_blocks};
use super::db::Statement;
use super::search::{SearchKind, search_upsert};
use crate::binds;
use crate::domain::formula_syntax::display_formula;
use crate::domain::sort_key::sort_key_between;
use crate::error::{AppError, Result, invalid};
use crate::js::{self, Object, Value};
use std::collections::{HashMap, HashSet};

/// 一次复制的块都要放进同一个事务，页面再大也不超过这个数。
pub const MAX_COPIED_BLOCKS: usize = 500;

/// 旧编号到新编号。
type Ids = HashMap<String, String>;

pub fn assert_copy_limit(blocks: &[StoredBlock]) -> Result<()> {
    if blocks.len() > MAX_COPIED_BLOCKS { invalid("Too many blocks") } else { Ok(()) }
}

/// 把复制来的顶层块放到 `after` 后面，没有指定时放在页面最后。
pub fn place_copied_roots(copied: &mut [StoredBlock], page: &[StoredBlock], after: Option<&str>) -> Result<()> {
    let order = |block: &&StoredBlock| (block.sort_key.clone(), block.id.clone());
    let anchor = after.and_then(|after| page.iter().find(|block| block.id == after));
    let parent = anchor.and_then(|anchor| anchor.parent_block_id.clone());
    let siblings = page.iter().filter(|block| block.parent_block_id == parent);
    let (mut previous, upper) = match anchor {
        None => (siblings.max_by_key(order).map(|block| block.sort_key.clone()), None),
        Some(anchor) => {
            let next = siblings.filter(|block| order(block) > order(&anchor)).min_by_key(order);
            (Some(anchor.sort_key.clone()), next.map(|block| block.sort_key.clone()))
        }
    };
    let mut roots: Vec<_> = copied.iter_mut().filter(|block| block.parent_block_id.is_none()).collect();
    roots.sort_by(|a, b| (&a.sort_key, &a.id).cmp(&(&b.sort_key, &b.id)));
    for root in roots {
        root.sort_key = sort_key_between(previous.as_deref(), upper.as_deref())?;
        root.parent_block_id.clone_from(&parent);
        previous = Some(root.sort_key.clone());
    }
    Ok(())
}

/// 值是文字且在表里时换成新编号。
fn remap(value: Option<&mut Value>, ids: &Ids) {
    if let Some(Value::String(id)) = value
        && let Some(next) = ids.get(id)
    {
        id.clone_from(next);
    }
}

fn rewrite_mentions(value: &mut Value, pages: &Ids) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(|item| rewrite_mentions(item, pages)),
        Value::Object(object) => {
            object.values_mut().for_each(|child| rewrite_mentions(child, pages));
            if object.get("type").and_then(Value::as_str) == Some("pageMention")
                && let Some(props) = object.get_mut("props").and_then(Value::as_object_mut)
            {
                remap(props.get_mut("pageId"), pages);
            }
        }
        _ => {}
    }
}

/// 复制出的块换上新编号，指向来源页自己的提及改成指向新页。
pub fn copy_blocks(blocks: &[StoredBlock], source_page: &str, page: &str) -> Vec<StoredBlock> {
    let ids: HashMap<&str, String> = blocks.iter().map(|block| (block.id.as_str(), js::random_uuid())).collect();
    let pages = Ids::from([(source_page.to_owned(), page.to_owned())]);
    let copy = |block: &StoredBlock| {
        let content_json = js::parse_json(&block.content_json).map_or_else(
            || block.content_json.clone(),
            |mut content| {
                rewrite_mentions(&mut content, &pages);
                js::to_json(&content)
            },
        );
        StoredBlock {
            id: ids.get(block.id.as_str()).cloned().unwrap_or_default(),
            parent_block_id: block.parent_block_id.as_deref().and_then(|parent| ids.get(parent)).cloned(),
            sort_key: block.sort_key.clone(),
            kind: block.kind.clone(),
            content_json,
        }
    };
    blocks.iter().map(copy).collect()
}

fn remap_view(value: &mut Value, properties: &Ids) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(|item| remap_view(item, properties)),
        Value::Object(object) => {
            for (key, child) in object.iter_mut() {
                let names_property = matches!(key, "propertyId" | "groupPropertyId" | "coverPropertyId" | "datePropertyId");
                match child {
                    Value::String(_) if names_property => remap(Some(child), properties),
                    child => remap_view(child, properties),
                }
            }
        }
        _ => {}
    }
}

fn remapped_view_config(config: &str, properties: &Ids) -> String {
    js::parse_json(config).map_or_else(
        || config.to_owned(),
        |mut value| {
            remap_view(&mut value, properties);
            js::to_json(&value)
        },
    )
}

fn remapped_property_config(config: &str, databases: &Ids, properties: &Ids) -> String {
    let Some(Value::Object(mut body)) = js::parse_json(config) else { return config.to_owned() };
    if let Some(relation) = body.get_mut("relation").and_then(Value::as_object_mut) {
        remap_relation(relation, databases, properties);
    }
    if let Some(Value::String(source)) = body.get_mut("formula").and_then(Value::as_object_mut).and_then(|body| body.get_mut("source")) {
        *source = display_formula(source, |id| properties.get(id).cloned());
    }
    if let Some(rollup) = body.get_mut("rollup").and_then(Value::as_object_mut) {
        remap(rollup.get_mut("relationPropertyId"), properties);
        remap(rollup.get_mut("targetPropertyId"), properties);
    }
    js::to_json(&body)
}

/// 指向一起复制的表格时改指新表格。指向别的表格时变成单向，免得两个属性认同一个反向属性。
fn remap_relation(relation: &mut Object, databases: &Ids, properties: &Ids) {
    let target = relation.get("targetDatabaseId").and_then(Value::as_str).unwrap_or_default();
    if let Some(next) = databases.get(target) {
        relation.set("targetDatabaseId", next.as_str());
        remap(relation.get_mut("reversePropertyId"), properties);
    } else if !target.is_empty() {
        relation.set("twoWay", false);
        relation.set("reversePropertyId", Value::Null);
    }
}

fn not_allowed() -> AppError {
    AppError::validation("Database block is not allowed")
}

fn repoint_database(block: StoredBlock, databases: &Ids) -> Result<StoredBlock> {
    if block.kind != "databaseBlock" {
        return Ok(block);
    }
    let current = linked_database_id(&block.kind, &block.content_json);
    let next = current.and_then(|id| databases.get(&id)).ok_or_else(not_allowed)?;
    let mut content = js::parse_json(&block.content_json).ok_or_else(not_allowed)?;
    let props = content.as_object_mut().and_then(|content| content.get_mut("props")).and_then(Value::as_object_mut);
    props.ok_or_else(not_allowed)?.set("databaseId", next.as_str());
    Ok(StoredBlock { content_json: js::to_json(&content), ..block })
}

/// 内联表格复制到哪一步。
#[derive(Clone, Copy, PartialEq)]
pub enum CopyRows {
    /// 模板只带属性和视图。
    SchemaOnly,
    /// 页面副本连行、单元格和行内正文一起复制，两边互不影响。
    WithRows,
}

#[derive(Default)]
pub struct CopiedBlocks {
    pub blocks: Vec<StoredBlock>,
    /// 建立内联表格的写入，要放在页面写入之后。
    pub statements: Vec<Statement>,
}

struct Property {
    id: String,
    database: String,
    kind: String,
    name: String,
    config: String,
    sort_key: String,
}

/// 为 `blocks` 里的内联表格各建一份副本，并让这些块指向副本。
pub fn copy_inline_databases(
    user: &User,
    source_page: &str,
    target_page: &str,
    blocks: Vec<StoredBlock>,
    rows: CopyRows,
) -> Result<CopiedBlocks> {
    let mut wanted = Vec::new();
    for block in blocks.iter().filter(|block| block.kind == "databaseBlock") {
        let id = linked_database_id(&block.kind, &block.content_json).ok_or_else(not_allowed)?;
        if !wanted.contains(&id) {
            wanted.push(id);
        }
    }
    if wanted.is_empty() {
        return Ok(CopiedBlocks { blocks, statements: vec![] });
    }
    for id in &wanted {
        let sql = "SELECT id FROM databases WHERE user_id = ? AND id = ? AND page_id = ? AND placement = 'inline'";
        if !user.db.exists(sql, binds![user.id, id, source_page])? {
            return Err(not_allowed());
        }
    }
    let fresh = |id: &String| (id.clone(), js::random_uuid());
    let databases: Ids = wanted.iter().map(fresh).collect();
    let mut properties = Vec::new();
    for id in &wanted {
        properties.extend(user.db.all(
            "SELECT id, type, name, config_json, sort_key FROM database_properties
             WHERE user_id = ? AND database_id = ? ORDER BY sort_key, id",
            binds![user.id, id],
            |row| {
                Ok(Property {
                    id: row.text("id")?,
                    database: id.clone(),
                    kind: row.text("type")?,
                    name: row.text("name")?,
                    config: row.text("config_json")?,
                    sort_key: row.text("sort_key")?,
                })
            },
        )?);
    }
    let property_ids: Ids = properties.iter().map(|property| fresh(&property.id)).collect();

    let mut statements: Vec<_> = wanted
        .iter()
        .filter_map(|id| databases.get(id))
        .map(|next| {
            Statement::new(
                "INSERT INTO databases (user_id, id, page_id, placement) SELECT ?, ?, ?, 'inline'
             WHERE EXISTS (SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL)",
                binds![user.id, next, target_page, user.id, target_page],
            )
        })
        .collect();
    statements.extend(properties.iter().map(|property| {
        let (id, database) = (property_ids.get(&property.id), databases.get(&property.database));
        let config = remapped_property_config(&property.config, &databases, &property_ids);
        Statement::new(
            "INSERT INTO database_properties (user_id, id, database_id, type, name, config_json, sort_key)
             SELECT ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM databases WHERE user_id = ? AND id = ?)",
            binds![user.id, id, database, property.kind, property.name, config, property.sort_key, user.id, database],
        )
    }));
    for id in &wanted {
        let next = databases.get(id);
        statements.extend(user.db.all(
            "SELECT type, config_json FROM database_views WHERE user_id = ? AND database_id = ? ORDER BY id",
            binds![user.id, id],
            |view| {
                let config = remapped_view_config(view.str("config_json")?, &property_ids);
                Ok(Statement::new(
                    "INSERT INTO database_views (user_id, id, database_id, type, config_json)
                     SELECT ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM databases WHERE user_id = ? AND id = ?)",
                    binds![user.id, js::random_uuid(), next, view.str("type")?, config, user.id, next],
                ))
            },
        )?);
    }
    let mut blocks = blocks.into_iter().map(|block| repoint_database(block, &databases)).collect::<Result<Vec<_>>>()?;
    if rows == CopyRows::WithRows {
        let relations = properties.iter().filter(|property| property.kind == "relation").map(|property| property.id.as_str()).collect();
        let pages = copy_rows(user, (source_page, target_page), &databases, &property_ids, &relations, &wanted, &mut statements)?;
        blocks.iter_mut().try_for_each(|block| redirect(block, &pages))?;
    }
    Ok(CopiedBlocks { blocks, statements })
}

/// 让块里的提及指向复制后的页面和行。
fn redirect(block: &mut StoredBlock, pages: &Ids) -> Result<()> {
    let mut content = js::parse_json(&block.content_json).ok_or_else(|| AppError::internal("Unexpected block content"))?;
    rewrite_mentions(&mut content, pages);
    block.content_json = js::to_json(&content);
    Ok(())
}

/// 复制行、单元格和行内正文，返回页面和各行的新旧编号。
fn copy_rows(
    user: &User,
    (source_page, target_page): (&str, &str),
    databases: &Ids,
    properties: &Ids,
    relations: &HashSet<&str>,
    wanted: &[String],
    statements: &mut Vec<Statement>,
) -> Result<Ids> {
    struct SourceRow {
        id: String,
        database: String,
        title: String,
        icon: Option<String>,
        sort_key: String,
    }
    let mut rows = Vec::new();
    for id in wanted {
        rows.extend(user.db.all(
            "SELECT id, database_id, title, icon, sort_key FROM pages
             WHERE user_id = ? AND database_id = ? AND deleted_at IS NULL AND is_template = 0",
            binds![user.id, id],
            |row| {
                Ok(SourceRow {
                    id: row.text("id")?,
                    database: row.text("database_id")?,
                    title: row.text("title")?,
                    icon: row.text_or_null("icon")?,
                    sort_key: row.text("sort_key")?,
                })
            },
        )?);
    }
    let mut pages = Ids::from([(source_page.to_owned(), target_page.to_owned())]);
    pages.extend(rows.iter().map(|row| (row.id.clone(), js::random_uuid())));
    for row in &rows {
        let id = pages.get(&row.id).map(String::as_str).unwrap_or_default();
        let body = live_blocks(user, &row.id)?;
        if body.iter().any(|block| block.kind == "databaseBlock") {
            return Err(AppError::conflict("Cannot duplicate a nested database"));
        }
        let mut copied = copy_blocks(&body, &row.id, id);
        copied.iter_mut().try_for_each(|block| redirect(block, &pages))?;
        statements.push(Statement::new(
            "INSERT INTO pages (user_id, id, parent_id, database_id, position, title, icon, is_favorite,
               sort_key, created_at, updated_at, version) VALUES (?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?, 1)",
            binds![user.id, id, target_page, databases.get(&row.database), row.title, row.icon, row.sort_key, user.now, user.now],
        ));
        statements.extend(indexed_copy(user, id, &row.title, &copied));
        statements.extend(user.db.all(
            "SELECT property_id, value_json FROM page_properties WHERE user_id = ? AND page_id = ?",
            binds![user.id, row.id],
            |cell| {
                let source = cell.str("property_id")?;
                let property = properties.get(source).ok_or_else(|| AppError::conflict("Missing source property"))?;
                let value = if relations.contains(source) {
                    js::to_json(&redirected_ids(cell.str("value_json")?, &pages))
                } else {
                    cell.text("value_json")?
                };
                Ok(Statement::new(
                    "INSERT INTO page_properties (user_id, page_id, property_id, value_json) VALUES (?, ?, ?, ?)",
                    binds![user.id, id, property, value],
                ))
            },
        )?);
    }
    Ok(pages)
}

/// 关联单元格的编号列表，指向一起复制的行时换成新行。
fn redirected_ids(json: &str, pages: &Ids) -> Vec<String> {
    let ids = js::parse_json(json);
    let ids = ids.as_ref().and_then(Value::as_array).unwrap_or_default();
    ids.iter().filter_map(Value::as_str).map(|id| pages.get(id).map_or(id, String::as_str).to_owned()).collect()
}

/// 写入复制来的内容并建立索引。
pub fn indexed_copy(user: &User, page: &str, title: &str, blocks: &[StoredBlock]) -> Vec<Statement> {
    let mut statements = vec![search_upsert(user, SearchKind::Page, page, Some(page), title)];
    statements.extend(copied_block_statements(user, page, blocks, user.now));
    statements.extend(
        blocks.iter().map(|block| search_upsert(user, SearchKind::Block, &block.id, Some(page), &block_plain_text(&block.content_json))),
    );
    statements
}
