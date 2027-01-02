//! 读出整张表的行，连同关联、汇总和公式的值，并留住最近排好的结果供翻页用。

use super::databases::{property_rows, stored_view, visible_database};
use super::db::Bind;
use super::{BIND_CHUNK, User, db::marks};
use crate::binds;
use crate::domain::cells::{CellValue, ComputedRow, RowCells, cell_from_json};
use crate::domain::computed_cells::{FormulaDatabase, LinkedPage, MAX_FORMULA_HOPS, project_computed_cells};
use crate::domain::database_rows::{DatabaseQueryRow, LoadedRow, order_rows, to_public_row};
use crate::domain::dates::today_taipei;
use crate::domain::properties::{DatabaseProperty, PropertyType};
use crate::domain::views::ViewConfig;
use crate::error::{AppError, Result};
use crate::js;
use parking_lot::Mutex;
use serde_json::value::RawValue;
use std::collections::{HashMap, HashSet, VecDeque};
use std::sync::Arc;

/// 读哪些行。
#[derive(Clone, Copy)]
pub enum Rows<'a> {
    /// 除模板以外的全部行。
    All,
    /// 全部行，外加这一行。它可以是模板。
    AllAnd(&'a str),
    /// 只要这一行。
    Only(&'a str),
}

pub fn load_rows(user: &User, database_id: &str, properties: &[DatabaseProperty], rows: Rows) -> Result<Vec<LoadedRow>> {
    let (filter, id) = match rows {
        Rows::All => ("is_template = 0 AND ? IS NULL", None),
        Rows::AllAnd(id) => ("(is_template = 0 OR id = ?)", Some(id)),
        Rows::Only(id) => ("id = ?", Some(id)),
    };
    let wanted = format!("user_id = ? AND database_id = ? AND deleted_at IS NULL AND {filter}");
    let mut cells = load_cells(user, database_id, properties, &wanted, id)?;
    user.db.all(
        &format!("SELECT id, title, sort_key, created_at, updated_at FROM pages WHERE {wanted}"),
        binds![user.id, database_id, id],
        |row| {
            let id = row.text("id")?;
            Ok(LoadedRow {
                cells: cells.remove(&id).unwrap_or_default(),
                id,
                title: row.text("title")?,
                sort_key: row.text("sort_key")?,
                created_at: row.iso("created_at")?,
                updated_at: row.iso("updated_at")?,
                created_at_ms: row.int("created_at")?,
                updated_at_ms: row.int("updated_at")?,
            })
        },
    )
}

fn load_cells(
    user: &User,
    database_id: &str,
    properties: &[DatabaseProperty],
    wanted: &str,
    id: Option<&str>,
) -> Result<HashMap<String, RowCells>> {
    let columns: HashMap<&str, &DatabaseProperty> = properties.iter().map(|property| (property.id.as_str(), property)).collect();
    let mut file_names = HashMap::new();
    if properties.iter().any(|property| property.kind() == PropertyType::File) {
        file_names.extend(user.db.all(
            "SELECT id, name FROM files WHERE user_id = ? AND status = 'ready' AND id IN (
               SELECT json_extract(value_json, '$.fileId') FROM page_properties WHERE user_id = ? AND property_id IN (
                 SELECT id FROM database_properties WHERE user_id = ? AND database_id = ? AND type = 'file'))",
            binds![user.id, user.id, user.id, database_id],
            |row| Ok((row.text("id")?, row.text_or_null("name")?)),
        )?);
    }
    let mut cells: HashMap<String, RowCells> = HashMap::new();
    user.db.all(
        &format!(
            "SELECT page_id, property_id, value_json FROM page_properties
             WHERE user_id = ? AND page_id IN (SELECT id FROM pages WHERE {wanted})"
        ),
        binds![user.id, user.id, database_id, id],
        |row| {
            let Some(property) = columns.get(row.str("property_id")?) else { return Ok(()) };
            let Some(mut cell) = cell_from_json(property.kind(), row.str("value_json")?) else { return Ok(()) };
            if let CellValue::File { file_id, name } = &mut cell {
                *name = file_names.get(file_id).cloned().flatten();
            }
            let page = row.str("page_id")?;
            if !cells.contains_key(page) {
                cells.insert(page.to_owned(), RowCells::new());
            }
            if let Some(row_cells) = cells.get_mut(page) {
                row_cells.insert(property.id.clone(), cell);
            }
            Ok(())
        },
    )?;
    Ok(cells)
}

/// 要读别的行才能算的列。
pub fn needs_computing(properties: &[DatabaseProperty]) -> bool {
    properties.iter().any(|property| matches!(property.kind(), PropertyType::Relation | PropertyType::Rollup | PropertyType::Formula))
}

/// 汇总会用到的另一张表。
struct Linked {
    id: String,
    properties: Vec<DatabaseProperty>,
    rows: Vec<LoadedRow>,
}

/// 沿汇总列找到还要读的表，连同离起点几步。走得太深的汇总列记进 `hop_cycles`。
fn follow_rollups(properties: &[DatabaseProperty], depth: usize, queue: &mut Vec<(String, usize)>, hop_cycles: &mut HashSet<String>) {
    for property in properties {
        let Some(rollup) = property.config.rollup() else { continue };
        let relation = properties.iter().find(|item| item.id == rollup.relation_property_id).and_then(|item| item.config.relation());
        let Some(relation) = relation else { continue };
        if depth + 1 > MAX_FORMULA_HOPS {
            hop_cycles.insert(property.id.clone());
        } else if queue.iter().all(|(id, _)| *id != relation.target_database_id) {
            queue.push((relation.target_database_id.clone(), depth + 1));
        }
    }
}

/// 整张表的关联、汇总和公式，按行编号取。没有这类列时为空。
pub fn computed_table(
    user: &User,
    database_id: &str,
    properties: &[DatabaseProperty],
    rows: &[LoadedRow],
) -> Result<HashMap<String, ComputedRow>> {
    if !needs_computing(properties) {
        return Ok(HashMap::new());
    }
    let mut hop_cycles = HashSet::new();
    let mut queue = vec![(database_id.to_owned(), 0)];
    follow_rollups(properties, 0, &mut queue, &mut hop_cycles);
    let mut linked: Vec<Linked> = Vec::new();
    while let Some((id, depth)) = queue.get(linked.len() + 1).cloned() {
        let properties = property_rows(user, &id)?;
        let rows = load_rows(user, &id, &properties, Rows::All)?;
        follow_rollups(&properties, depth, &mut queue, &mut hop_cycles);
        linked.push(Linked { id, properties, rows });
    }
    let mut databases = vec![FormulaDatabase { id: database_id, properties, rows }];
    databases.extend(linked.iter().map(|table| FormulaDatabase { id: &table.id, properties: &table.properties, rows: &table.rows }));
    let live = live_pages(user, &databases)?;
    project_computed_cells(&databases, &live, user.now, &hop_cycles)
}

/// 关联里提到的页面中还能用的。
fn live_pages(user: &User, databases: &[FormulaDatabase]) -> Result<HashMap<String, LinkedPage>> {
    let cells = databases.iter().flat_map(|database| database.rows).flat_map(|row| row.cells.values());
    let ids: HashSet<&str> =
        cells.filter_map(|cell| if let CellValue::Relation(ids) = cell { Some(ids) } else { None }).flatten().map(String::as_str).collect();
    let ids: Vec<&str> = ids.into_iter().collect();
    let mut live = HashMap::with_capacity(ids.len());
    for chunk in ids.chunks(BIND_CHUNK) {
        let mut binds = binds![user.id];
        binds.extend(chunk.iter().map(Bind::bind));
        live.extend(user.db.all(
            &format!(
                "SELECT id, title, database_id FROM pages
                 WHERE user_id = ? AND deleted_at IS NULL AND database_id IS NOT NULL AND id IN ({})",
                marks(chunk.len())
            ),
            binds,
            |row| Ok((row.text("id")?, LinkedPage { title: row.text("title")?, database_id: row.text("database_id")? })),
        )?);
    }
    Ok(live)
}

/// 按 `view` 筛选、排序，换成接口里的形状逐行交给 `each`。
fn each_ordered(
    user: &User,
    database_id: &str,
    properties: &[DatabaseProperty],
    view: &ViewConfig,
    mut each: impl FnMut(DatabaseQueryRow) -> Result<()>,
) -> Result<()> {
    let rows = load_rows(user, database_id, properties, Rows::All)?;
    let computed = computed_table(user, database_id, properties, &rows)?;
    order_rows(&rows, properties, view, &computed)
        .into_iter()
        .try_for_each(|row| each(to_public_row(row, properties, computed.get(&row.id))))
}

/// 不看视图，按手动顺序给出全部行。
pub fn all_rows(user: &User, database_id: &str, properties: &[DatabaseProperty]) -> Result<Vec<DatabaseQueryRow>> {
    let mut rows = Vec::new();
    each_ordered(user, database_id, properties, &ViewConfig::default(), |row| {
        rows.push(row);
        Ok(())
    })?;
    Ok(rows)
}

/// 排好的表。行写成 JSON 存着，比留着各个值省内存，翻页时也不用再写一遍。
pub struct OrderedTable {
    revision: (u64, i64),
    user: String,
    database: String,
    unfiltered: bool,
    /// 公式里的 `now()` 只到天。
    today: String,
    pub rows: Vec<OrderedRow>,
}

pub struct OrderedRow {
    pub id: String,
    pub json: Arc<RawValue>,
}

const CACHED_TABLES: usize = 4;

/// 同一版数据里最近读过的几张表。数据一变就全部作废。
#[derive(Default)]
pub struct TableCache(Mutex<VecDeque<Arc<OrderedTable>>>);

/// 整张表，已经按视图筛选和排序。表不存在时为 None。
pub fn ordered_table(user: &User, database_id: &str, unfiltered: bool) -> Result<Option<Arc<OrderedTable>>> {
    // 先记版本再读数据：读的途中有人写入，这份结果就不会再被用到。
    let revision = user.db.revision()?;
    let today = today_taipei(user.now)?;
    let cached = user
        .db
        .tables
        .0
        .lock()
        .iter()
        .find(|table| {
            table.revision == revision
                && table.user == user.id
                && table.database == database_id
                && table.unfiltered == unfiltered
                && table.today == today
        })
        .cloned();
    if cached.is_some() {
        return Ok(cached);
    }
    if visible_database(user, database_id)?.is_none() {
        return Ok(None);
    }
    let properties = property_rows(user, database_id)?;
    let view = if unfiltered { ViewConfig::default() } else { stored_view(user, database_id, &properties)?.0 };
    let mut rows = Vec::new();
    each_ordered(user, database_id, &properties, &view, |row| {
        let json = RawValue::from_string(js::to_json(&row)).map_err(|error| AppError::internal(error.to_string()))?;
        rows.push(OrderedRow { id: row.id, json: json.into() });
        Ok(())
    })?;
    let table = Arc::new(OrderedTable { revision, user: user.id.into(), database: database_id.into(), unfiltered, today, rows });
    let mut tables = user.db.tables.0.lock();
    tables.retain(|table| table.revision == revision);
    tables.truncate(CACHED_TABLES - 1);
    tables.push_front(table.clone());
    Ok(Some(table))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::dal::database_rows::{create_row, set_cell};
    use crate::dal::databases::{create_database, replace_database_view};
    use crate::dal::db::Db;
    use crate::dal::pages::create_page;
    use crate::domain::cells::parse_cell_request;
    use crate::domain::databases::{RowCreate, parse_database_create};
    use crate::domain::pages::PageCreate;
    use crate::runtime::{migrate::apply_migrations, object_store::ObjectStore};
    use serde_json::{Value, json};
    use std::path::Path;

    fn body(value: Value) -> js::Value {
        js::parse_json(&value.to_string()).unwrap()
    }

    fn database(user: &User) -> String {
        let page = PageCreate { title: "页".into(), icon: None, parent_id: None, template_id: None };
        let page = create_page(user, &page, None).unwrap().unwrap();
        let input = parse_database_create(&body(json!({ "pageId": page.id, "placement": "page" }))).unwrap();
        create_database(user, input).unwrap().unwrap().id
    }

    fn column(user: &User, database: &str, id: &str, kind: &str, config: Value) {
        user.db
            .run(
                "INSERT INTO database_properties (user_id, id, database_id, type, name, config_json, sort_key) VALUES (?, ?, ?, ?, ?, ?, ?)",
                binds![user.id, id, database, kind, id, config.to_string(), id],
            )
            .unwrap();
    }

    fn row(user: &User, database: &str, title: &str) -> String {
        let input = RowCreate { title: title.into(), template_id: None };
        create_row(user, database, &input, None).unwrap().unwrap().id
    }

    fn write(user: &User, database: &str, row: &str, column: &str, value: Value) {
        let input = parse_cell_request(&body(json!({ "propertyId": column, "value": value }))).unwrap();
        set_cell(user, database, row, &input).unwrap().unwrap();
    }

    fn read(user: &User, database: &str) -> Vec<Value> {
        let table = ordered_table(user, database, false).unwrap().unwrap();
        table.rows.iter().map(|row| serde_json::from_str(row.json.get()).unwrap()).collect()
    }

    #[test]
    fn reads_are_fresh_after_every_kind_of_write() {
        let dir = tempfile::tempdir().unwrap();
        let file = dir.path().join("db.sqlite");
        let db = Db::open(&file).unwrap();
        apply_migrations(&db, &Path::new(env!("CARGO_MANIFEST_DIR")).join("../../worker/migrations")).unwrap();
        let objects = ObjectStore::new(dir.path()).unwrap();
        let user = User { db: &db, objects: &objects, id: "usr_default", now: 1_700_000_000_000 };

        let (main, other) = (database(&user), database(&user));
        column(&user, &other, "score", "number", json!({}));
        column(&user, &main, "num", "number", json!({}));
        let relation = json!({ "relation": { "targetDatabaseId": other, "twoWay": false, "reversePropertyId": null } });
        column(&user, &main, "rel", "relation", relation);
        let rollup = json!({ "rollup": { "relationPropertyId": "rel", "targetPropertyId": "score", "fn": "sum" } });
        column(&user, &main, "total", "rollup", rollup);
        let (first, second) = (row(&user, &main, "甲"), row(&user, &main, "乙"));
        let linked = row(&user, &other, "丙");
        write(&user, &main, &first, "rel", json!([linked]));
        write(&user, &other, &linked, "score", json!(1));

        // 没有写入时两次读的是同一份缓存。
        let cached = ordered_table(&user, &main, false).unwrap().unwrap();
        assert!(Arc::ptr_eq(&cached, &ordered_table(&user, &main, false).unwrap().unwrap()));
        assert_eq!(read(&user, &main)[0]["cells"]["total"], json!(1));

        write(&user, &main, &second, "num", json!(5));
        assert_eq!(read(&user, &main)[1]["cells"]["num"], json!(5));

        let view = json!({ "filters": [], "sorts": [{ "propertyId": "num", "direction": "desc" }] });
        replace_database_view(&user, &main, &body(view)).unwrap().unwrap();
        assert_eq!(read(&user, &main)[0]["id"], json!(second));

        write(&user, &other, &linked, "score", json!(7));
        assert_eq!(read(&user, &main)[1]["cells"]["total"], json!(7));

        let outside = rusqlite::Connection::open(&file).unwrap();
        outside.execute("UPDATE pages SET title = '丁' WHERE id = ?", [&second]).unwrap();
        assert_eq!(read(&user, &main)[0]["title"], json!("丁"));
    }
}
