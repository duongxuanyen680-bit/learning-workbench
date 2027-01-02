use super::User;
use super::db::{Row, Statement};
use super::subjects::{UNCATEGORIZED, require_owned_subject};
use crate::binds;
use crate::domain::dates::today_taipei;
use crate::domain::review::{
    CauseKey, DEFAULT_DAILY_CAP, DEFAULT_LADDER, ReviewAnswer, ReviewItem, ReviewItemCreate, ReviewKind, ReviewLibraryCreated,
    ReviewLibraryPatch, ReviewLibraryView, ReviewLog, ReviewQueue, ReviewResult, ReviewStatus, ReviewSummary, Schedule, due_items,
    library_view, parse_ladder, schedule_open, schedule_remember, summarize, take_queue,
};
use crate::error::{AppError, Result};
use crate::js;
use crate::js::to_json;
use serde::Serialize;

const ITEM_COLUMNS: &str = "id, kind, interval_days, due_on, status, source, subject_id, created_on, created_at, trashed_at";
const LOG_COLUMNS: &str = "id, item_id, subject_id, created_at, taipei_on, result, interval_before, interval_after,
  status_before, due_before, due_after, cause_key, session_id";

struct Library {
    ladder: Vec<i64>,
    daily_cap: i64,
}

#[derive(Serialize)]
pub struct Answered {
    item: ReviewItem,
    log: ReviewLog,
}

fn unexpected(what: &'static str) -> AppError {
    AppError::internal(what)
}

fn item_from(row: &Row) -> Result<ReviewItem> {
    let schedule = Schedule { interval_days: row.int("interval_days")?, due_on: row.text_or_null("due_on")? };
    if row.str("status")? != schedule.status().as_str() {
        return Err(unexpected("Review status does not match its due date"));
    }
    Ok(ReviewItem {
        id: row.text("id")?,
        kind: row.parsed("kind", ReviewKind::parse)?,
        source: row.text_or_null("source")?,
        subject_id: row.text_or_null("subject_id")?,
        created_on: row.text("created_on")?,
        created_at: row.int("created_at")?,
        trashed: !row.is_null("trashed_at")?,
        schedule,
    })
}

fn log_from(row: &Row) -> Result<ReviewLog> {
    Ok(ReviewLog {
        id: row.text("id")?,
        item_id: row.text("item_id")?,
        subject_id: row.text_or_null("subject_id")?,
        created_at: row.int("created_at")?,
        taipei_on: row.text("taipei_on")?,
        interval_before: row.int("interval_before")?,
        interval_after: row.int("interval_after")?,
        status_before: row.parsed("status_before", ReviewStatus::parse)?,
        due_before: row.text("due_before")?,
        due_after: row.text_or_null("due_after")?,
        session_id: row.text("session_id")?,
        result: row.parsed("result", ReviewResult::parse)?,
        cause_key: if row.is_null("cause_key")? { None } else { Some(row.parsed("cause_key", CauseKey::parse)?) },
    })
}

fn read_library(user: &User) -> Result<Option<Library>> {
    user.db.first("SELECT ladder_json, daily_cap FROM review_libraries WHERE user_id = ?", binds![user.id], |row| {
        Ok(Library { ladder: parse_ladder(&row.json("ladder_json")?)?, daily_cap: row.int("daily_cap")? })
    })
}

pub fn item(user: &User, id: &str) -> Result<Option<ReviewItem>> {
    user.db.first(&format!("SELECT {ITEM_COLUMNS} FROM review_items WHERE user_id = ? AND id = ?"), binds![user.id, id], item_from)
}

pub fn items(user: &User) -> Result<Vec<ReviewItem>> {
    user.db.all(&format!("SELECT {ITEM_COLUMNS} FROM review_items WHERE user_id = ? ORDER BY id ASC"), binds![user.id], item_from)
}

pub fn uncategorized_items(user: &User) -> Result<Vec<ReviewItem>> {
    user.db.all(
        &format!("SELECT {ITEM_COLUMNS} FROM review_items WHERE user_id = ? AND {UNCATEGORIZED} ORDER BY id ASC"),
        binds![user.id],
        item_from,
    )
}

pub fn logs(user: &User) -> Result<Vec<ReviewLog>> {
    user.db.all(
        &format!("SELECT {LOG_COLUMNS} FROM review_logs WHERE user_id = ? ORDER BY created_at ASC, id ASC"),
        binds![user.id],
        log_from,
    )
}

/// 会话不是当前这一个时拒绝。返回会话里最后一次作答的编号。
fn active_session(user: &User, session_id: &str) -> Result<Option<String>> {
    user.db
        .first("SELECT last_log_id FROM review_sessions WHERE user_id = ? AND id = ?", binds![user.id, session_id], |row| {
            row.text_or_null("last_log_id")
        })?
        .ok_or_else(|| AppError::conflict("Review session is stale"))
}

fn schedule_statement(user: &User, item: &ReviewItem) -> Statement {
    Statement::new(
        "UPDATE review_items SET interval_days = ?, due_on = ?, status = ? WHERE user_id = ? AND id = ?",
        binds![item.schedule.interval_days, item.schedule.due_on, item.schedule.status(), user.id, item.id],
    )
}

fn inactive() -> AppError {
    AppError::conflict("Review item is not active")
}

pub fn ensure_library(user: &User) -> Result<ReviewLibraryCreated> {
    if let Some(view) = library(user)? {
        return Ok(ReviewLibraryCreated { view, created: false });
    }
    user.db.run(
        "INSERT INTO review_libraries (user_id, ladder_json, daily_cap) VALUES (?, ?, ?) ON CONFLICT(user_id) DO NOTHING",
        binds![user.id, to_json(&DEFAULT_LADDER), DEFAULT_DAILY_CAP],
    )?;
    let view = library(user)?.ok_or_else(|| unexpected("Review library did not persist"))?;
    Ok(ReviewLibraryCreated { view, created: true })
}

pub fn library(user: &User) -> Result<Option<ReviewLibraryView>> {
    read_library(user)?.map(|stored| library_view(stored.ladder, stored.daily_cap, user.now)).transpose()
}

pub fn patch_library(user: &User, patch: ReviewLibraryPatch) -> Result<Option<ReviewLibraryView>> {
    let Some(stored) = read_library(user)? else { return Ok(None) };
    let (ladder, daily_cap) = (patch.ladder.unwrap_or(stored.ladder), patch.daily_cap.unwrap_or(stored.daily_cap));
    user.db.run(
        "UPDATE review_libraries SET ladder_json = ?, daily_cap = ? WHERE user_id = ?",
        binds![to_json(&ladder), daily_cap, user.id],
    )?;
    library_view(ladder, daily_cap, user.now).map(Some)
}

pub fn create_item(user: &User, input: ReviewItemCreate) -> Result<Option<ReviewItem>> {
    let Some(library) = read_library(user)? else { return Ok(None) };
    require_owned_subject(user, input.subject_id.as_deref())?;
    let today = today_taipei(user.now)?;
    let schedule = schedule_open(&library.ladder, &today)?;
    let item = ReviewItem {
        id: js::random_uuid(),
        kind: input.kind,
        source: input.source,
        subject_id: input.subject_id,
        created_on: today,
        created_at: user.now,
        trashed: false,
        schedule,
    };
    user.db.run(
        "INSERT INTO review_items (
           user_id, id, kind, interval_days, due_on, status, source, subject_id, created_on, created_at, trashed_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)",
        binds![
            user.id,
            item.id,
            item.kind,
            item.schedule.interval_days,
            item.schedule.due_on,
            item.schedule.status(),
            item.source,
            item.subject_id,
            item.created_on,
            item.created_at
        ],
    )?;
    Ok(Some(item))
}

pub fn patch_subject(user: &User, id: &str, subject_id: Option<String>) -> Result<Option<ReviewItem>> {
    let Some(item) = item(user, id)? else { return Ok(None) };
    require_owned_subject(user, subject_id.as_deref())?;
    user.db.run("UPDATE review_items SET subject_id = ? WHERE user_id = ? AND id = ?", binds![subject_id, user.id, id])?;
    Ok(Some(ReviewItem { subject_id, ..item }))
}

/// 移进回收站，或从回收站取回。
pub fn set_trashed(user: &User, id: &str, trashed: bool) -> Result<Option<ReviewItem>> {
    let Some(item) = item(user, id)? else { return Ok(None) };
    if item.trashed != trashed {
        let at = trashed.then_some(user.now);
        user.db.run("UPDATE review_items SET trashed_at = ? WHERE user_id = ? AND id = ?", binds![at, user.id, id])?;
    }
    Ok(Some(ReviewItem { trashed, ..item }))
}

pub fn purge_item(user: &User, id: &str) -> Result<bool> {
    Ok(user.db.run("DELETE FROM review_items WHERE user_id = ? AND id = ?", binds![user.id, id])? > 0)
}

/// 已掌握的条目重新开始复习。
pub fn rejoin_item(user: &User, id: &str) -> Result<Option<ReviewItem>> {
    let Some(mut item) = item(user, id)? else { return Ok(None) };
    if item.trashed || item.schedule.due_on.is_some() {
        return Err(inactive());
    }
    let Some(library) = read_library(user)? else { return Ok(None) };
    item.schedule = schedule_open(&library.ladder, &today_taipei(user.now)?)?;
    user.db.batch(vec![schedule_statement(user, &item)])?;
    Ok(Some(item))
}

/// 开始新会话，之前的会话随即失效。
pub fn open_session(user: &User) -> Result<String> {
    let id = js::random_uuid();
    user.db.run(
        "INSERT INTO review_sessions (user_id, id, last_log_id) VALUES (?, ?, NULL)
         ON CONFLICT(user_id) DO UPDATE SET id = excluded.id, last_log_id = NULL",
        binds![user.id, id],
    )?;
    Ok(id)
}

pub fn answer(user: &User, id: &str, answer: ReviewAnswer) -> Result<Option<Answered>> {
    active_session(user, &answer.session_id)?;
    let Some(mut item) = item(user, id)? else { return Ok(None) };
    let Some(due_before) = item.schedule.due_on.clone().filter(|_| !item.trashed) else { return Err(inactive()) };
    let Some(library) = read_library(user)? else { return Ok(None) };
    let today = today_taipei(user.now)?;
    let next = match answer.result {
        ReviewResult::Forgot => schedule_open(&library.ladder, &today)?,
        ReviewResult::Remember => schedule_remember(item.schedule.interval_days, &library.ladder, &today)?,
    };
    let log = ReviewLog {
        id: js::random_uuid(),
        item_id: item.id.clone(),
        subject_id: item.subject_id.clone(),
        created_at: user.now,
        taipei_on: today,
        interval_before: item.schedule.interval_days,
        interval_after: next.interval_days,
        status_before: item.schedule.status(),
        due_before,
        due_after: next.due_on.clone(),
        session_id: answer.session_id,
        result: answer.result,
        cause_key: answer.cause_key,
    };
    item.schedule = next;
    user.db.batch(vec![
        Statement::new(
            "INSERT INTO review_logs (
               user_id, id, item_id, subject_id, created_at, taipei_on, result,
               interval_before, interval_after, status_before, due_before, due_after, cause_key, session_id
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
            binds![
                user.id,
                log.id,
                log.item_id,
                log.subject_id,
                log.created_at,
                log.taipei_on,
                log.result,
                log.interval_before,
                log.interval_after,
                log.status_before,
                log.due_before,
                log.due_after,
                log.cause_key,
                log.session_id
            ],
        ),
        schedule_statement(user, &item),
        Statement::new("UPDATE review_sessions SET last_log_id = ? WHERE user_id = ? AND id = ?", binds![log.id, user.id, log.session_id]),
    ])?;
    Ok(Some(Answered { item, log }))
}

/// 只能撤销当前会话的最后一次作答。
pub fn undo(user: &User, session_id: &str, log_id: &str) -> Result<ReviewItem> {
    let not_last = || AppError::conflict("Review undo is not the last answer");
    if active_session(user, session_id)?.as_deref() != Some(log_id) {
        return Err(not_last());
    }
    let log = user
        .db
        .first(&format!("SELECT {LOG_COLUMNS} FROM review_logs WHERE user_id = ? AND id = ?"), binds![user.id, log_id], log_from)?
        .ok_or_else(not_last)?;
    let mut item = item(user, &log.item_id)?.filter(|item| !item.trashed).ok_or_else(inactive)?;
    item.schedule = Schedule { interval_days: log.interval_before, due_on: Some(log.due_before) };
    user.db.batch(vec![
        schedule_statement(user, &item),
        Statement::new("DELETE FROM review_logs WHERE user_id = ? AND id = ?", binds![user.id, log_id]),
        Statement::new("UPDATE review_sessions SET last_log_id = NULL WHERE user_id = ? AND id = ?", binds![user.id, session_id]),
    ])?;
    Ok(item)
}

pub fn summary(user: &User) -> Result<Option<ReviewSummary>> {
    if read_library(user)?.is_none() {
        return Ok(None);
    }
    summarize(items(user)?, &logs(user)?, &today_taipei(user.now)?).map(Some)
}

pub fn queue(user: &User) -> Result<Option<ReviewQueue>> {
    let Some(library) = read_library(user)? else { return Ok(None) };
    let today = today_taipei(user.now)?;
    let answered = user
        .db
        .first("SELECT COUNT(*) AS n FROM review_logs WHERE user_id = ? AND taipei_on = ?", binds![user.id, today], |row| row.int("n"))?
        .and_then(|count| usize::try_from(count).ok())
        .unwrap_or(0);
    take_queue(items(user)?, &today, library.daily_cap, answered).map(Some)
}

pub fn due(user: &User) -> Result<Option<Vec<ReviewItem>>> {
    if read_library(user)?.is_none() {
        return Ok(None);
    }
    due_items(items(user)?, &today_taipei(user.now)?).map(Some)
}
