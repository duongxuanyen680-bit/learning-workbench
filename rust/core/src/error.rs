//! 全部层共用的错误。接口层按种类换成状态码。

use std::borrow::Cow;

pub type Result<T> = std::result::Result<T, AppError>;

#[derive(Debug)]
pub enum AppError {
    /// 403 MODULE_DISABLED
    ModuleDisabled,
    /// 400
    Validation {
        code: &'static str,
        message: Cow<'static, str>,
    },
    /// 409 CONFLICT
    Conflict(Cow<'static, str>),
    Db(rusqlite::Error),
    Io(std::io::Error),
    /// 500。文字只进日志，不返回给页面。
    Internal(Cow<'static, str>),
}

impl AppError {
    pub fn validation(message: impl Into<Cow<'static, str>>) -> Self {
        Self::Validation { code: "VALIDATION_ERROR", message: message.into() }
    }

    pub fn conflict(message: impl Into<Cow<'static, str>>) -> Self {
        Self::Conflict(message.into())
    }

    pub fn internal(message: impl Into<Cow<'static, str>>) -> Self {
        Self::Internal(message.into())
    }

    /// SQLite 约束不满足。保存时的版本检查靠它触发回滚。
    pub fn is_constraint(&self) -> bool {
        matches!(self, Self::Db(rusqlite::Error::SqliteFailure(e, _)) if e.code == rusqlite::ErrorCode::ConstraintViolation)
    }

    /// 创建键的唯一约束冲突：同一个键已经建过。
    pub fn is_create_key_conflict(&self) -> bool {
        let text = self.to_string().to_ascii_lowercase();
        text.contains("create_key")
    }
}

/// 以 400 拒绝。`invalid("...")?` 或 `return invalid("...")`。
pub fn invalid<T>(message: impl Into<Cow<'static, str>>) -> Result<T> {
    Err(AppError::validation(message))
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ModuleDisabled => f.write_str("Module is disabled"),
            Self::Validation { message, .. } | Self::Conflict(message) | Self::Internal(message) => f.write_str(message),
            Self::Db(error) => write!(f, "{error}"),
            Self::Io(error) => write!(f, "{error}"),
        }
    }
}

impl std::error::Error for AppError {
    fn source(&self) -> Option<&(dyn std::error::Error + 'static)> {
        match self {
            Self::Db(error) => Some(error),
            Self::Io(error) => Some(error),
            _ => None,
        }
    }
}

impl From<rusqlite::Error> for AppError {
    fn from(error: rusqlite::Error) -> Self {
        Self::Db(error)
    }
}

impl From<std::io::Error> for AppError {
    fn from(error: std::io::Error) -> Self {
        Self::Io(error)
    }
}

/// 页面要按原因换成中文说明的拒绝。这些文字是对外契约。
pub mod refusals {
    pub const BLOCK_TOO_LARGE: &str = "Block is larger than 32KB";
    pub const BLOCK_DIFF_TOO_LARGE: &str = "Block diff is too large";
    pub const COLUMN_LAYOUT: &str = "Column layout is not allowed";
    pub const PAGE_NOT_EMPTY: &str = "Page is not empty";
    pub const FORMULA_CYCLE: &str = "Cycle";
    pub const FORMULA_SYNTAX: &str = "Invalid formula";
    pub const PROPERTY: &str = "Invalid property";
    pub const EXPORT_TOO_LARGE: &str = "Export is too large";
    pub const STORAGE_QUOTA: &str = "Storage quota exceeded";
    pub const FILE_TOO_LARGE: &str = "File is larger than 100MB";
    pub const FILE_TYPE: &str = "File type is not allowed";
    pub const FILE_CONTENTS: &str = "File contents do not match its type";
    pub const FILE_SIZE: &str = "byteCount must be an integer from 1 to 100MB";
}
