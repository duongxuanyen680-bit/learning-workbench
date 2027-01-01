use super::User;
use crate::error::{AppError, Result};

pub struct DatabaseCsv {
    pub csv: String,
    pub note: String,
}

pub fn database_csv(_user: &User, _database_id: &str) -> Result<Option<DatabaseCsv>> {
    Err(AppError::internal("not ported"))
}
