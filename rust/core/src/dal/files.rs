//! 附件的登记、状态、删除和提取出的正文。字节本身在对象存储里。

use std::collections::HashSet;

use super::User;
use super::db::{Bind, Row, Statement, marks};
use super::file_references::FILE_REFERENCES;
use super::paging::{CursorField, CursorPage, encode_cursor, page_args, page_of};
use super::search::{SearchKind, search_upsert};
use crate::domain::files::{
    FileCreate, FileMeta, FileStatus, FileTextCommand, FileTextState, MAX_USER_FILE_BYTES, PENDING_FILE_MS, file_object_key,
};
use crate::error::{AppError, Result, invalid, refusals};
use crate::http::ListQuery;
use crate::js;

const PDF: &str = "application/pdf";

/// 一次登记好的上传。`expires_at` 之前可以传内容。
pub struct UploadSlot {
    pub id: String,
    pub byte_count: i64,
    pub expires_at: i64,
}

/// 上传内容时附件所处的状态。
pub enum FileSlot {
    Ready(FileMeta),
    Pending { file: FileMeta, expires_at: i64 },
    Expired,
}

pub enum SavedText {
    Saved(FileTextState),
    Missing,
    NotPdf,
}

const META_COLUMNS: &str = "id, name, content_type, byte_count, page_id, status, created_at, updated_at";

fn file_meta(row: &Row) -> Result<FileMeta> {
    let created = row.int_or_null("created_at")?.unwrap_or(0);
    let updated = row.int_or_null("updated_at")?.unwrap_or(created);
    Ok(FileMeta {
        id: row.text("id")?,
        name: row.text_or_null("name")?.unwrap_or_default(),
        content_type: row.text("content_type")?,
        byte_count: row.int("byte_count")?,
        page_id: row.text_or_null("page_id")?,
        status: if row.str("status")? == FileStatus::Pending.as_str() { FileStatus::Pending } else { FileStatus::Ready },
        created_at: js::iso_time(created),
        updated_at: js::iso_time(updated),
    })
}

pub fn get_file(user: &User, id: &str) -> Result<Option<FileMeta>> {
    let sql = format!("SELECT {META_COLUMNS} FROM files WHERE user_id = ? AND id = ?");
    user.db.first(&sql, crate::binds![user.id, id], file_meta)
}

fn page_is_live(user: &User, page_id: &str) -> Result<bool> {
    user.db.exists("SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL", crate::binds![user.id, page_id])
}

/// 登记一个待上传的文件，顺带清掉过期的登记。页面不存在时为 None。
pub fn reserve_file(user: &User, input: &FileCreate) -> Result<Option<UploadSlot>> {
    if let Some(page) = input.page_id
        && !page_is_live(user, page)?
    {
        return Ok(None);
    }
    let id = js::random_uuid();
    let expires_at = user.now + PENDING_FILE_MS;
    let expired = user.db.all(
        "SELECT r2_key FROM files
         WHERE user_id = ? AND status = 'pending' AND (expires_at IS NULL OR expires_at < ?)",
        crate::binds![user.id, user.now],
        |row| row.text("r2_key"),
    )?;
    // 先写一下用户行拿到写锁再求和，两个登记不会同时通过额度检查。
    let changes = user.db.batch(vec![
        Statement::new("UPDATE users SET created_at = created_at WHERE id = ?", crate::binds![user.id]),
        Statement::new(
            "DELETE FROM files
             WHERE user_id = ? AND status = 'pending' AND (expires_at IS NULL OR expires_at < ?)",
            crate::binds![user.id, user.now],
        ),
        Statement::new(
            "INSERT INTO files (
               user_id, id, byte_count, content_type, r2_key, status, name, page_id, created_at, updated_at, expires_at
             )
             SELECT ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?
             WHERE (
               SELECT COALESCE(SUM(byte_count), 0) FROM files
               WHERE user_id = ?
                 AND (status = 'ready' OR (status = 'pending' AND expires_at IS NOT NULL AND expires_at >= ?))
             ) + ? <= ?",
            crate::binds![
                user.id,
                id,
                input.byte_count,
                input.content_type,
                file_object_key(user.id, &id),
                input.name,
                input.page_id,
                user.now,
                user.now,
                expires_at,
                user.id,
                user.now,
                input.byte_count,
                MAX_USER_FILE_BYTES
            ],
        ),
    ])?;
    if !expired.is_empty() {
        let sql = format!("SELECT r2_key FROM files WHERE user_id = ? AND r2_key IN ({})", marks(expired.len()));
        let params = std::iter::once(user.id.bind()).chain(expired.iter().map(Bind::bind)).collect();
        let live: HashSet<String> = user.db.all(&sql, params, |row| row.text("r2_key"))?.into_iter().collect();
        for key in expired.iter().filter(|key| !live.contains(*key)) {
            user.objects.delete(key)?;
        }
    }
    if changes.get(2).is_none_or(|&inserted| inserted < 1) {
        return invalid(refusals::STORAGE_QUOTA);
    }
    Ok(Some(UploadSlot { id, byte_count: input.byte_count, expires_at }))
}

pub fn file_slot(user: &User, id: &str) -> Result<Option<FileSlot>> {
    let sql = format!("SELECT {META_COLUMNS}, expires_at FROM files WHERE user_id = ? AND id = ?");
    user.db.first(&sql, crate::binds![user.id, id], |row| {
        let file = file_meta(row)?;
        Ok(match (file.status, row.int_or_null("expires_at")?) {
            (FileStatus::Ready, _) => FileSlot::Ready(file),
            (FileStatus::Pending, Some(expires_at)) if expires_at >= user.now => FileSlot::Pending { file, expires_at },
            _ => FileSlot::Expired,
        })
    })
}

/// 内容传完后转为可用。登记已经过期或不在时为 None。
pub fn mark_file_ready(user: &User, id: &str, content_type: &str) -> Result<Option<FileMeta>> {
    let sql = format!(
        "UPDATE files
         SET status = 'ready', content_type = ?, updated_at = ?, expires_at = NULL
         WHERE user_id = ? AND id = ? AND status = 'pending'
           AND expires_at IS NOT NULL AND expires_at >= ?
         RETURNING {META_COLUMNS}"
    );
    let Some(file) = user.db.first(&sql, crate::binds![content_type, user.now, user.id, id, user.now], file_meta)? else {
        return Ok(None);
    };
    let live = match &file.page_id {
        Some(page) => page_is_live(user, page)?,
        None => true,
    };
    let mut statements = Vec::new();
    if live && !file.name.is_empty() {
        statements.push(search_upsert(user, SearchKind::File, &file.id, file.page_id.as_deref(), &file.name));
    }
    if file.content_type == PDF {
        statements.push(Statement::new(
            "INSERT OR IGNORE INTO file_text (user_id, file_id, state, char_count, updated_at)
             VALUES (?, ?, 'pending', 0, ?)",
            crate::binds![user.id, file.id, user.now],
        ));
    }
    if !statements.is_empty() {
        user.db.batch(statements)?;
    }
    Ok(Some(file))
}

pub fn list_files(user: &User, query: &ListQuery) -> Result<CursorPage<FileMeta>> {
    let args = page_args(query, [CursorField::Time, CursorField::Id])?;
    let [created, after_id] = args.start.unwrap_or_else(|| ["-1".into(), String::new()]);
    // 游标格式已经检查过，最多 15 位数字。
    let created: i64 = created.parse().map_err(|_| AppError::validation("Invalid cursor"))?;
    let sql = format!(
        "SELECT {META_COLUMNS}
         FROM files
         WHERE user_id = ? AND status = 'ready'
           AND (COALESCE(created_at, 0) > ? OR (COALESCE(created_at, 0) = ? AND id > ?))
         ORDER BY COALESCE(created_at, 0), id
         LIMIT ?"
    );
    let rows = user.db.all(&sql, crate::binds![user.id, created, created, after_id, args.page_size + 1], |row| {
        Ok((row.int_or_null("created_at")?.unwrap_or(0), file_meta(row)?))
    })?;
    let cursor_of = |(created, file): &(i64, FileMeta)| encode_cursor(&[&created.to_string(), &file.id]);
    Ok(page_of(rows, args.page_size, cursor_of, |(_, file)| file))
}

/// 删除没有被任何页面、历史版本和属性引用的附件。不存在时为 false。
pub fn remove_file(user: &User, id: &str) -> Result<bool> {
    let key =
        user.db.first("SELECT r2_key FROM files WHERE user_id = ? AND id = ?", crate::binds![user.id, id], |row| row.text("r2_key"))?;
    let Some(key) = key else { return Ok(false) };
    let delete = format!(
        "WITH {FILE_REFERENCES} DELETE FROM files WHERE user_id = ? AND id = ?
         AND NOT EXISTS (SELECT 1 FROM file_refs WHERE user_id = ? AND file_id = ?) RETURNING id"
    );
    let removed = user.db.batch_returning(
        vec![
            Statement::new(delete, crate::binds![user.id, id, user.id, id]),
            Statement::new(
                "DELETE FROM search_docs WHERE user_id = ? AND kind = 'file' AND doc_id = ? AND NOT EXISTS (SELECT 1 FROM files WHERE user_id = ? AND id = ?)",
                crate::binds![user.id, id, user.id, id],
            ),
            Statement::new(
                "DELETE FROM file_text WHERE user_id = ? AND file_id = ? AND NOT EXISTS (SELECT 1 FROM files WHERE user_id = ? AND id = ?)",
                crate::binds![user.id, id, user.id, id],
            ),
        ],
        |_| Ok(()),
    )?;
    if removed.is_none() {
        return Err(AppError::conflict("Attachment is referenced"));
    }
    user.objects.delete(&key)?;
    Ok(true)
}

/// 文件不存在或还没传完时为 None。
pub fn file_text_state(user: &User, id: &str) -> Result<Option<FileTextState>> {
    let Some(file) = get_file(user, id)?.filter(|file| file.status == FileStatus::Ready) else {
        return Ok(None);
    };
    if file.content_type != PDF {
        return Ok(Some(FileTextState::None));
    }
    let state = user.db.first("SELECT state FROM file_text WHERE user_id = ? AND file_id = ?", crate::binds![user.id, id], |row| {
        Ok(FileTextState::parse(row.str("state")?))
    })?;
    Ok(Some(state.flatten().unwrap_or(FileTextState::None)))
}

/// 记下浏览器提取 PDF 文字的结果，并让文字能被搜到。
pub fn save_file_text(user: &User, id: &str, command: &FileTextCommand) -> Result<SavedText> {
    let Some(file) = get_file(user, id)?.filter(|file| file.status == FileStatus::Ready) else {
        return Ok(SavedText::Missing);
    };
    if file.content_type != PDF {
        return Ok(SavedText::NotPdf);
    }
    let (state, body) = match command {
        FileTextCommand::Failed => (FileTextState::Failed, None),
        FileTextCommand::Scanned => (FileTextState::Scanned, None),
        FileTextCommand::Text(text) => (FileTextState::Done, Some(text)),
    };
    let search_text = match body {
        Some(body) if !file.name.is_empty() => format!("{}\n{body}", file.name),
        Some(body) => body.clone(),
        None => file.name.clone(),
    };
    user.db.batch(vec![
        Statement::new(
            "INSERT INTO file_text (user_id, file_id, state, char_count, updated_at)
             VALUES (?, ?, ?, ?, ?)
             ON CONFLICT (user_id, file_id) DO UPDATE SET
               state = excluded.state,
               char_count = excluded.char_count,
               updated_at = excluded.updated_at",
            crate::binds![user.id, id, state, body.map_or(0, |body| js::code_points(body)), user.now],
        ),
        search_upsert(user, SearchKind::File, &file.id, file.page_id.as_deref(), &search_text),
    ])?;
    Ok(SavedText::Saved(state))
}

/// 删掉一条还没传完的登记和它写了一半的对象。
pub fn expire_pending_file(user: &User, id: &str) -> Result<bool> {
    let key = user.db.first(
        "SELECT r2_key FROM files WHERE user_id = ? AND id = ? AND status = 'pending'",
        crate::binds![user.id, id],
        |row| row.text("r2_key"),
    )?;
    let Some(key) = key else { return Ok(false) };
    if user.db.run("DELETE FROM files WHERE user_id = ? AND id = ? AND status = 'pending'", crate::binds![user.id, id])? < 1 {
        return Ok(false);
    }
    user.objects.delete(&key)?;
    Ok(true)
}
