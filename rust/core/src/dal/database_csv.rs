use super::User;
use crate::error::{AppError, Result};

pub struct DatabaseCsv {
    pub csv: String,
    pub note: String,
}

pub fn database_csv(_user: &User, _database_id: &str) -> Result<Option<DatabaseCsv>> {
    Err(AppError::internal("not ported"))
}

/// 返回按 CSV 次序排列的行编号。
pub fn import_csv(_user: &User, _database_id: &str, _csv: &str, _create_key: &str) -> Result<Option<Vec<String>>> {
    Err(AppError::internal("not ported"))
}
