/// 导出里说明哪些列是算出来的。
pub const CSV_EXPORT_NOTE: &str =
    "关联、汇总、公式、创建时间、编辑时间和文件列是计算结果。导入不写回这些列，列名保持不变，导回后由源列重算。";
pub const MAX_IMPORT_TEXT_BYTES: usize = 1_000_000;
