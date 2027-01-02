//! SQLite 连接。语句编译一次后重复使用。

use super::database_table::TableCache;
use crate::error::{AppError, Result};
use crate::js::{self, Value as Json};
use parking_lot::ReentrantMutex;
use rusqlite::types::{Value, ValueRef};
use rusqlite::{CachedStatement, Connection, params_from_iter};
use std::borrow::Cow;
use std::path::Path;

/// 能绑定到 SQL 参数的值。
pub trait Bind {
    fn bind(&self) -> Value;
}

impl Bind for str {
    fn bind(&self) -> Value {
        Value::Text(self.to_owned())
    }
}

impl Bind for String {
    fn bind(&self) -> Value {
        Value::Text(self.clone())
    }
}

impl Bind for Cow<'_, str> {
    fn bind(&self) -> Value {
        Value::Text(self.to_string())
    }
}

impl Bind for i64 {
    fn bind(&self) -> Value {
        Value::Integer(*self)
    }
}

impl Bind for i32 {
    fn bind(&self) -> Value {
        Value::Integer(i64::from(*self))
    }
}

impl Bind for u32 {
    fn bind(&self) -> Value {
        Value::Integer(i64::from(*self))
    }
}

impl Bind for usize {
    fn bind(&self) -> Value {
        Value::Integer(i64::try_from(*self).unwrap_or(i64::MAX))
    }
}

impl Bind for f64 {
    fn bind(&self) -> Value {
        Value::Real(*self)
    }
}

impl Bind for bool {
    fn bind(&self) -> Value {
        Value::Integer(i64::from(*self))
    }
}

impl<T: Bind> Bind for Option<T> {
    fn bind(&self) -> Value {
        self.as_ref().map_or(Value::Null, Bind::bind)
    }
}

impl<T: Bind + ?Sized> Bind for &T {
    fn bind(&self) -> Value {
        (**self).bind()
    }
}

/// 参数列表：`binds![user.id, page_id, now]`。长度不定时用 `binds.extend(ids.iter().map(Bind::bind))`。
#[macro_export]
macro_rules! binds {
    ($($value:expr),* $(,)?) => {
        ::std::vec![$($crate::dal::db::Bind::bind(&$value)),*]
    };
}

/// 绑好参数、等着放进一批里执行的语句。
#[derive(Debug, Clone)]
pub struct Statement {
    sql: Cow<'static, str>,
    params: Vec<Value>,
}

impl Statement {
    pub fn new(sql: impl Into<Cow<'static, str>>, params: Vec<Value>) -> Self {
        Self { sql: sql.into(), params }
    }
}

/// `?, ?, ?`
pub fn marks(count: usize) -> String {
    let mut marks = "?, ".repeat(count);
    marks.truncate(marks.len().saturating_sub(2));
    marks
}

/// 查询结果的一行，按列名读取。类型不符说明库里的数据坏了，按 500 处理。
pub struct Row<'a>(&'a rusqlite::Row<'a>);

impl Row<'_> {
    pub fn text(&self, column: &str) -> Result<String> {
        Ok(self.0.get(column)?)
    }

    pub fn text_or_null(&self, column: &str) -> Result<Option<String>> {
        Ok(self.0.get(column)?)
    }

    pub fn int(&self, column: &str) -> Result<i64> {
        self.int_or_null(column)?.ok_or_else(|| AppError::internal("Unexpected integer column"))
    }

    pub fn int_or_null(&self, column: &str) -> Result<Option<i64>> {
        match self.0.get_ref(column)? {
            ValueRef::Null => Ok(None),
            ValueRef::Integer(number) => Ok(Some(number)),
            ValueRef::Real(number) => js::safe_integer(number).map(Some).ok_or_else(|| AppError::internal("Unexpected integer column")),
            _ => Err(AppError::internal("Unexpected integer column")),
        }
    }

    pub fn is_null(&self, column: &str) -> Result<bool> {
        Ok(matches!(self.0.get_ref(column)?, ValueRef::Null))
    }

    /// 毫秒列写成 ISO 时间。
    pub fn iso(&self, column: &str) -> Result<String> {
        Ok(js::iso_time(self.int(column)?))
    }

    /// JSON 文本列。
    pub fn json(&self, column: &str) -> Result<Json> {
        js::parse_json(self.str(column)?).ok_or_else(|| AppError::internal("Unexpected JSON column"))
    }

    /// 借用文本列，不复制。
    pub fn str(&self, column: &str) -> Result<&str> {
        self.0.get_ref(column)?.as_str().map_err(|_| AppError::internal("Unexpected text column"))
    }

    /// 取值固定的文字列，认不出时报错：`row.parsed("status", Status::parse)`。
    pub fn parsed<T>(&self, column: &str, parse: impl FnOnce(&str) -> Option<T>) -> Result<T> {
        parse(self.str(column)?).ok_or_else(|| AppError::internal(format!("Unexpected {column}")))
    }

    pub fn raw(&self) -> &rusqlite::Row<'_> {
        self.0
    }
}

pub struct Db {
    /// 每条语句各自取锁，两条语句之间别的请求可以插入。要一起生效的写入放进同一批。
    conn: ReentrantMutex<Connection>,
    pub(super) tables: TableCache,
}

impl Db {
    pub fn open(path: &Path) -> Result<Self> {
        let conn = Connection::open(path)?;
        conn.execute_batch("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;")?;
        conn.set_prepared_statement_cache_capacity(64);
        Ok(Self { conn: ReentrantMutex::new(conn), tables: TableCache::default() })
    }

    /// 直接使用连接，供迁移、备份这类整库操作。
    pub fn with<T>(&self, task: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        task(&self.conn.lock())
    }

    pub fn all<T>(&self, sql: &str, params: Vec<Value>, mut read: impl FnMut(&Row) -> Result<T>) -> Result<Vec<T>> {
        let conn = self.conn.lock();
        let mut statement = conn.prepare_cached(sql)?;
        let mut rows = statement.query(params_from_iter(params))?;
        let mut items = Vec::new();
        while let Some(row) = rows.next()? {
            items.push(read(&Row(row))?);
        }
        Ok(items)
    }

    pub fn first<T>(&self, sql: &str, params: Vec<Value>, read: impl FnOnce(&Row) -> Result<T>) -> Result<Option<T>> {
        let conn = self.conn.lock();
        let mut statement = conn.prepare_cached(sql)?;
        let writes = !statement.readonly();
        let mut rows = statement.query(params_from_iter(params))?;
        let found = rows.next()?.map(|row| read(&Row(row))).transpose();
        // 带 RETURNING 的写入走到最后一步才提交，提前停下会漏掉提交失败。
        while writes && rows.next()?.is_some() {}
        found
    }

    pub fn exists(&self, sql: &str, params: Vec<Value>) -> Result<bool> {
        Ok(self.first(sql, params, |_| Ok(()))?.is_some())
    }

    /// 执行一条语句，返回改动的行数。
    pub fn run(&self, sql: &str, params: Vec<Value>) -> Result<u64> {
        let conn = self.conn.lock();
        execute(&conn, conn.prepare_cached(sql)?, params)
    }

    /// 在一个事务里执行，任何一条失败就全部回滚。返回每条语句改动的行数。
    pub fn batch(&self, statements: Vec<Statement>) -> Result<Vec<u64>> {
        self.transaction(|conn| {
            statements.into_iter().map(|statement| execute(conn, conn.prepare_cached(&statement.sql)?, statement.params)).collect()
        })
    }

    /// 同 `batch`，第一条是带 RETURNING 的写入，返回它的第一行。
    pub fn batch_returning<T>(&self, statements: Vec<Statement>, read: impl FnOnce(&Row) -> Result<T>) -> Result<Option<T>> {
        self.transaction(|conn| {
            let mut statements = statements.into_iter();
            let Some(first) = statements.next() else { return Ok(None) };
            let written = {
                let mut statement = conn.prepare_cached(&first.sql)?;
                let mut rows = statement.query(params_from_iter(first.params))?;
                let written = rows.next()?.map(|row| read(&Row(row))).transpose()?;
                while rows.next()?.is_some() {}
                written
            };
            for statement in statements {
                execute(conn, conn.prepare_cached(&statement.sql)?, statement.params)?;
            }
            Ok(written)
        })
    }

    pub fn transaction<T>(&self, task: impl FnOnce(&Connection) -> Result<T>) -> Result<T> {
        let conn = self.conn.lock();
        conn.execute_batch("BEGIN IMMEDIATE")?;
        let result = task(&conn).and_then(|value| Ok(conn.execute_batch("COMMIT").map(|()| value)?));
        if result.is_err() && !conn.is_autocommit() {
            conn.execute_batch("ROLLBACK")?;
        }
        result
    }

    /// 数据变化时必定改变的编号：本连接累计改动的行数，加上别的连接提交的次数。
    pub fn revision(&self) -> Result<(u64, i64)> {
        let conn = self.conn.lock();
        let external = conn.prepare_cached("PRAGMA data_version")?.query_row([], |row| row.get(0))?;
        Ok((conn.total_changes(), external))
    }
}

fn execute(conn: &Connection, mut statement: CachedStatement<'_>, params: Vec<Value>) -> Result<u64> {
    let before = conn.total_changes();
    let returns_rows = statement.column_count() > 0;
    let mut rows = statement.query(params_from_iter(params))?;
    while rows.next()?.is_some() {}
    // 只读语句不改动累计值，此时 changes() 仍是上一条语句的值。
    Ok(if returns_rows && conn.total_changes() == before { 0 } else { conn.changes() })
}
