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
    /// 打开、备份和恢复工作区时的拒绝。文字给用户看。
    Workspace(Fault, Cow<'static, str>),
}

/// 工作区拒绝的原因。桌面端按它决定标题和下一步。
#[derive(Debug)]
pub enum Fault {
    CorruptDatabase,
    SchemaTooNew {
        unknown_migrations: Vec<String>,
        user_version: Option<i64>,
    },
    WorkspaceTooNew {
        found: f64,
    },
    BackupDamaged,
    UpgradeBackup(Box<AppError>),
    /// 直接用错误码区分：INVALID_TARGET、LOCKED、CANCELLED、ENOSPC 等。
    Code(&'static str),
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

    pub fn workspace(fault: Fault, message: impl Into<Cow<'static, str>>) -> Self {
        Self::Workspace(fault, message.into())
    }

    /// 只靠错误码区分的工作区拒绝。
    pub fn refused(code: &'static str, message: impl Into<Cow<'static, str>>) -> Self {
        Self::Workspace(Fault::Code(code), message.into())
    }

    /// 给日志和恢复界面用的错误码。
    pub fn code(&self) -> Option<&'static str> {
        match self {
            Self::Workspace(fault, _) => Some(match fault {
                Fault::CorruptDatabase => "CORRUPT_DB",
                Fault::SchemaTooNew { .. } | Fault::WorkspaceTooNew { .. } => "VERSION_TOO_NEW",
                Fault::BackupDamaged => "BACKUP_DAMAGED",
                Fault::UpgradeBackup(cause) => cause.code().unwrap_or("WRITE_FAILED"),
                Fault::Code(code) => code,
            }),
            Self::Io(error) => io_code(error),
            _ => None,
        }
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

/// 系统错误对应的 errno 名字，同一种故障在各平台给同一个名字。
pub fn io_code(error: &std::io::Error) -> Option<&'static str> {
    use std::io::ErrorKind as Kind;
    let platform = match (cfg!(windows), error.raw_os_error()) {
        (true, Some(32 | 33)) => Some("EBUSY"),
        (true, Some(5)) | (false, Some(1)) => Some("EPERM"),
        (true, Some(19)) => Some("EROFS"),
        (true, Some(23 | 1117)) | (false, Some(5)) => Some("EIO"),
        (true, Some(39 | 112)) => Some("ENOSPC"),
        (false, Some(19)) => Some("ENODEV"),
        _ => None,
    };
    platform.or(match error.kind() {
        Kind::NotFound => Some("ENOENT"),
        Kind::AlreadyExists => Some("EEXIST"),
        Kind::PermissionDenied => Some("EACCES"),
        Kind::NotADirectory => Some("ENOTDIR"),
        Kind::DirectoryNotEmpty => Some("ENOTEMPTY"),
        Kind::StorageFull => Some("ENOSPC"),
        Kind::QuotaExceeded => Some("EDQUOT"),
        Kind::ReadOnlyFilesystem => Some("EROFS"),
        Kind::ResourceBusy => Some("EBUSY"),
        _ => None,
    })
}

/// 以 400 拒绝。`invalid("...")?` 或 `return invalid("...")`。
pub fn invalid<T>(message: impl Into<Cow<'static, str>>) -> Result<T> {
    Err(AppError::validation(message))
}

impl std::fmt::Display for AppError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            Self::ModuleDisabled => f.write_str("Module is disabled"),
            Self::Validation { message, .. } | Self::Conflict(message) | Self::Internal(message) | Self::Workspace(_, message) => {
                f.write_str(message)
            }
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
