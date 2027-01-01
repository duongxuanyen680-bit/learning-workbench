//! 数据库结构升级。迁移文件按名字排序，各在一个事务里执行一次。

use crate::dal::db::Db;
use crate::error::Result;
use std::collections::HashSet;
use std::path::Path;

pub fn list_migration_files(dir: &Path) -> Result<Vec<String>> {
    let mut names = Vec::new();
    for entry in std::fs::read_dir(dir)? {
        let name = entry?.file_name().to_string_lossy().into_owned();
        if name.ends_with(".sql") {
            names.push(name);
        }
    }
    names.sort();
    Ok(names)
}

/// 返回本次执行的迁移。
pub fn apply_migrations(db: &Db, dir: &Path) -> Result<Vec<String>> {
    db.with(|conn| Ok(conn.execute_batch("CREATE TABLE IF NOT EXISTS schema_migrations (name TEXT PRIMARY KEY)")?))?;
    let applied: HashSet<String> = db.all("SELECT name FROM schema_migrations", vec![], |row| row.text("name"))?.into_iter().collect();
    let mut done = Vec::new();
    for name in list_migration_files(dir)?.into_iter().filter(|name| !applied.contains(name)) {
        let sql = std::fs::read_to_string(dir.join(&name))?;
        db.transaction(|conn| {
            conn.execute_batch(&sql)?;
            conn.execute("INSERT INTO schema_migrations (name) VALUES (?)", [&name])?;
            Ok(())
        })?;
        done.push(name);
    }
    Ok(done)
}
