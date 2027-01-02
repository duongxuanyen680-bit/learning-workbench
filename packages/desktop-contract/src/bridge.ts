import type { BackupActionResult, BackupStatus, ExternalKind } from "./backup";
import type { KaoyanConfig, KaoyanConfigLoad, KaoyanConfigPreview, SaveKaoyanConfigResult } from "./kaoyan";
import type { DataDirState, PickDataDirResult, StartupState } from "./workspace";

export type PickPathResult = { status: "picked"; path: string } | { status: "cancelled" };
type PickPathsResult = { status: "picked"; paths: string[] } | { status: "cancelled" };
type RevealHtmlResult = { status: "revealed"; path: string } | { status: "not-found" };

export type KaoyanConnection =
  | "connected"
  | "existing"
  | "missing-profile"
  | "missing-skills"
  | "ambiguous"
  | "invalid"
  | "python-missing"
  | "cancelled"
  | "pending"
  | "failed";

export interface SetupReport {
  backup: "ready" | "busy" | "attention" | "none";
  mirror: "ready" | "pending" | "attention";
  kaoyan: KaoyanConnection;
  sameVolume: boolean;
}

export type AgentAction = "status" | "copy" | "codex" | "prompt" | "disable";
export interface AgentState {
  enabled: boolean;
  message?: string;
  error?: string;
}

/**
 * 页面可以向桌面主进程发起的调用，也是两边唯一的约定。
 * 新增一项时在这里写签名并登记到 CALLS；主进程缺少实现会编译失败，预加载脚本自动转发。
 */
export interface DesktopCalls {
  quickSetup(): Promise<SetupReport | { error: string }>;
  agentAccess(action: AgentAction): Promise<AgentState>;
  readDiagnostics(): Promise<string[]>;

  getStartupState(): Promise<StartupState | null>;
  recoveryRetry(): Promise<{ status: StartupState["mode"]; state: StartupState }>;
  recoveryRelocate(): Promise<PickDataDirResult>;
  recoveryCreateNew(options: { confirmed: boolean }): Promise<PickDataDirResult>;
  recoveryOpenLogDir(): Promise<{ ok: boolean; logPath: string }>;

  getBackupStatus(): Promise<BackupStatus>;
  createBackup(): Promise<BackupActionResult>;
  pickBackupDir(): Promise<BackupActionResult>;
  openBackupDir(): Promise<BackupActionResult>;
  /** id 为 null 时由用户选择备份文件夹。 */
  restoreBackup(id: string | null): Promise<BackupActionResult>;
  openRestored(): Promise<PickDataDirResult>;
  confirmRestoredExternal(kind: ExternalKind, enable: boolean): Promise<BackupActionResult>;

  getDataDir(): Promise<DataDirState>;
  confirmDefaultDataDir(): Promise<DataDirState>;
  pickDataDir(options?: { migrate?: boolean }): Promise<PickDataDirResult>;

  pickHtmlFile(): Promise<PickPathResult>;
  pickHtmlAssetFiles(): Promise<PickPathsResult>;
  pickHtmlDirectory(): Promise<PickPathResult>;
  revealHtmlEntry(id: string): Promise<RevealHtmlResult>;

  pickKaoyanProfile(): Promise<PickPathResult>;
  pickKaoyanSkillsRoot(): Promise<PickPathResult>;
  pickKaoyanPython(): Promise<PickPathResult>;
  getKaoyanConfig(): Promise<KaoyanConfigLoad>;
  previewKaoyanConfig(config: KaoyanConfig): Promise<KaoyanConfigPreview>;
  saveKaoyanConfig(config: KaoyanConfig): Promise<SaveKaoyanConfigResult>;
  clearKaoyanConfig(): Promise<{ status: "cleared" }>;
}

export type DesktopCallName = keyof DesktopCalls;

const CALLS: Record<DesktopCallName, true> = {
  quickSetup: true,
  agentAccess: true,
  readDiagnostics: true,
  getStartupState: true,
  recoveryRetry: true,
  recoveryRelocate: true,
  recoveryCreateNew: true,
  recoveryOpenLogDir: true,
  getBackupStatus: true,
  createBackup: true,
  pickBackupDir: true,
  openBackupDir: true,
  restoreBackup: true,
  openRestored: true,
  confirmRestoredExternal: true,
  getDataDir: true,
  confirmDefaultDataDir: true,
  pickDataDir: true,
  pickHtmlFile: true,
  pickHtmlAssetFiles: true,
  pickHtmlDirectory: true,
  revealHtmlEntry: true,
  pickKaoyanProfile: true,
  pickKaoyanSkillsRoot: true,
  pickKaoyanPython: true,
  getKaoyanConfig: true,
  previewKaoyanConfig: true,
  saveKaoyanConfig: true,
  clearKaoyanConfig: true,
};

export const DESKTOP_CALLS = Object.keys(CALLS) as DesktopCallName[];

export function callChannel(name: DesktopCallName): string {
  return "workbench:call:" + name;
}

/** 主进程发给页面的通知，以及离开前保存的往返消息。只在主进程和预加载脚本之间使用。 */
export const DESKTOP_CHANNELS = {
  setupChanged: "workbench:setup:changed",
  mirrorChanged: "workbench:mirror:changed",
  save: "workbench:save",
  resume: "workbench:resume",
  saveReady: "workbench:save:ready",
  saveResult: "workbench:save:result",
} as const;

/** 预加载脚本挂在 window.workbenchDesktop 上的对象。浏览器里没有它。 */
export interface DesktopBridge extends DesktopCalls {
  available: true;
  /** 页面对外的固定来源。没有时用 location.origin。 */
  sharedOrigin?: string;
  /** 展台网页的根地址，以斜杠结尾。没有时用 local-html 协议。 */
  standUrl?(entryId: string): string;
  /** 主进程要求离开前保存时调用 save，取消离开时调用 resume。返回取消订阅的函数。 */
  onSaveRequest(save: () => Promise<boolean>, resume: () => void): () => void;
  onSetupChange(callback: (report: SetupReport) => void): () => void;
  onMirrorChange(callback: () => void): () => void;
}
