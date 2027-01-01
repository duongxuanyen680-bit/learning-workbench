//! 测试用处理：按请求头切换用户和时钟，并提供查看原始行的接口。

use workbench_core::dal::db::{Db, Row, Statement};
use workbench_core::dal::{User, trash};
use workbench_core::domain::ids::DEFAULT_USER_ID;
use workbench_core::http::{Request, Response};
use workbench_core::js::{self, Object, Value};
use workbench_core::runtime::{assets::Assets, object_store::ObjectStore};
use workbench_core::{AppError, Result, api, binds};

const REVIEW_SEED: &str = include_str!("review-seed.json");

fn identity(request: &Request) -> &'static str {
    match request.header("x-workbench-test-user") {
        Some("usr_test_a") => "usr_test_a",
        Some("usr_test_b") => "usr_test_b",
        _ => DEFAULT_USER_ID,
    }
}

fn clock(request: &Request) -> Result<i64> {
    let raw = request.header("x-workbench-test-now").unwrap_or_default();
    if raw.is_empty() {
        return Ok(js::now_ms());
    }
    let digits = raw.bytes().all(|byte| byte.is_ascii_digit());
    let number = digits.then(|| raw.parse().ok()).flatten().and_then(js::safe_integer);
    number.ok_or_else(|| AppError::validation("Invalid test clock"))
}

pub fn handle(request: &mut Request, db: &Db, objects: &ObjectStore, assets: &Assets) -> Result<Response> {
    let now = clock(request)?;
    let path = request.path().to_owned();
    if path == "/__scheduled" {
        trash::purge_expired_pages(db, objects, now)?;
        return Ok(Response::new(200, "text/plain;charset=UTF-8", "Ran scheduled event"));
    }
    let user = User { db, objects, id: identity(request), now };
    db.run("INSERT OR IGNORE INTO users (id, created_at) VALUES (?, 0)", binds![user.id])?;
    match (request.method.as_str(), path.strip_prefix("/api/x-workbench-test-")) {
        ("GET", Some("review-seed")) => Ok(Response::new(200, "application/json", REVIEW_SEED)),
        ("POST", Some("review-reset")) => reset_review(&user),
        ("POST", Some("review-dangle")) => dangle_subject(&user, &request.json()?),
        (_, Some("workspace")) => Ok(Response::json(&raw_workspace(&user)?)),
        _ => Ok(api::handle(request, &user, assets)),
    }
}

fn object<const N: usize>(fields: [(&str, Value); N]) -> Value {
    let mut out = Object::new();
    for (key, value) in fields {
        out.set(key, value);
    }
    out.into()
}

fn reset_review(user: &User) -> Result<Response> {
    let mut batch: Vec<Statement> = ["review_logs", "review_items", "review_sessions", "review_libraries", "review_subjects"]
        .iter()
        .map(|table| Statement::new(format!("DELETE FROM {table} WHERE user_id = ?"), binds![user.id]))
        .collect();
    batch.push(Statement::new(
        "UPDATE users SET goal_name = NULL, goal_on = NULL, next_subject_color_seq = 0 WHERE id = ?",
        binds![user.id],
    ));
    user.db.batch(batch)?;
    Ok(Response::json(&object([("reset", true.into())])))
}

fn dangle_subject(user: &User, body: &Value) -> Result<Response> {
    let field = |key| body.get(key).and_then(Value::as_str).filter(|text| !text.is_empty());
    let (Some(item), Some(subject)) = (field("itemId"), field("subjectId")) else {
        return Ok(Response::error(400, "VALIDATION_ERROR", "Invalid dangle"));
    };
    let changed = user.db.run("UPDATE review_items SET subject_id = ? WHERE user_id = ? AND id = ?", binds![subject, user.id, item])?;
    Ok(if changed > 0 { Response::json(&object([("dangled", true.into())])) } else { Response::not_found() })
}

/// 直接读表，供测试核对一个用户名下实际存了什么。
fn raw_workspace(user: &User) -> Result<Value> {
    fn text(row: &Row, column: &str) -> Result<Value> {
        Ok(row.text_or_null(column)?.map_or(Value::Null, Value::from))
    }
    fn number(row: &Row, column: &str) -> Result<Value> {
        Ok(Value::from(row.int(column)? as f64))
    }
    let pages = user.db.all(
        "SELECT id, parent_id, position FROM pages WHERE user_id = ? AND deleted_at IS NULL ORDER BY position, id",
        binds![user.id],
        |row| Ok(object([("id", text(row, "id")?), ("parentId", text(row, "parent_id")?), ("position", number(row, "position")?)])),
    )?;
    let blocks = user.db.all(
        "SELECT blocks.id, blocks.page_id, blocks.position, blocks.type, blocks.content_json
         FROM blocks JOIN pages ON pages.user_id = blocks.user_id AND pages.id = blocks.page_id AND pages.deleted_at IS NULL
         WHERE blocks.user_id = ? AND blocks.deleted_at IS NULL
         ORDER BY blocks.page_id, blocks.position, blocks.id",
        binds![user.id],
        |row| {
            Ok(object([
                ("id", text(row, "id")?),
                ("pageId", text(row, "page_id")?),
                ("position", number(row, "position")?),
                ("type", text(row, "type")?),
                ("content", row.json("content_json")?),
            ]))
        },
    )?;
    let databases = user
        .db
        .all("SELECT id FROM databases WHERE user_id = ? ORDER BY id", binds![user.id], |row| Ok(object([("id", text(row, "id")?)])))?;
    let views = user.db.all(
        "SELECT id, database_id, type, config_json FROM database_views WHERE user_id = ? ORDER BY database_id, id",
        binds![user.id],
        |row| {
            Ok(object([
                ("id", text(row, "id")?),
                ("databaseId", text(row, "database_id")?),
                ("type", text(row, "type")?),
                ("config", row.json("config_json")?),
            ]))
        },
    )?;
    let files = user.db.all("SELECT id, byte_count, status, r2_key FROM files WHERE user_id = ? ORDER BY id", binds![user.id], |row| {
        Ok(object([
            ("id", text(row, "id")?),
            ("byteCount", number(row, "byte_count")?),
            ("status", text(row, "status")?),
            ("objectPresent", user.objects.open(row.str("r2_key")?)?.is_some().into()),
        ]))
    })?;
    Ok(object([
        ("pages", object([("items", pages.into())])),
        ("blocks", blocks.into()),
        ("databases", object([("items", databases.into())])),
        ("views", views.into()),
        ("files", files.into()),
    ]))
}
