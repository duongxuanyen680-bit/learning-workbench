/** 考研台账的连接配置和写回动作。台账模型本身由 kaoyan-skills 决定，页面读取时逐字段校验。 */
export interface KaoyanConfig {
  profilePath: string;
  skillsRoot: string;
  pythonPath?: string;
}

/** 读盘结果：文件不存在是 unconfigured，文件损坏或路径失效是 invalid。 */
export type KaoyanConfigLoad =
  | { kind: "unconfigured" }
  | { kind: "invalid"; message: string }
  | { kind: "configured"; config: KaoyanConfig };

export type KaoyanConfigPreview = { paths: Record<string, string> } | { message: string };

export type SaveKaoyanConfigResult =
  | { status: "saved"; config: KaoyanConfig }
  | { status: "rejected"; message: string };

export interface KaoyanInspect {
  workspace: string;
  as_of: string;
  enabled_subjects: string[];
  subject_status: Record<string, string>;
  counts: Record<string, number>;
  weekly_sheets: number;
  quality_warnings: string[];
  input_hash: string;
}

/** POST /api/kaoyan/actions/<id> */
export type KaoyanActionId =
  | "vocab-grade"
  | "vocab-upsert"
  | "major-feedback"
  | "reading-redo"
  | "politics-upsert"
  | "math-manifest"
  | "weekly-build";

/** 一次最多录入的词条数。 */
export const VOCAB_ENTRY_LIMIT = 500;

/** 阅读重做的登记状态，按页面上按钮的顺序排列。 */
export const READING_STATUSES: readonly string[] = ["重做已对", "重做仍错", "未重做"];
