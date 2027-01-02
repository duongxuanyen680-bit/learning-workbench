//! 数据目录里的文件和文件夹，名字只写在这里。

pub const DATABASE_FILE: &str = "workbench.sqlite";
pub const ATTACHMENTS_DIR: &str = "blobs";
/// 镜像目录可以改名，实际名字记在工作区信息里。
pub const DEFAULT_MIRROR_DIR: &str = "mirror";

pub const WORKSPACE_META_FILE: &str = "workbench-workspace.json";
pub const HTML_REGISTRY_FILE: &str = "html-registry.json";
pub const KAOYAN_CONFIG_FILE: &str = "kaoyan-config.json";
/// 发出后结果不明的台账写回。丢了它就可能重复写入。
pub const KAOYAN_PENDING_FILE: &str = "kaoyan-pending.json";
pub const RESTORE_RECORD_FILE: &str = "workbench-restore.json";
/// 恢复记录的可读版本，由恢复记录生成。
pub const RESTORE_REPORT_FILE: &str = "restore-report.md";

/// 数据库和附件之外、属于这个工作区的设置文件。备份和搬移数据目录时都带上。
pub const SETTINGS_FILES: [&str; 5] =
    [WORKSPACE_META_FILE, HTML_REGISTRY_FILE, KAOYAN_CONFIG_FILE, KAOYAN_PENDING_FILE, RESTORE_RECORD_FILE];
