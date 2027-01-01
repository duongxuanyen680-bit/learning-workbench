use super::User;
use super::db::{Row, Statement};
use super::paging::{CursorField, CursorPage, encode_cursor, page_args, page_of};
use crate::binds;
use crate::error::{AppError, Result, invalid};
use crate::http::{ListQuery, MAX_RECORD_JSON_BYTES};
use crate::js::{self, Value};
use crate::text_enum;
use serde::Serialize;

text_enum!(ModuleStatus { Absent = "absent", Installed = "installed", Enabled = "enabled", Disabled = "disabled" });

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct StoredRecord {
    pub id: String,
    pub body: Value,
    pub updated_at: String,
}

fn record_from(row: &Row) -> Result<StoredRecord> {
    Ok(StoredRecord { id: row.text("id")?, body: row.json("body_json")?, updated_at: row.iso("updated_at")? })
}

pub fn status(user: &User, module: &str) -> Result<ModuleStatus> {
    let stored = user.db.first("SELECT status FROM user_modules WHERE user_id = ? AND module_id = ?", binds![user.id, module], |row| {
        row.parsed("status", ModuleStatus::parse)
    })?;
    Ok(stored.unwrap_or(ModuleStatus::Absent))
}

pub fn enable(user: &User, module: &str, version: i64) -> Result<ModuleStatus> {
    user.db.batch(vec![
        Statement::new(
            "INSERT INTO user_modules (user_id, module_id, status, schema_version) VALUES (?, ?, 'installed', ?)
             ON CONFLICT (user_id, module_id) DO NOTHING",
            binds![user.id, module, version],
        ),
        Statement::new("UPDATE user_modules SET status = 'enabled' WHERE user_id = ? AND module_id = ?", binds![user.id, module]),
    ])?;
    Ok(ModuleStatus::Enabled)
}

/// 没装过的保持没装过。
pub fn disable(user: &User, module: &str) -> Result<ModuleStatus> {
    user.db.run("UPDATE user_modules SET status = 'disabled' WHERE user_id = ? AND module_id = ?", binds![user.id, module])?;
    status(user, module)
}

pub fn records(user: &User, module: &str, query: &ListQuery) -> Result<CursorPage<StoredRecord>> {
    let page = page_args(query, [CursorField::Id])?;
    let [after] = page.start.unwrap_or_default();
    let rows = user.db.all(
        "SELECT id, body_json, updated_at FROM module_records
         WHERE user_id = ? AND module_id = ? AND id > ? ORDER BY id ASC LIMIT ?",
        binds![user.id, module, after, page.page_size + 1],
        record_from,
    )?;
    Ok(page_of(rows, page.page_size, |row| encode_cursor(&[&row.id]), |row| row))
}

pub fn record(user: &User, module: &str, id: &str) -> Result<Option<StoredRecord>> {
    user.db.first(
        "SELECT id, body_json, updated_at FROM module_records WHERE user_id = ? AND module_id = ? AND id = ?",
        binds![user.id, module, id],
        record_from,
    )
}

fn require_enabled(user: &User, module: &str) -> Result<()> {
    if status(user, module)? == ModuleStatus::Enabled { Ok(()) } else { Err(AppError::ModuleDisabled) }
}

pub fn put_record(user: &User, module: &str, id: &str, body: &Value) -> Result<StoredRecord> {
    let text = js::to_json(body);
    if text.len() > MAX_RECORD_JSON_BYTES {
        return invalid("Record JSON is too large");
    }
    // 更新时间用真实时钟，不受测试时钟影响。
    let written = user.db.run(
        "INSERT INTO module_records (user_id, module_id, id, schema_version, body_json, updated_at)
         SELECT ?, ?, ?, schema_version, ?, ? FROM user_modules
         WHERE user_id = ? AND module_id = ? AND status = 'enabled'
         ON CONFLICT (user_id, module_id, id) DO UPDATE SET
           body_json = excluded.body_json, updated_at = excluded.updated_at, schema_version = excluded.schema_version",
        binds![user.id, module, id, text, js::now_ms(), user.id, module],
    )?;
    if written == 0 {
        require_enabled(user, module)?;
    }
    record(user, module, id)?.ok_or_else(|| AppError::internal("Record write did not persist"))
}

pub fn remove_record(user: &User, module: &str, id: &str) -> Result<bool> {
    let removed = user.db.run(
        "DELETE FROM module_records WHERE user_id = ? AND module_id = ? AND id = ?
         AND EXISTS (SELECT 1 FROM user_modules
           WHERE user_modules.user_id = module_records.user_id
             AND user_modules.module_id = module_records.module_id AND user_modules.status = 'enabled')",
        binds![user.id, module, id],
    )?;
    if removed == 0 {
        require_enabled(user, module)?;
    }
    Ok(removed > 0)
}
