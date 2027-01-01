use super::User;
use super::db::{Row, Statement};
use crate::error::{AppError, Result};

/// 库里的一个内容块，内容是未解析的 JSON 文字。
#[derive(Debug, Clone, PartialEq)]
pub struct StoredBlock {
    pub id: String,
    pub parent_block_id: Option<String>,
    pub sort_key: String,
    pub kind: String,
    pub content_json: String,
}

pub fn stored_block(row: &Row) -> Result<StoredBlock> {
    Ok(StoredBlock {
        id: row.text("id")?,
        parent_block_id: row.text_or_null("parent_block_id")?,
        sort_key: row.text("sort_key")?,
        kind: row.text("type")?,
        content_json: row.text("content_json")?,
    })
}

pub fn live_blocks(_user: &User, _page_id: &str) -> Result<Vec<StoredBlock>> {
    Err(AppError::internal("not ported"))
}

/// databaseBlock 指向的表格编号，其他块为 None。
pub fn linked_database_id(_kind: &str, _content_json: &str) -> Option<String> {
    None
}

pub fn replace_block_link_statements(_user: &User, _page_id: &str, _block_id: &str, _content_json: &str) -> Vec<Statement> {
    vec![]
}

pub fn copied_block_statements(_user: &User, _page_id: &str, _blocks: &[StoredBlock], _timestamp: i64) -> Vec<Statement> {
    vec![]
}

pub fn block_plain_text(_content_json: &str) -> String {
    String::new()
}

/// 与页面写入放在同一事务中，页面和搜索索引一起成功或一起回滚。页面没有写入时不留索引。
pub fn index_written_page(_user: &User, _page_id: &str, _title: Option<&str>, _blocks: &[StoredBlock]) -> Vec<Statement> {
    vec![]
}

pub fn restore_row_statements(_user: &User, _block_id: &str, _timestamp: i64) -> Result<Vec<Statement>> {
    Err(AppError::internal("not ported"))
}
