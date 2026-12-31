/** 备份与恢复。数据由 local-runtime 产生，经桌面主进程交给页面显示。 */
export type BackupKind = "manual" | "daily" | "upgrade";

export type CoverageStatus = "included" | "rebuild" | "reference" | "unsupported" | "failed";

export interface CoverageItem {
  status: CoverageStatus;
  label: string;
  detail: string;
  path?: string;
}

export interface AttachmentProblem {
  id: string;
  name: string;
  reason: "missing" | "size-mismatch" | "unreadable";
}

export interface BackupSummary {
  id: string;
  path: string;
  state: "ok" | "damaged";
  kind?: BackupKind;
  createdAt?: string;
  workspaceId?: string;
  bytes?: number;
  attachments?: number;
  problems?: number;
  coverage?: CoverageItem[];
}

export interface BackupProgress {
  done: number;
  total: number;
}

export interface RestoreReport {
  restoredAt: string;
  durationMs: number;
  targetDir: string;
  backup: { id: string; kind: BackupKind; createdAt: string; appVersion: string; workspaceId: string };
  files: number;
  bytes: number;
  tables: { name: string; rows: number }[];
  foreignKeyIssues: number;
  attachments: { checked: number; problems: AttachmentProblem[] };
  coverage: CoverageItem[];
  /** 恢复后的目录是否已由当前程序实际打开并读取。 */
  opened: boolean;
}

/** 恢复后需要逐项确认才启用的外部资料。 */
export type ExternalKind = "html" | "kaoyan";

export interface LastRestore {
  at: string;
  backupId: string;
  targetDir: string;
}

export interface BackupStatus {
  root: string;
  isDefault: boolean;
  location: "same" | "other" | "unknown";
  workspaceId: string | null;
  backups: BackupSummary[];
  listFailed: boolean;
  lastRestore: LastRestore | null;
  lastError: string | null;
  job: (BackupProgress & { kind: "backup" | "restore" }) | null;
  restored: { report: RestoreReport; pending: ExternalKind[] } | null;
}

export type BackupActionResult =
  | { status: "created" | "unchanged"; backup: BackupSummary }
  | { status: "restored"; report: RestoreReport }
  | { status: "done" }
  | { status: "cancelled" }
  | { status: "rejected"; message: string };
