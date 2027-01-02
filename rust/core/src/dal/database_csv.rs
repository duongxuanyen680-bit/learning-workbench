//! 表格的 CSV 导出和导入。

use super::database_rows::insert_row_statement;
use super::database_table::all_rows;
use super::databases::{property_rows, visible_database};
use super::db::{Bind, Statement};
use super::pages::{live_page, tail_key};
use super::{User, sha256_hex};
use crate::binds;
use crate::domain::csv::{CSV_EXPORT_NOTE, CsvPlannedRow, database_to_csv, plan_csv_import};
use crate::domain::databases::DatabaseCreated;
use crate::domain::sort_key::sort_key_between;
use crate::error::{AppError, Result, invalid};
use crate::js;
use std::collections::HashMap;

const INSERT_ATTEMPTS: usize = 5;
const REUSED: &str = "Idempotency key was reused with a different import";

pub struct DatabaseCsv {
    pub csv: String,
    pub note: String,
}

pub fn database_csv(user: &User, database_id: &str) -> Result<Option<DatabaseCsv>> {
    if visible_database(user, database_id)?.is_none() {
        return Ok(None);
    }
    let properties = property_rows(user, database_id)?;
    let rows = all_rows(user, database_id, &properties)?;
    Ok(Some(DatabaseCsv { csv: database_to_csv(&properties, &rows), note: CSV_EXPORT_NOTE.into() }))
}

/// 返回按 CSV 次序排列的行编号。每行一个事务，中途失败后用同一个幂等键重发会接着导。
pub fn import_csv(user: &User, database_id: &str, csv: &str, create_key: &str) -> Result<Option<Vec<String>>> {
    let Some(database) = visible_database(user, database_id)? else { return Ok(None) };
    let planned = plan_csv_import(csv, &property_rows(user, database_id)?)?;
    let prefix = format!("csv:{create_key}:");
    let keyed: Vec<(String, CsvPlannedRow)> =
        planned.into_iter().enumerate().map(|(index, plan)| (format!("{prefix}{}", index + 1), plan)).collect();
    // `;` 紧跟在 `:` 后面，这个区间正好是以 prefix 开头的键。
    let end = format!("csv:{create_key};");
    let mut stored = stored_rows(user, database_id, "create_key >= ? AND create_key < ?", &[&prefix, &end])?;
    claim_import(user, database_id, create_key, &sha256_hex(csv), &keyed, &stored)?;
    let mut tail = None;
    let ids = keyed.iter().map(|(key, plan)| match stored.remove(key) {
        Some(row) => Ok(row.id),
        None => insert_row(user, &database, plan, key, &mut tail),
    });
    ids.collect::<Result<_>>().map(Some)
}

/// 已经用某个创建键写进去的行。
struct StoredRow {
    id: String,
    title: String,
    cells: HashMap<String, String>,
}

impl StoredRow {
    /// 这次要写的标题和格子是否都和库里一样。库里多出来的格子不管。
    fn matches(&self, plan: &CsvPlannedRow) -> bool {
        self.title == plan.title && plan.cells.iter().all(|cell| self.cells.get(&cell.property_id) == cell.json.as_ref())
    }
}

/// 按创建键读回行和它们的格子。`condition` 限定 `create_key`。
fn stored_rows(user: &User, database_id: &str, condition: &str, keys: &[&str]) -> Result<HashMap<String, StoredRow>> {
    let mut params = binds![user.id, database_id];
    params.extend(keys.iter().map(Bind::bind));
    let mut rows = HashMap::new();
    user.db.all(
        &format!(
            "SELECT pages.create_key, pages.id, pages.title, cell.property_id, cell.value_json FROM pages
             LEFT JOIN page_properties AS cell ON cell.user_id = pages.user_id AND cell.page_id = pages.id
             WHERE pages.user_id = ? AND pages.database_id = ? AND pages.deleted_at IS NULL AND {condition}"
        ),
        params,
        |row| {
            let (id, title) = (row.text("id")?, row.text("title")?);
            let stored = rows.entry(row.text("create_key")?).or_insert_with(|| StoredRow { id, title, cells: HashMap::new() });
            if let Some(property) = row.text_or_null("property_id")? {
                stored.cells.insert(property, row.text("value_json")?);
            }
            Ok(())
        },
    )?;
    Ok(rows)
}

/// 核对这个幂等键以前导入过什么，第一次导入时记下全文的指纹。对不上就整个拒绝。
fn claim_import(
    user: &User,
    database_id: &str,
    create_key: &str,
    body_hash: &str,
    keyed: &[(String, CsvPlannedRow)],
    stored: &HashMap<String, StoredRow>,
) -> Result<()> {
    let recorded = || {
        user.db.first(
            "SELECT body_hash FROM csv_imports WHERE user_id = ? AND database_id = ? AND create_key = ?",
            binds![user.id, database_id, create_key],
            |row| row.text("body_hash"),
        )
    };
    let record = recorded()?;
    // 记过指纹的导入可能断在中途，缺的行接着建。没记过却已经有行时，必须一行不差。
    let may_lack = record.is_some() || stored.is_empty();
    let consistent = record.as_deref().is_none_or(|hash| hash == body_hash)
        && (may_lack || stored.len() == keyed.len())
        && keyed.iter().all(|(key, plan)| stored.get(key).map_or(may_lack, |row| row.matches(plan)));
    if !consistent {
        return invalid(REUSED);
    }
    if record.is_none() {
        let inserted = user.db.run(
            "INSERT INTO csv_imports (user_id, database_id, create_key, body_hash) VALUES (?, ?, ?, ?)
             ON CONFLICT (user_id, database_id, create_key) DO NOTHING",
            binds![user.id, database_id, create_key, body_hash],
        )?;
        // 别的请求抢先记下了同一个键。
        if inserted == 0 && recorded()?.as_deref() != Some(body_hash) {
            return invalid(REUSED);
        }
    }
    Ok(())
}

/// 上一行写完时库的版本，和那一行的排序键。
type Tail = Option<((u64, i64), String)>;

fn insert_row(user: &User, database: &DatabaseCreated, plan: &CsvPlannedRow, create_key: &str, tail: &mut Tail) -> Result<String> {
    for _ in 0..INSERT_ATTEMPTS {
        let id = js::random_uuid();
        // 整段锁住连接，记下的版本号才正好对应这次写入。
        let written = user.db.with(|_| {
            // 上一行写完后库没动过，末尾就还是那一行，不用再查。
            let key = match tail.take() {
                Some((revision, last)) if revision == user.db.revision()? => sort_key_between(Some(&last), None)?,
                _ => tail_key(user, &id, Some(&database.page_id))?,
            };
            let mut statements = vec![insert_row_statement(user, database, &id, &plan.title, Some(create_key), false, &key)];
            statements.extend(plan.cells.iter().filter_map(|cell| {
                Some(Statement::new(
                    "INSERT INTO page_properties (user_id, page_id, property_id, value_json) VALUES (?, ?, ?, ?)",
                    binds![user.id, id, cell.property_id, cell.json.as_deref()?],
                ))
            }));
            let row = user.db.batch_returning(statements, live_page)?;
            if row.is_some() {
                *tail = Some((user.db.revision()?, key));
            }
            Ok(row)
        });
        match written {
            Ok(Some(_)) => return Ok(id),
            Ok(None) => {}
            Err(error) if error.is_create_key_conflict() => {
                let claimed = stored_rows(user, &database.id, "create_key = ?", &[create_key])?
                    .remove(create_key)
                    .ok_or_else(|| AppError::conflict("Create key is in progress"))?;
                return if claimed.matches(plan) { Ok(claimed.id) } else { invalid(REUSED) };
            }
            Err(error) => return Err(error),
        }
    }
    Err(AppError::conflict("Row was not created"))
}
