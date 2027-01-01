//! 数据库结构升级、打开前检查和备份快照的核对。迁移文件按名字排序，各在一个事务里执行一次。

use crate::dal::db::Db;
use crate::error::{AppError, Fault, Result};
use crate::js::{self, Value};
use indexmap::IndexMap;
use rusqlite::types::ValueRef;
use rusqlite::{Connection, ErrorCode, OpenFlags};
use sha2::{Digest, Sha256};
use std::collections::HashSet;
use std::fs;
use std::path::Path;

const SAMPLE_ROWS: u32 = 20;

pub fn list_migration_files(dir: &Path) -> Result<Vec<String>> {
    let mut names = Vec::new();
    for entry in fs::read_dir(dir)? {
        let name = entry?.file_name().to_string_lossy().into_owned();
        if name.ends_with(".sql") {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

/// 损坏类的 SQLite 错误换成给用户看的拒绝，其余原样返回。
fn database_error(error: AppError) -> AppError {
    if matches!(error, AppError::Workspace(..)) {
        return error;
    }
    let code = matches!(&error, AppError::Db(rusqlite::Error::SqliteFailure(failure, _))
        if matches!(failure.code, ErrorCode::NotADatabase | ErrorCode::DatabaseCorrupt));
    let text = error.to_string().to_ascii_lowercase();
    let worded = ["sqlite_notadb", "sqlite_corrupt", "file is not a database", "malformed"].iter().any(|part| text.contains(part));
    if code || worded { AppError::workspace(Fault::CorruptDatabase, "数据库文件损坏或格式无效") } else { error }
}

fn too_new(message: &'static str, unknown_migrations: Vec<String>, user_version: Option<i64>) -> AppError {
    AppError::workspace(Fault::SchemaTooNew { unknown_migrations, user_version }, message)
}

fn texts(conn: &Connection, sql: &str) -> Result<Vec<String>> {
    let mut statement = conn.prepare(sql)?;
    let rows = statement.query_map([], |row| Ok(js_string(row.get_ref(0)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

fn number(conn: &Connection, sql: &str) -> Result<i64> {
    Ok(conn.query_row(sql, [], |row| row.get(0))?)
}

fn has_row(conn: &Connection, sql: &str) -> Result<bool> {
    Ok(conn.prepare(sql)?.exists([])?)
}

const HAS_MIGRATION_TABLE: &str = "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'";

/// 返回已执行的和目录里的迁移。库里有目录里没有的记录时拒绝。
fn check_migrations(conn: &Connection, dir: &Path) -> Result<(HashSet<String>, Vec<String>)> {
    let applied: HashSet<String> = texts(conn, "SELECT name FROM schema_migrations")?.into_iter().collect();
    let files = list_migration_files(dir)?;
    let mut unknown: Vec<String> = applied.iter().filter(|name| !files.contains(name)).cloned().collect();
    if !unknown.is_empty() {
        unknown.sort_by(|left, right| js::compare(left, right));
        return Err(too_new("数据库包含当前程序不识别的新迁移记录", unknown, None));
    }
    Ok((applied, files))
}

/// 返回本次执行的迁移。
pub fn apply_migrations(db: &Db, dir: &Path) -> Result<Vec<String>> {
    migrate(db, dir).map_err(database_error)
}

fn migrate(db: &Db, dir: &Path) -> Result<Vec<String>> {
    let (applied, files) = db.with(|conn| {
        conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)")?;
        check_migrations(conn, dir)
    })?;
    let mut done = Vec::new();
    for name in files.into_iter().filter(|name| !applied.contains(name)) {
        let sql = fs::read_to_string(dir.join(&name))?;
        db.transaction(|conn| {
            conn.execute_batch(&sql)?;
            conn.execute("INSERT INTO schema_migrations (name) VALUES (?)", [&name])?;
            Ok(())
        })?;
        done.push(name);
    }
    Ok(done)
}

/// 已有内容的数据库还需执行多少迁移。新建的空库返回 0，不需要升级前备份。
pub fn pending_upgrade_count(db: &Db, dir: &Path) -> Result<usize> {
    db.with(|conn| {
        let tables = texts(conn, "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'")?;
        if tables.is_empty() {
            return Ok(0);
        }
        if !tables.iter().any(|name| name == "schema_migrations") {
            return Ok(list_migration_files(dir)?.len());
        }
        let (applied, files) = check_migrations(conn, dir)?;
        Ok(files.iter().filter(|name| !applied.contains(*name)).count())
    })
}

/// 本次连接累计改动的行数，包含请求、定时清理等所有写入。
pub fn database_changes(db: &Db) -> Result<i64> {
    db.with(|conn| number(conn, "SELECT total_changes()"))
}

fn open_read_only(path: impl AsRef<Path>) -> Result<Connection> {
    let flags = OpenFlags::SQLITE_OPEN_READ_ONLY | OpenFlags::SQLITE_OPEN_URI;
    Ok(Connection::open_with_flags(path, flags)?)
}

/// 不生成 WAL 和共享内存文件的只读连接。不会读取未合并的 WAL。
fn open_immutable(path: &Path) -> Result<Connection> {
    let url = url::Url::from_file_path(std::path::absolute(path)?).map_err(|()| AppError::internal("数据库路径无效"))?;
    open_read_only(format!("{url}?immutable=1"))
}

fn check_ok(conn: &Connection, pragma: &str, message: &'static str) -> Result<()> {
    let result: String = conn.query_row(pragma, [], |row| row.get(0))?;
    if result != "ok" {
        return Err(AppError::workspace(Fault::CorruptDatabase, message));
    }
    Ok(())
}

fn inspect_connection(conn: &Connection, dir: &Path) -> Result<()> {
    check_ok(conn, "PRAGMA quick_check(1)", "数据库文件损坏，未通过完整性检查")?;
    let user_version = number(conn, "PRAGMA user_version")?;
    if user_version > 0 {
        return Err(too_new("数据库格式版本高于当前程序支持的版本", Vec::new(), Some(user_version)));
    }
    if has_row(conn, HAS_MIGRATION_TABLE)? {
        check_migrations(conn, dir)?;
    }
    Ok(())
}

/// 打开数据库之前只读检查，原文件和目录不发生任何变化。
pub fn inspect_sqlite_before_open(path: &Path, migrations: &Path) -> Result<()> {
    if !path.exists() {
        return Ok(());
    }
    inspect_file(path, migrations).map_err(database_error)
}

fn inspect_file(path: &Path, migrations: &Path) -> Result<()> {
    let mut wal = path.as_os_str().to_owned();
    wal.push("-wal");
    let wal = Path::new(&wal);
    if !wal.exists() || fs::metadata(wal)?.len() == 0 {
        return inspect_connection(&open_immutable(path)?, migrations);
    }
    // 只读打开仍可能生成 -wal 和 -shm，有日志时在私有副本上检查，让 SQLite 在副本旁重建共享内存。
    let dir = std::env::temp_dir().join(format!("workbench-check-{}", js::random_uuid()));
    let builder = fs::DirBuilder::new();
    // 副本里是用户数据，只留给本人读写。
    #[cfg(unix)]
    let builder = {
        let mut private = builder;
        std::os::unix::fs::DirBuilderExt::mode(&mut private, 0o700);
        private
    };
    builder.create(&dir)?;
    let checked = (|| {
        let copy = dir.join("main.sqlite");
        fs::copy(path, &copy)?;
        fs::copy(wal, dir.join("main.sqlite-wal"))?;
        inspect_connection(&open_read_only(&copy)?, migrations)
    })();
    fs::remove_dir_all(&dir)?;
    checked
}

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct DatabaseFacts {
    pub migrations: Vec<String>,
    pub foreign_key_issues: usize,
    pub counts: IndexMap<String, i64>,
    pub samples: IndexMap<String, String>,
}

#[derive(Debug, Clone)]
pub struct AttachmentRow {
    pub id: String,
    pub name: String,
    pub key: String,
    pub size: f64,
}

/// 文本读到第一个空字符为止，非法的 UTF-8 换成 U+FFFD。
fn text_of(bytes: &[u8]) -> String {
    let end = bytes.split(|byte| *byte == 0).next().unwrap_or_default();
    String::from_utf8_lossy(end).into_owned()
}

/// `String(value)`
fn js_string(value: ValueRef<'_>) -> String {
    match value {
        ValueRef::Null => "null".into(),
        ValueRef::Integer(number) => number.to_string(),
        ValueRef::Real(number) => js::number_to_string(number),
        ValueRef::Text(bytes) | ValueRef::Blob(bytes) => text_of(bytes),
    }
}

/// 抽样摘要里一个值的写法。超出双精度整数范围的整数无法写进清单，直接拒绝。
fn sample_value(value: ValueRef<'_>) -> Result<Value> {
    Ok(match value {
        ValueRef::Null => Value::Null,
        ValueRef::Integer(number) if number.unsigned_abs() > js::MAX_SAFE_INTEGER as u64 => {
            let message = format!("Value is too large to be represented as a JavaScript number: {number}");
            return Err(AppError::refused("ERR_OUT_OF_RANGE", message));
        }
        ValueRef::Integer(number) => Value::Number(number as f64),
        ValueRef::Real(number) => Value::Number(number),
        ValueRef::Text(bytes) => Value::String(text_of(bytes)),
        ValueRef::Blob(bytes) => js::Object::from_iter([("sha256", format!("{:x}", Sha256::digest(bytes)))]).into(),
    })
}

fn hash_rows(conn: &Connection, sql: &str, hash: &mut Sha256) -> Result<()> {
    let mut statement = conn.prepare(sql)?;
    let columns = statement.column_count();
    let mut rows = statement.query([])?;
    while let Some(row) = rows.next()? {
        let values = (0..columns).map(|at| sample_value(row.get_ref(at)?)).collect::<Result<Vec<_>>>()?;
        hash.update(js::to_json(&values));
        hash.update("\n");
    }
    Ok(())
}

/// 只读检查快照：各表行数、首尾抽样摘要和应有的附件。
pub fn inspect_snapshot(path: &Path) -> Result<(DatabaseFacts, Vec<AttachmentRow>)> {
    let conn = open_immutable(path)?;
    check_ok(&conn, "PRAGMA integrity_check(1)", "数据库未通过完整性检查")?;
    let mut counts = IndexMap::new();
    let mut samples = IndexMap::new();
    let tables = conn
        .prepare(
            "SELECT name, wr FROM pragma_table_list WHERE schema = 'main' AND type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name",
        )?
        .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, bool>(1)?)))?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    for (name, without_rowid) in tables {
        let quoted = format!("\"{}\"", name.replace('"', "\"\""));
        let orders: &[&str] = if without_rowid { &[""] } else { &[" ORDER BY rowid", " ORDER BY rowid DESC"] };
        let mut hash = Sha256::new();
        for order in orders {
            hash_rows(&conn, &format!("SELECT * FROM {quoted}{order} LIMIT {SAMPLE_ROWS}"), &mut hash)?;
        }
        counts.insert(name.clone(), number(&conn, &format!("SELECT COUNT(*) FROM {quoted}"))?);
        samples.insert(name, format!("{:x}", hash.finalize()));
    }
    let attachments = if counts.contains_key("files") {
        // 升级前的旧库可能还没有附件名列，已有的列也允许为空。
        let named = has_row(&conn, "SELECT 1 FROM pragma_table_info('files') WHERE name = 'name'")?;
        let name = if named { "COALESCE(name, id)" } else { "id" };
        conn.prepare(&format!("SELECT id, {name}, r2_key, byte_count FROM files WHERE status = 'ready' ORDER BY id"))?
            .query_map([], |row| {
                Ok(AttachmentRow {
                    id: js_string(row.get_ref(0)?),
                    name: js_string(row.get_ref(1)?),
                    key: js_string(row.get_ref(2)?),
                    size: row.get::<_, Option<f64>>(3)?.unwrap_or(0.0),
                })
            })?
            .collect::<rusqlite::Result<_>>()?
    } else {
        Vec::new()
    };
    let migrations = if counts.contains_key("schema_migrations") {
        texts(&conn, "SELECT name FROM schema_migrations ORDER BY name")?
    } else {
        Vec::new()
    };
    let foreign_key_issues = conn.prepare("PRAGMA foreign_key_check")?.query_map([], |_| Ok(()))?.count();
    Ok((DatabaseFacts { migrations, foreign_key_issues, counts, samples }, attachments))
}

/// 备份前估算所需空间：数据库字节数和附件字节数。
pub fn measure_workspace(conn: &Connection) -> Result<(u64, u64)> {
    let database = number(conn, "SELECT page_count * page_size FROM pragma_page_count, pragma_page_size")?;
    let attachments: f64 = if has_row(conn, "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'files'")? {
        conn.query_row("SELECT COALESCE(SUM(byte_count), 0) FROM files WHERE status = 'ready'", [], |row| row.get(0))?
    } else {
        0.0
    };
    Ok((database.max(0) as u64, attachments as u64))
}
