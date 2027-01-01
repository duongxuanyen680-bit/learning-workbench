//! 数据访问。SQL 只写在这一层。

pub mod backlinks;
pub mod blocks;
pub mod changes;
pub mod database_csv;
pub mod database_properties;
pub mod database_rows;
pub mod database_table;
pub mod databases;
pub mod db;
pub mod export;
pub mod file_references;
pub mod files;
pub mod markdown;
pub mod modules;
pub mod page_copy;
pub mod pages;
pub mod paging;
pub mod preferences;
pub mod reviews;
pub mod search;
pub mod snapshots;
pub mod subjects;
pub mod templates;
pub mod trash;

use crate::error::{AppError, Result};
use crate::js;
use crate::runtime::object_store::ObjectStore;
use db::Db;

/// 一次请求的身份、时钟和数据来源。各功能的读写都是 `fn(&User, ...)`。
#[derive(Clone, Copy)]
pub struct User<'a> {
    pub db: &'a Db,
    pub objects: &'a ObjectStore,
    pub id: &'a str,
    /// 毫秒时间戳，一次请求内不变。
    pub now: i64,
}

/// 同一个创建键只建一次：建过就返回那时建好的。两次同时进来时后一次返回先写进去的那个。
/// `existing` 按键找已经建好的，没带键时传 None。
pub fn insert_once<T>(existing: Option<&dyn Fn() -> Result<Option<T>>>, create: impl FnOnce() -> Result<Option<T>>) -> Result<Option<T>> {
    let Some(existing) = existing else { return create() };
    if let Some(before) = existing()? {
        return Ok(Some(before));
    }
    match create() {
        Err(error) if error.is_create_key_conflict() => {
            existing()?.map(Some).ok_or_else(|| AppError::conflict("Create key is in progress"))
        }
        result => result,
    }
}

/// 一条语句最多绑定多少个编号，更多时分几次查。
pub const BIND_CHUNK: usize = 80;

/// 存成 JSON 数组的编号。不是数组时当作空的，不是文字的项跳过。
pub fn parse_id_list(json: &str) -> Vec<String> {
    let parsed = js::parse_json(json);
    let items = parsed.as_ref().and_then(js::Value::as_array).unwrap_or_default();
    items.iter().filter_map(js::Value::as_str).map(str::to_owned).collect()
}

pub fn sha256_hex(text: &str) -> String {
    use sha2::Digest;
    sha2::Sha256::digest(text).iter().map(|byte| format!("{byte:02x}")).collect()
}

/// 上一条语句没有改动任何行时违反约束，让整批回滚。
pub const ROLLBACK_IF_UNCHANGED: &str = "INSERT INTO databases (user_id, id) SELECT NULL, NULL WHERE changes() = 0";
