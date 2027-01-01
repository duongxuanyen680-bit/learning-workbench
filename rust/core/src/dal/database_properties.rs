//! 表格的列：加列、改列和删列。

use super::User;
use crate::domain::properties::{DatabaseProperty, PropertyCreate, PropertyPatch};
use crate::error::{AppError, Result};

pub fn create_property(_user: &User, _database_id: &str, _input: &PropertyCreate) -> Result<Option<DatabaseProperty>> {
    Err(AppError::internal("not ported"))
}

pub fn update_property(_user: &User, _database_id: &str, _property_id: &str, _patch: &PropertyPatch) -> Result<Option<DatabaseProperty>> {
    Err(AppError::internal("not ported"))
}

pub fn delete_property(_user: &User, _database_id: &str, _property_id: &str) -> Result<bool> {
    Err(AppError::internal("not ported"))
}
