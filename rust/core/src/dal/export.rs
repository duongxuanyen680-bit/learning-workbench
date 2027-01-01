//! 整个工作区导出成一组文件：页面是 Markdown，数据库是 CSV，附件按原样。

use std::io::Read;

use super::User;
use super::database_csv::database_csv;
use super::markdown::page_markdown;
use crate::domain::csv::CSV_EXPORT_NOTE;
use crate::domain::files::file_object_key;
use crate::domain::ids::is_row_id;
use crate::domain::zip::zip_safe_segment;
use crate::error::{AppError, Result, invalid, refusals};

/// 一个压缩包最多放多少个条目（含导出说明），以及附件总共多大。
const MAX_EXPORT_ENTRIES: usize = 200;
const MAX_EXPORT_FILE_BYTES: i64 = 20 * 1024 * 1024;

const PAGES: &str = "FROM pages
     WHERE user_id = ? AND deleted_at IS NULL AND is_template = 0 AND database_id IS NULL";
const DATABASES: &str = "FROM databases
     JOIN pages AS host
       ON host.user_id = databases.user_id
      AND host.id = databases.page_id
      AND host.deleted_at IS NULL
      AND host.is_template = 0
     WHERE databases.user_id = ?
       AND databases.placement IN ('page', 'inline')";
const FILES: &str = "FROM files WHERE user_id = ? AND status = 'ready'";

fn missing() -> AppError {
    AppError::internal("Export entry missing")
}

/// 编号要拼进压缩包的路径，格式不对就不导出。
fn entry_id(id: String) -> Result<String> {
    if is_row_id(&id) { Ok(id) } else { Err(missing()) }
}

fn too_large<T>() -> Result<T> {
    invalid(refusals::EXPORT_TOO_LARGE)
}

/// 压缩包里的条目，按 `(路径, 内容)` 给出。先数清楚再读正文和附件，超限时什么都不读。
pub fn export_workspace(user: &User, include_files: bool) -> Result<Vec<(String, Vec<u8>)>> {
    let count = |from: &str| {
        let sql = format!("SELECT COUNT(*) AS n {from}");
        Ok::<_, AppError>(user.db.first(&sql, crate::binds![user.id], |row| row.int("n"))?.unwrap_or(0))
    };
    let mut total = count(PAGES)? + count(DATABASES)?;
    if include_files {
        let sql = format!("SELECT COUNT(*) AS n, COALESCE(SUM(byte_count), 0) AS bytes {FILES}");
        let (files, bytes) = user.db.first(&sql, crate::binds![user.id], |row| Ok((row.int("n")?, row.int("bytes")?)))?.unwrap_or_default();
        if bytes > MAX_EXPORT_FILE_BYTES {
            return too_large();
        }
        total += files;
    }
    if total + 1 > MAX_EXPORT_ENTRIES as i64 {
        return too_large();
    }

    let pages = user.db.all(&format!("SELECT id {PAGES} ORDER BY id ASC"), crate::binds![user.id], |row| row.text("id"))?;
    let databases =
        user.db.all(&format!("SELECT databases.id AS id {DATABASES} ORDER BY databases.id ASC"), crate::binds![user.id], |row| {
            row.text("id")
        })?;
    let files = if include_files {
        user.db.all(&format!("SELECT id, name {FILES} ORDER BY id ASC"), crate::binds![user.id], |row| {
            Ok((row.text("id")?, row.text_or_null("name")?.unwrap_or_default()))
        })?
    } else {
        Vec::new()
    };
    if pages.len() + databases.len() + files.len() + 1 > MAX_EXPORT_ENTRIES {
        return too_large();
    }

    let mut entries = vec![("导出说明.txt".to_owned(), CSV_EXPORT_NOTE.into())];
    for id in pages {
        let id = entry_id(id)?;
        let page = page_markdown(user, &id)?.ok_or_else(missing)?;
        entries.push((format!("pages/{id}.md"), page.markdown.into_bytes()));
    }
    for id in databases {
        let id = entry_id(id)?;
        let table = database_csv(user, &id)?.ok_or_else(missing)?;
        entries.push((format!("databases/{id}.csv"), table.csv.into_bytes()));
    }
    for (id, name) in files {
        let id = entry_id(id)?;
        let (mut stored, _) = user.objects.open(&file_object_key(user.id, &id))?.ok_or_else(missing)?;
        let mut bytes = Vec::new();
        stored.read_to_end(&mut bytes)?;
        entries.push((format!("files/{id}/{}", zip_safe_segment(&name)), bytes));
    }
    Ok(entries)
}
