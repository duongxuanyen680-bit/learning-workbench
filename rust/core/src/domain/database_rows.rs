//! 表格查询：筛选、排序，以及把一行换成接口里的形状。

use crate::domain::cells::RowCells;

/// 数据层读出的一行。
#[derive(Debug, Clone)]
pub struct LoadedRow {
    pub id: String,
    pub title: String,
    pub sort_key: String,
    pub created_at: String,
    pub updated_at: String,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub cells: RowCells,
}
