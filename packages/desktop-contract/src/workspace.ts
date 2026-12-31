/** 数据目录、启动状态和笔记镜像。 */
export interface DataDirState {
  dataDir: string;
  configured: boolean;
}

export type RecoveryReason =
  | "missing-offline"
  | "permission-denied"
  | "locked"
  | "corrupt-db"
  | "version-too-new"
  | "corrupt-settings"
  | "open-failed";

export type StartupState =
  | { mode: "ready"; dataDir: string; configured: boolean; workspaceId: string; directoryOwnership: string }
  | {
      mode: "recovery";
      reason: RecoveryReason;
      title: string;
      message: string;
      configuredPath: string | null;
      pointerPreserved: boolean;
      lockHolder?: { pid: number; hostname: string; startedAt: string; userDataDir?: string } | null;
      unknownMigrations?: string[];
      foundVersion?: number;
      logPath: string;
      recentLogLines: string[];
    };

export type RecoveryState = Extract<StartupState, { mode: "recovery" }>;

export type PickDataDirResult =
  | { status: "switched"; dataDir: string }
  | { status: "cancelled" }
  | { status: "rejected"; message: string };

export interface MirrorConflict {
  relativePath: string;
  reason: "unmanaged-existing" | "externally-modified" | "path-type-conflict";
  action: "preserved";
  detail: string;
}

export interface MirrorLegacyPreviewItem {
  relativePath: string;
  status: "same" | "different" | "extra";
}

export interface MirrorStatus {
  mirrorDirName: string;
  rootPath: string;
  lastSyncedAt: string | null;
  lastError: string | null;
  errorCode: string | null;
  bodyPending: boolean;
  conflicts: MirrorConflict[];
  legacyDetected: boolean;
  legacyPreview: MirrorLegacyPreviewItem[];
  writtenCount: number;
  skippedCount: number;
  removedCount: number;
}

/** GET /api/desktop/workspace/status */
export interface WorkspaceStatus extends DataDirState {
  workspaceId: string;
  directoryOwnership: string;
  mirror: MirrorStatus | null;
}
