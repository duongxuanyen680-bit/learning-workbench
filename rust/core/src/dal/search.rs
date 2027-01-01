use super::User;
use super::db::Statement;
use crate::error::Result;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SearchKind {
    Page,
    Block,
    File,
}

/// 写入一条索引。文字为空时删除这条索引。
pub fn search_upsert(_user: &User, _kind: SearchKind, _doc_id: &str, _page_id: Option<&str>, _text: &str) -> Statement {
    Statement::new("SELECT 'not ported'", vec![])
}

/// 删除这些页面的页面和块索引，附件的保留。没有页面时为 None。
pub fn delete_search_for_pages(_user: &User, _page_ids: &[String]) -> Option<Statement> {
    None
}

pub fn rebuild_search(_user: &User, _page_ids: &[String]) -> Result<()> {
    Err(crate::AppError::internal("not ported"))
}
