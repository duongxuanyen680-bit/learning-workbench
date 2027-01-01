use super::User;
use super::db::Db;
use crate::error::{AppError, Result};
use crate::runtime::object_store::ObjectStore;

/// 把页面和它的子页面移进回收站。页面不存在时为 false。
pub fn move_page_to_trash(_user: &User, _id: &str) -> Result<bool> {
    Err(AppError::internal("not ported"))
}

/// 清掉所有用户在回收站里放满期限的页面。
pub fn purge_expired_pages(_db: &Db, _objects: &ObjectStore, _now: i64) -> Result<()> {
    Err(AppError::internal("not ported"))
}
