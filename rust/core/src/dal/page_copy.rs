use super::blocks::StoredBlock;
use crate::error::{AppError, Result};

pub const MAX_COPIED_BLOCKS: usize = 500;

pub fn assert_copy_limit(_blocks: &[StoredBlock]) -> Result<()> {
    Err(AppError::internal("not ported"))
}

/// 复制出的块换上新编号，指向模板页自己的提及改成指向新页。
pub fn copy_blocks(_blocks: &[StoredBlock], _template_page_id: &str, _page_id: &str) -> Result<Vec<StoredBlock>> {
    Err(AppError::internal("not ported"))
}
