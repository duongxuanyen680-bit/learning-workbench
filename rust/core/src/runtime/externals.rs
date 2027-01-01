//! 工作区之外的资料登记：网页登记、考研配置，以及恢复后等待确认的原文和恢复报告。

use super::data_files::{
    HTML_REGISTRY_FILE, KAOYAN_CONFIG_FILE, KAOYAN_PENDING_FILE, RESTORE_RECORD_FILE, RESTORE_REPORT_FILE, SETTINGS_FILES,
};
use super::paths::compare_key;
use super::workspace_files::{lstat_if_present, replace_file};
use crate::error::Result;
use crate::js::{self, Value};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs;
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum BackupKind {
    Manual,
    Daily,
    Upgrade,
}

impl BackupKind {
    pub fn name(self) -> &'static str {
        match self {
            Self::Manual => "manual",
            Self::Daily => "daily",
            Self::Upgrade => "upgrade",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum CoverageStatus {
    Included,
    Rebuild,
    Reference,
    Unsupported,
    Failed,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CoverageItem {
    pub status: CoverageStatus,
    pub label: String,
    pub detail: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ProblemReason {
    Missing,
    SizeMismatch,
    Unreadable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct AttachmentProblem {
    pub id: String,
    pub name: String,
    pub reason: ProblemReason,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct KaoyanOriginals {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub config: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub pending: Option<String>,
}

/// 外部登记原文。确认前不写回原配置文件名，恢复后的库因此不会连接原资料。
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct PendingExternals {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub html: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub kaoyan: Option<KaoyanOriginals>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoredFrom {
    pub id: String,
    pub kind: BackupKind,
    pub created_at: String,
    pub app_version: String,
    pub workspace_id: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct TableRows {
    pub name: String,
    pub rows: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AttachmentCheck {
    pub checked: usize,
    pub problems: Vec<AttachmentProblem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RestoreReport {
    pub restored_at: String,
    pub duration_ms: u64,
    pub target_dir: PathBuf,
    pub backup: RestoredFrom,
    pub files: usize,
    pub bytes: u64,
    pub tables: Vec<TableRows>,
    pub foreign_key_issues: usize,
    pub attachments: AttachmentCheck,
    pub coverage: Vec<CoverageItem>,
    /// 恢复后的目录是否已由当前程序实际打开并读取。
    pub opened: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RestoreRecord {
    pub version: u8,
    pub report: RestoreReport,
    pub pending: PendingExternals,
}

/// 文本内容。非法的 UTF-8 换成 U+FFFD，开头的 BOM 保留。
fn text_if_present(path: &Path) -> Result<Option<String>> {
    if lstat_if_present(path)?.is_none() {
        return Ok(None);
    }
    Ok(Some(String::from_utf8_lossy(&fs::read(path)?).into_owned()))
}

/// 读不到或格式不对时为 None。
pub(super) fn json_file(path: &Path) -> Option<Value> {
    js::parse_json(&String::from_utf8_lossy(&fs::read(path).ok()?))
}

/// 小配置文件的内容摘要。它们不经过数据库写入，每日备份需要单独判断是否变化。
pub fn config_fingerprint(data_dir: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    for name in SETTINGS_FILES {
        let text = text_if_present(&data_dir.join(name))?;
        hash.update(js::to_json(&(name, text)));
    }
    Ok(format!("{:x}", hash.finalize()))
}

fn truthy(value: &Value) -> bool {
    match value {
        Value::Null => false,
        Value::Bool(flag) => *flag,
        Value::Number(number) => *number != 0.0,
        Value::String(text) => !text.is_empty(),
        Value::Array(_) | Value::Object(_) => true,
    }
}

/// 版本对得上的恢复记录原样返回。
fn record_value(data_dir: &Path) -> Option<Value> {
    json_file(&data_dir.join(RESTORE_RECORD_FILE)).filter(|record| {
        record.get("version").and_then(Value::as_f64) == Some(1.0)
            && record.get("report").is_some_and(truthy)
            && record.get("pending").is_some_and(truthy)
    })
}

pub fn read_restore_record(data_dir: &Path) -> Option<RestoreRecord> {
    serde_json::from_str(&js::to_json(&record_value(data_dir)?)).ok()
}

pub fn write_restore_record(data_dir: &Path, record: &RestoreRecord) -> Result<()> {
    replace_file(&data_dir.join(RESTORE_RECORD_FILE), format!("{}\n", js::to_json_pretty(record)).as_bytes())?;
    replace_file(&data_dir.join(RESTORE_REPORT_FILE), render_report(&record.report).as_bytes())
}

fn coverage_label(status: CoverageStatus) -> &'static str {
    match status {
        CoverageStatus::Included => "已包含",
        CoverageStatus::Rebuild => "恢复后重建",
        CoverageStatus::Reference => "仅记录路径",
        CoverageStatus::Unsupported => "不支持",
        CoverageStatus::Failed => "失败",
    }
}

/// 表格单元格：连续换行并成一个空格，竖线转义。
fn cell(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut broken = false;
    for c in value.chars() {
        match c {
            '\r' | '\n' => {
                if !broken {
                    out.push(' ');
                }
            }
            '|' => out.push_str("\\|"),
            other => out.push(other),
        }
        broken = matches!(c, '\r' | '\n');
    }
    out
}

/// `(ms / 1000).toFixed(1)`：恰好落在两个值中间时进位。
fn seconds(ms: u64) -> String {
    if ms % 500 == 250 { format!("{}.{}", (ms + 50) / 1000, (ms + 50) / 100 % 10) } else { format!("{:.1}", ms as f64 / 1000.0) }
}

fn render_report(report: &RestoreReport) -> String {
    let mut lines = vec![
        "# 恢复报告".to_owned(),
        String::new(),
        format!("- 备份编号：{}", report.backup.id),
        format!("- 恢复点：{}", report.backup.created_at),
        format!("- 恢复时间：{}", report.restored_at),
        format!("- 用时：{} 秒", seconds(report.duration_ms)),
        format!("- 恢复目录：{}", report.target_dir.display()),
        format!("- 逐个核对文件：{} 个，{} 字节，SHA-256 一致", report.files, report.bytes),
        format!("- 数据库完整性：通过。外键异常 {} 条，与备份时一致", report.foreign_key_issues),
        format!("- 附件：核对 {} 个，备份时已有问题 {} 个", report.attachments.checked, report.attachments.problems.len()),
        format!("- 试打开：{}", if report.opened { "已由当前程序打开并读取" } else { "未完成" }),
        String::new(),
        "## 记录数".to_owned(),
        String::new(),
        "每张表的行数和首尾抽样内容均与备份清单一致。".to_owned(),
        String::new(),
        "| 表 | 行数 |".to_owned(),
        "| --- | ---: |".to_owned(),
    ];
    lines.extend(report.tables.iter().map(|table| format!("| {} | {} |", cell(&table.name), table.rows)));
    lines.extend(["", "## 覆盖范围", "", "| 状态 | 内容 | 说明 | 路径 |", "| --- | --- | --- | --- |"].map(str::to_owned));
    lines.extend(report.coverage.iter().map(|item| {
        let path = cell(item.path.as_deref().unwrap_or_default());
        format!("| {} | {} | {} | {path} |", coverage_label(item.status), cell(&item.label), cell(&item.detail))
    }));
    lines.push(String::new());
    lines.join("\n")
}

/// 非空白的字符串，否则用 `fallback`。
fn text_or<'a>(value: Option<&'a Value>, fallback: &'a str) -> &'a str {
    value.and_then(Value::as_str).filter(|text| !js::trim(text).is_empty()).unwrap_or(fallback)
}

/// 当前登记在前，上次未确认而当前没有的编号和路径补在后面。
fn merge_registries(current: String, unconfirmed: &str) -> String {
    let (Some(Value::Object(mut active)), Some(older)) = (js::parse_json(&current), js::parse_json(unconfirmed)) else {
        return current;
    };
    let (Some(entries), Some(older)) = (active.get("entries").and_then(Value::as_array), older.get("entries").and_then(Value::as_array))
    else {
        return current;
    };
    let key = |entry: &Value| compare_key(Path::new(text_or(entry.get("path"), "")));
    // 对象和数组作编号时彼此永远不同。
    let same_id = |left: &Value, right: &Value| {
        let id = left.get("id");
        !matches!(id, Some(Value::Object(_) | Value::Array(_))) && id == right.get("id")
    };
    let mut merged = entries.to_vec();
    merged.extend(older.iter().filter(|old| !entries.iter().any(|entry| same_id(entry, old) || key(entry) == key(old))).cloned());
    active.set("entries", merged);
    js::to_json(&active)
}

pub(super) struct Externals {
    pub pending: PendingExternals,
    /// 当前已有考研配置，上次恢复留下的未确认配置不再生效。
    superseded: bool,
}

/// 合并当前配置和上次恢复后仍未确认的外部登记，连续备份和恢复不会丢失后者。
pub(super) fn read_externals(data: &Path) -> Result<Externals> {
    let html = text_if_present(&data.join(HTML_REGISTRY_FILE))?;
    let config = text_if_present(&data.join(KAOYAN_CONFIG_FILE))?;
    let pending = text_if_present(&data.join(KAOYAN_PENDING_FILE))?;
    let record = record_value(data);
    let older = record.as_ref().and_then(|record| record.get("pending"));
    let text = |value: Option<&Value>, key| value.and_then(|value| value.get(key)).and_then(Value::as_str).map(str::to_owned);
    let older_kaoyan = older.and_then(|older| older.get("kaoyan"));
    let active = config.is_some() || pending.is_some();
    let html = match (html, text(older, "html")) {
        (Some(html), Some(older)) => Some(merge_registries(html, &older)),
        (html, older) => html.or(older),
    };
    let kaoyan = if active {
        Some(KaoyanOriginals { config, pending })
    } else {
        older_kaoyan.map(|older| KaoyanOriginals { config: text(Some(older), "config"), pending: text(Some(older), "pending") })
    };
    Ok(Externals { pending: PendingExternals { html, kaoyan }, superseded: active && older_kaoyan.is_some() })
}

fn item(status: CoverageStatus, label: impl Into<String>, detail: impl Into<String>) -> CoverageItem {
    CoverageItem { status, label: label.into(), detail: detail.into(), path: None }
}

/// 备份包含什么、不包含什么，逐项列给用户。
pub(super) fn describe_coverage(data: &Path, ready: usize, problems: &[AttachmentProblem]) -> Result<Vec<CoverageItem>> {
    use CoverageStatus::{Failed, Included, Rebuild, Reference, Unsupported};
    let intact = ready.saturating_sub(problems.len());
    let mut items = vec![
        item(Included, "笔记数据库", "页面、表格、视图、公式、关联、模板、历史快照、废纸篓、内置复习记录"),
        item(Included, "原始附件", format!("{intact} 个，逐个核对大小和 SHA-256")),
        item(Rebuild, "Markdown 镜像", "未包含，恢复后可由数据库重新生成"),
    ];
    items.extend(problems.iter().map(|problem| {
        let reason = match problem.reason {
            ProblemReason::Missing => "备份前原文件已缺失",
            ProblemReason::SizeMismatch => "原文件大小与记录不符",
            ProblemReason::Unreadable => "原文件无法读取",
        };
        item(Failed, format!("附件：{}", problem.name), reason)
    }));

    let externals = read_externals(data)?;
    if let Some(html) = &externals.pending.html {
        let registry = js::parse_json(html);
        match registry.as_ref().and_then(|registry| registry.get("entries")).and_then(Value::as_array) {
            None => items.push(item(Failed, "网页登记", "登记文件损坏，仅保留原文件")),
            Some(entries) => {
                items.push(item(Included, "网页登记", format!("{} 条，恢复后须确认才会启用", entries.len())));
                items.extend(entries.iter().map(|entry| {
                    let path = text_or(entry.get("path"), "");
                    let (status, detail) = if !path.is_empty() && fs::symlink_metadata(path).is_ok() {
                        (Reference, "只记录路径，网页和资源文件需另行备份")
                    } else {
                        (Failed, "备份时原路径不可用")
                    };
                    let label = format!("网页：{}", text_or(entry.get("title"), "未命名"));
                    CoverageItem { path: (!path.is_empty()).then(|| path.to_owned()), ..item(status, label, detail) }
                }));
            }
        }
    }
    items.push(item(Unsupported, "网页保存的状态", "网页自身的进度和输入保存在本机浏览器存储中，不随备份恢复"));

    let kaoyan = externals.pending.kaoyan.unwrap_or_default();
    if let Some(config) = &kaoyan.config {
        match js::parse_json(config).filter(|config| !config.is_null()) {
            None => items.push(item(Failed, "考研配置", "配置文件损坏，仅保留原文件")),
            Some(config) => {
                let path = text_or(config.get("profilePath"), "");
                let detail = "只记录路径，题库由外部脚本写入，无法保证一致，需另行备份。恢复后须确认才会重新连接";
                items.push(CoverageItem { path: (!path.is_empty()).then(|| path.to_owned()), ..item(Reference, "考研题库", detail) });
            }
        }
    }
    if kaoyan.pending.is_some() {
        items.push(item(Included, "待核对的考研写回", "随考研配置一起确认后启用"));
    }
    if externals.superseded {
        items.push(item(Unsupported, "上次恢复后未确认的考研配置", "当前已有考研配置，恢复时以当前配置为准"));
    }
    items.push(item(Unsupported, "本机设置", "数据目录位置、备份位置和窗口大小不随备份恢复"));
    Ok(items)
}
