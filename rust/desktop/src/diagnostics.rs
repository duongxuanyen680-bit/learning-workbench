//! 本地诊断记录。只写固定字段，不写路径和异常原文。

use std::fs::File;
use std::io::{self, ErrorKind, Read, Seek, SeekFrom};
use std::path::{Path, PathBuf};

use parking_lot::Mutex;
use serde::Serialize;
use workbench_core::AppError;
use workbench_core::js::{self, Value};
use workbench_core::runtime::workspace_files::replace_file;

const RECOVERY_LOG_FILE: &str = "workbench-recovery.log";
const MAX_BYTES: u64 = 64 * 1024;

const CODES: [&str; 33] = [
    "ENOENT",
    "ENOTDIR",
    "EISDIR",
    "EEXIST",
    "ENODEV",
    "ENOSPC",
    "EIO",
    "EDQUOT",
    "EROFS",
    "EBUSY",
    "EACCES",
    "EPERM",
    "EMFILE",
    "ENFILE",
    "SQLITE_FULL",
    "SQLITE_BUSY",
    "SQLITE_IOERR",
    "MISSING_OFFLINE",
    "PERMISSION_DENIED",
    "LOCKED",
    "CORRUPT_DB",
    "VERSION_TOO_NEW",
    "CORRUPT_SETTINGS",
    "OPEN_FAILED",
    "CRASH",
    "UNRESPONSIVE",
    "LOAD_FAILED",
    "MIRROR_CONFLICT",
    "MIRROR_FAILED",
    "WRITE_FAILED",
    "BACKUP_DAMAGED",
    "INVALID_TARGET",
    "UNKNOWN",
];

macro_rules! words {
    ($name:ident { $($variant:ident = $text:literal),+ $(,)? }) => {
        #[derive(Debug, Clone, Copy, PartialEq, Eq)]
        pub enum $name { $($variant),+ }

        impl $name {
            fn as_str(self) -> &'static str {
                match self { $(Self::$variant => $text),+ }
            }

            fn parse(text: &str) -> Option<Self> {
                match text { $($text => Some(Self::$variant),)+ _ => None }
            }
        }
    };
}

words!(Phase {
    Inspect = "inspect", Lock = "lock", Open = "open", WriteSettings = "write-settings", Rollback = "rollback",
    Startup = "startup", WindowState = "window-state", KaoyanConfig = "kaoyan-config", HtmlRegistry = "html-registry",
    Mirror = "mirror", Database = "database", Renderer = "renderer", Restart = "restart", Close = "close", Purge = "purge",
    Backup = "backup", Restore = "restore",
});

words!(Status {
    Failed = "failed", Pending = "pending", Waiting = "waiting", Reloading = "reloading", Recovered = "recovered",
    Closing = "closing", Scheduled = "scheduled",
});

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Line<'a> {
    at: &'a str,
    version: &'a str,
    operation_id: &'a str,
    phase: &'static str,
    status: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    code: Option<&'a str>,
}

fn digits(text: &str) -> bool {
    !text.is_empty() && text.bytes().all(|b| b.is_ascii_digit())
}

/// `1.2.3` 形式的版本号。
fn is_version(text: &str) -> bool {
    text.split('.').count() == 3 && text.split('.').all(digits)
}

/// `YYYY-MM-DDTHH:MM:SS.mmmZ`
fn is_timestamp(text: &str) -> bool {
    const SHAPE: &[u8] = b"0000-00-00T00:00:00.000Z";
    text.len() == SHAPE.len() && text.bytes().zip(SHAPE).all(|(b, &want)| if want == b'0' { b.is_ascii_digit() } else { b == want })
}

fn is_uuid(text: &str) -> bool {
    text.len() == 36
        && text.bytes().enumerate().all(|(at, b)| if matches!(at, 8 | 13 | 18 | 23) { b == b'-' } else { b.is_ascii_hexdigit() })
}

/// 写成一行。版本、编号和错误码不认识时换成占位值。
fn encode(at: &str, version: &str, operation_id: Option<&str>, phase: Phase, status: Status, code: Option<&str>) -> String {
    let fresh;
    let operation_id = match operation_id.filter(|id| is_uuid(id)) {
        Some(id) => id,
        None => {
            fresh = js::random_uuid();
            &fresh
        }
    };
    js::to_json(&Line {
        at,
        version: if is_version(version) { version } else { "unknown" },
        operation_id,
        phase: phase.as_str(),
        status: status.as_str(),
        code: code.map(|code| if CODES.contains(&code) { code } else { "UNKNOWN" }),
    })
}

/// 磁盘上的一行只留下认识的字段。阶段、状态或时间不对的整行丢掉。
fn clean(line: &str) -> Option<String> {
    let entry = js::parse_json(line)?;
    let text = |key| entry.get(key).and_then(Value::as_str);
    let at = text("at").filter(|at| is_timestamp(at))?;
    let code = match entry.get("code") {
        None | Some(Value::Null | Value::Bool(false)) => None,
        Some(Value::Number(n)) if *n == 0.0 => None,
        Some(Value::String(code)) => (!code.is_empty()).then_some(code.as_str()),
        Some(_) => Some("UNKNOWN"),
    };
    let phase = Phase::parse(text("phase")?)?;
    let status = Status::parse(text("status")?)?;
    Some(encode(at, text("version").unwrap_or_default(), text("operationId"), phase, status, code))
}

/// 文件末尾 64KB 里认得出的行。
fn read_lines(path: &Path) -> io::Result<Vec<String>> {
    let mut file = File::open(path)?;
    let size = file.metadata()?.len();
    file.seek(SeekFrom::Start(size.saturating_sub(MAX_BYTES)))?;
    let mut bytes = Vec::new();
    file.take(MAX_BYTES).read_to_end(&mut bytes)?;
    let text = String::from_utf8_lossy(&bytes);
    // 从中间读起时第一行多半不完整。
    Ok(text.split('\n').skip(usize::from(size > MAX_BYTES)).filter_map(|line| clean(line.strip_suffix('\r').unwrap_or(line))).collect())
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RecentLog {
    pub log_path: PathBuf,
    pub lines: Vec<String>,
}

/// 读改写要排队，同一进程里只有一个记录文件。
static WRITING: Mutex<()> = Mutex::new(());

pub struct Diagnostics {
    user_data_dir: PathBuf,
    version: String,
}

impl Diagnostics {
    pub fn new(user_data_dir: impl Into<PathBuf>, version: impl Into<String>) -> Self {
        Self { user_data_dir: user_data_dir.into(), version: version.into() }
    }

    pub fn log_path(&self) -> PathBuf {
        self.user_data_dir.join(RECOVERY_LOG_FILE)
    }

    /// 记不下来时什么也不做：日志不可写不能阻止恢复或释放主库锁。
    pub fn record(&self, phase: Phase, status: Status, code: Option<&str>, operation_id: Option<&str>) {
        let line = encode(&js::iso_time(js::now_ms()), &self.version, operation_id, phase, status, code.filter(|c| !c.is_empty()));
        let _turn = WRITING.lock();
        let _ = self.append(line);
    }

    fn append(&self, line: String) -> workbench_core::Result<()> {
        std::fs::create_dir_all(&self.user_data_dir)?;
        let path = self.log_path();
        let mut lines = match read_lines(&path) {
            Err(error) if error.kind() == ErrorKind::NotFound => Vec::new(),
            lines => lines?,
        };
        lines.push(line);
        // 从最新的往回数，超过上限的旧行丢掉。
        let mut total = 0;
        let kept = lines.iter().rev().take_while(|line| {
            total += line.len() as u64 + 1;
            total <= MAX_BYTES
        });
        let skip = lines.len() - kept.count();
        let mut text = lines.split_off(skip).join("\n");
        text.push('\n');
        replace_file(&path, text.as_bytes())
    }

    /// 记下一次失败，返回可以显示给用户的处理办法。
    pub fn failure(&self, phase: Phase, error: &AppError) -> &'static str {
        let code = match error {
            AppError::Db(_) => "UNKNOWN",
            other => other.code().unwrap_or("WRITE_FAILED"),
        };
        self.record(phase, Status::Failed, Some(code), None);
        match code {
            "ENOSPC" | "EDQUOT" => "磁盘空间不足，请释放空间后重试。",
            "ENOENT" | "ENODEV" | "EIO" => "请检查磁盘连接和目录是否可用。",
            "EBUSY" => "文件持续被占用，请关闭使用它的程序后重试。",
            "EPERM" | "EACCES" | "EROFS" => "请检查写入权限、只读属性或文件占用。",
            _ => "请检查磁盘和目录后重试。",
        }
    }

    /// 最近的几行，给恢复界面和外部助手看。
    pub fn recent(&self, max_lines: usize) -> RecentLog {
        let _turn = WRITING.lock();
        let log_path = self.log_path();
        let mut lines = read_lines(&log_path).unwrap_or_default();
        lines.drain(..lines.len().saturating_sub(max_lines));
        RecentLog { log_path, lines }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const ID: &str = "01234567-89ab-CDEF-0123-456789abcdef";

    #[test]
    fn keeps_known_fields_and_bounds_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let secret = "user@example.com/试卷/我的作答";
        std::fs::write(dir.path().join(RECOVERY_LOG_FILE), format!("{secret}\n").repeat(4000)).unwrap();
        let log = Diagnostics::new(dir.path(), "0.1.0");
        log.record(Phase::Open, Status::Failed, Some("ENOSPC"), None);
        let recent = log.recent(40);
        let text = std::fs::read_to_string(&recent.log_path).unwrap();
        assert!(text.len() <= MAX_BYTES as usize && !text.contains(secret));
        let row = js::parse_json(recent.lines.last().unwrap()).unwrap();
        assert!(is_uuid(row.get("operationId").and_then(Value::as_str).unwrap()));
        assert_eq!(row.get("version").and_then(Value::as_str), Some("0.1.0"));
        assert_eq!(row.get("code").and_then(Value::as_str), Some("ENOSPC"));

        for _ in 0..600 {
            log.record(Phase::Backup, Status::Scheduled, None, Some(ID));
        }
        assert!(std::fs::metadata(&recent.log_path).unwrap().len() <= MAX_BYTES);
        assert_eq!(log.recent(3).lines.len(), 3);
        assert_eq!(log.recent(0).lines.len(), 0);
    }

    #[test]
    fn failure_gives_advice_and_records_the_code() {
        let dir = tempfile::tempdir().unwrap();
        let log = Diagnostics::new(dir.path(), "dev");
        let full = AppError::refused("ENOSPC", "private path");
        assert_eq!(log.failure(Phase::Backup, &full), "磁盘空间不足，请释放空间后重试。");
        let other = AppError::internal("private path and answer");
        assert_eq!(log.failure(Phase::Restore, &other), "请检查磁盘和目录后重试。");
        let lines = log.recent(40).lines.join("\n");
        assert!(lines.contains("\"version\":\"unknown\"") && lines.contains("\"code\":\"WRITE_FAILED\""));
        assert!(!lines.contains("private"));
    }

    /// 和生成脚本一样：随机补的编号换成占位词。
    fn mask(line: &str, input: &str) -> String {
        let id = js::parse_json(line).and_then(|row| row.get("operationId").and_then(Value::as_str).map(str::to_owned)).unwrap();
        if input.contains(&id) { line.to_owned() } else { line.replace(&id, "<new>") }
    }

    #[test]
    fn reads_the_same_lines_as_recorded() {
        let cases = js::parse_json(include_str!("diagnostics_cases.json")).unwrap();
        for case in cases.as_array().unwrap() {
            let input = case.get("log").and_then(Value::as_str).unwrap();
            let dir = tempfile::tempdir().unwrap();
            std::fs::write(dir.path().join(RECOVERY_LOG_FILE), input).unwrap();
            let lines: Vec<String> = Diagnostics::new(dir.path(), "1.0.0").recent(1000).lines.iter().map(|l| mask(l, input)).collect();
            let want: Vec<&str> = case.get("lines").and_then(Value::as_array).unwrap().iter().filter_map(Value::as_str).collect();
            assert_eq!(lines, want, "{input}");
        }
    }
}
