/**
 * 数据目录里的文件和文件夹，名字只写在这里。
 * 新增一种设置文件时加进 `SETTINGS_FILES`，备份和搬移数据目录就会带上它。
 * 恢复时每种文件要不要生效各有规矩，还要在 `restoreBackup` 里写明怎么处理。
 */
export const DATABASE_FILE = "workbench.sqlite";
export const ATTACHMENTS_DIR = "blobs";
/** 镜像目录可以改名，实际名字记在工作区信息里。 */
export const DEFAULT_MIRROR_DIR = "mirror";

export const WORKSPACE_META_FILE = "workbench-workspace.json";
export const HTML_REGISTRY_FILE = "html-registry.json";
export const KAOYAN_CONFIG_FILE = "kaoyan-config.json";
/** 发出后结果不明的台账写回。丢了它就可能重复写入。 */
export const KAOYAN_PENDING_FILE = "kaoyan-pending.json";
export const RESTORE_RECORD_FILE = "workbench-restore.json";
/** 恢复记录的可读版本，由恢复记录生成。 */
export const RESTORE_REPORT_FILE = "restore-report.md";

/** 数据库和附件之外、属于这个工作区的设置文件。 */
export const SETTINGS_FILES = [
  WORKSPACE_META_FILE, HTML_REGISTRY_FILE, KAOYAN_CONFIG_FILE, KAOYAN_PENDING_FILE, RESTORE_RECORD_FILE,
] as const;
