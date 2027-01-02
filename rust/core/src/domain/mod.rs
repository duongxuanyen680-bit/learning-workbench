//! 业务规则。只做计算，不碰数据库、文件和网络。

pub mod block_tree;
pub mod blocks;
pub mod cells;
pub mod computed_cells;
pub mod csv;
pub mod database_rows;
pub mod databases;
pub mod dates;
pub mod files;
pub mod formula;
pub mod formula_functions;
pub mod formula_syntax;
pub mod formula_values;
pub mod ids;
pub mod markdown;
pub mod pages;
pub mod properties;
pub mod review;
pub mod sort_key;
pub mod subjects;
pub mod values;
pub mod views;
pub mod zip;

#[cfg(test)]
mod table_cases;
