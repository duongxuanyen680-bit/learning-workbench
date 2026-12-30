import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  nativeTheme,
  protocol,
  screen,
  session,
  shell,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
  type OpenDialogOptions,
} from "electron";
import { randomUUID } from "node:crypto";
import { access, lstat, mkdir } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import {
  acquireWorkspaceLock,
  canonicalDataDir,
  createAssetsFetcher,
  DatabaseCorruptError,
  isBackupData,
  normalizeCompareKey,
  openLocalRuntime,
  SchemaVersionTooNewError,
  UpgradeBackupError,
  WorkspaceVersionTooNewError,
  type LocalRuntime,
  type WorkspaceLockHandle,
} from "@workbench/local-runtime";
import { createAssistant } from "./assistant";
import { BackupService, type BackupActionResult, type BackupStatus } from "./backup-service";
import { inspectDataDir, migrateDataDir, validateDataDir, writeDataDir, type DataDirState } from "./data-dir";
import { createDesktopApiHandler } from "./desktop-api";
import { HtmlRegistryStore } from "./html-registry";
import { createKaoyanApiHandler, KaoyanService } from "./kaoyan-api";
import { KaoyanBridge } from "./kaoyan-bridge";
import { KaoyanConfigStore, validateKaoyanConfig, type KaoyanConfig, type KaoyanConfigLoad } from "./kaoyan-config";
import {
  HtmlBlockedTracker,
  LOCAL_HTML_SCHEME_PRIVILEGE,
  extractLocalHtmlEntryId,
  installLocalHtmlProtocol,
  isAllowedSubframeNavigationUrl,
} from "./local-html-protocol";
import { resolveDesktopPaths } from "./paths";
import { watchWindow } from "./window-health";
import { appendRecoveryLog, flushRecoveryLog, readRecentRecoveryLog, recoveryLogPath } from "./recovery-log";
import {
  readWindowState,
  sanitizeWindowBounds,
  writeWindowState,
  type WindowState,
} from "./window-state";
import {
  WORKBENCH_ENTRY_URL,
  WORKBENCH_SCHEME_PRIVILEGE,
  installWorkbenchProtocol,
  isAllowedNavigationUrl,
  type ApiOriginObservation,
} from "./workbench-protocol";

if (app.isPackaged) {
  delete process.env.WORKBENCH_TEST_DATE;
  delete process.env.WORKBENCH_ALLOW_TEST_CLOCK;
  delete process.env.WORKBENCH_TEST_BACKUP_DELAY_MS;
}

if (process.platform === "win32") app.setAppUserModelId("io.github.duongxuanyen680-bit.learning-workbench");

protocol.registerSchemesAsPrivileged([WORKBENCH_SCHEME_PRIVILEGE, LOCAL_HTML_SCHEME_PRIVILEGE]);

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

type RecoveryState = Extract<StartupState, { mode: "recovery" }>;
type Failure = Pick<RecoveryState, "reason" | "title" | "message" | "lockHolder" | "unknownMigrations" | "foundVersion">;

export type PickDataDirResult =
  | { status: "switched"; dataDir: string }
  | { status: "cancelled" }
  | { status: "rejected"; message: string };

export type PickHtmlPathResult =
  | { status: "picked"; path: string }
  | { status: "cancelled" };

export type RevealHtmlResult =
  | { status: "revealed"; path: string }
  | { status: "not-found" };

export type SaveKaoyanConfigResult =
  | { status: "saved"; config: KaoyanConfig }
  | { status: "rejected"; message: string };

let runtime: LocalRuntime | null = null;
let assistant: ReturnType<typeof createAssistant>;
let activeWorkspaceLock: WorkspaceLockHandle | null = null;
let staticAssetsFetch: ReturnType<typeof createAssetsFetcher> | null = null;
let startupState: StartupState | null = null;
let recoveryWindow: BrowserWindow | null = null;
let mainWindow: BrowserWindow | null = null;
let mainPreloadPath = "";
let userDataDir = "";
let dataDirState: DataDirState = { dataDir: "", configured: false };
let lastWindowState: WindowState | null = null;
let windowStateTimer: ReturnType<typeof setTimeout> | null = null;
let windowStateSave: Promise<void> = Promise.resolve();
let scheduledInitTimer: ReturnType<typeof setTimeout> | null = null;
let scheduledLoopTimer: ReturnType<typeof setInterval> | null = null;
let switching: Promise<unknown> = Promise.resolve();
let quitting = false;
let quitReady = false;
let restartRequested = false;

type Diagnosis = Parameters<typeof appendRecoveryLog>[1];

function diagnose(phase: Diagnosis["phase"], status: Diagnosis["status"], code?: string, operationId?: string) {
  return appendRecoveryLog(userDataDir || app.getPath("userData"), {
    version: app.getVersion(), phase, status, code, operationId,
  });
}

function writeFailure(phase: Diagnosis["phase"], error: unknown): string {
  const code = (error as NodeJS.ErrnoException | null)?.code ?? "WRITE_FAILED";
  void diagnose(phase, "failed", code);
  switch (code) {
    case "ENOSPC": case "EDQUOT": return "磁盘空间不足，请释放空间后重试。";
    case "ENOENT": case "ENODEV": case "EIO": return "请检查磁盘连接和目录是否可用。";
    case "EBUSY": return "文件持续被占用，请关闭使用它的程序后重试。";
    case "EPERM": case "EACCES": case "EROFS": return "请检查写入权限、只读属性或文件占用。";
    default: return "请检查磁盘和目录后重试。";
  }
}

const SCHEDULED_INITIAL_DELAY_MS = 10_000;
const SCHEDULED_INTERVAL_MS = 24 * 60 * 60 * 1000;
const WINDOW_STATE_DEBOUNCE_MS = 300;
const htmlRegistry = new HtmlRegistryStore();
const htmlBlocked = new HtmlBlockedTracker();
const kaoyan = new KaoyanService({
  config: new KaoyanConfigStore(),
  createBridge: () => new KaoyanBridge(),
});

const backups = new BackupService({
  userDataDir: () => userDataDir,
  active: () => runtime && { runtime, dataDir: dataDirState.dataDir },
  paths: () => resolveDesktopPaths(userDataDir),
  appVersion: app.getVersion(),
  enqueue: enqueueSwitch,
  failure: writeFailure,
  reloadHtml: async (dataDir) => { await htmlRegistry.load(dataDir); },
  reloadKaoyan: async (dataDir) => { await kaoyan.reload(dataDir); },
  hasKaoyanConfig: () => kaoyan.config.state.kind !== "unconfigured",
}, Number(process.env.WORKBENCH_TEST_BACKUP_DELAY_MS) || undefined);

function clearScheduledPurge(): void {
  if (scheduledInitTimer !== null) {
    clearTimeout(scheduledInitTimer);
    scheduledInitTimer = null;
  }
  if (scheduledLoopTimer !== null) {
    clearInterval(scheduledLoopTimer);
    scheduledLoopTimer = null;
  }
}

function runScheduledPurge(): void {
  const active = runtime;
  if (active === null) {
    return;
  }
  void active.runScheduled().catch((error) => {
    writeFailure("purge", error);
  });
}

function startScheduledPurge(): void {
  clearScheduledPurge();
  scheduledInitTimer = setTimeout(() => {
    scheduledInitTimer = null;
    runScheduledPurge();
  }, SCHEDULED_INITIAL_DELAY_MS);
  scheduledInitTimer.unref();
  scheduledLoopTimer = setInterval(() => {
    runScheduledPurge();
  }, SCHEDULED_INTERVAL_MS);
  scheduledLoopTimer.unref();
}

async function openRuntime(dataDir: string, lock: WorkspaceLockHandle): Promise<LocalRuntime> {
  const paths = resolveDesktopPaths(userDataDir, dataDir);
  let mirrorIssue: string | undefined;
  const opened = await openLocalRuntime({
    dataDir: paths.dataDir,
    assetsDir: paths.assetsDir,
    migrationsDir: paths.migrationsDir,
    mode: "prod",
    sqliteFileName: "workbench.sqlite",
    upgradeBackup: { root: await backups.upgradeRoot(), appVersion: app.getVersion() },
    onMirrorStatus(status) {
      const code = status.errorCode ?? (status.conflicts.length ? "MIRROR_CONFLICT" : undefined);
      if (code && !mirrorIssue) {
        mirrorIssue = randomUUID();
        void diagnose("mirror", "pending", code, mirrorIssue);
      } else if (!code && mirrorIssue) {
        void diagnose("mirror", "recovered", undefined, mirrorIssue);
        mirrorIssue = undefined;
      }
      if (activeWorkspaceLock === lock && mainWindow && !mainWindow.isDestroyed() &&
          !mainWindow.webContents.isDestroyed() && !mainWindow.webContents.isCrashed()) {
        mainWindow.webContents.send("workbench:mirror:changed");
      }
    },
    lock,
  });
  // 配套服务也必须能加载，之后才能提交新指针并对外提供工作区。
  try {
    await htmlRegistry.load(dataDir);
    await kaoyan.reload(dataDir);
    return opened;
  } catch (error) {
    await opened.close().catch(() => undefined);
    throw error;
  }
}

/** 协议在启动时只安装一次，请求总是转给当前 runtime。 */
function currentRuntimeFetch(request: Request): Promise<Response> {
  const active = runtime;
  if (active === null) {
    const { pathname } = new URL(request.url);
    if (pathname === "/api" || pathname.startsWith("/api/") || staticAssetsFetch === null) {
      return Promise.resolve(new Response("Service Unavailable", { status: 503 }));
    }
    return staticAssetsFetch.fetch(request);
  }
  return active.fetch(request).then((response) => {
    if (response.status >= 500) void diagnose("database", "failed", "WRITE_FAILED");
    return response;
  }, (error) => {
    writeFailure("database", error);
    return new Response("Workspace unavailable", { status: 500 });
  });
}

async function closeRuntime(): Promise<void> {
  clearScheduledPurge();
  backups.stopSchedule();
  const active = runtime;
  runtime = null;
  try {
    await active?.close();
  } finally {
    await kaoyan.close();
  }
}

async function releaseActiveWorkspaceLock(): Promise<void> {
  const lock = activeWorkspaceLock;
  activeWorkspaceLock = null;
  await lock?.release().catch((error) => { writeFailure("lock", error); });
}

function classifyOpenFailure(error: unknown): Failure {
  if (error instanceof SchemaVersionTooNewError) {
    return {
      reason: "version-too-new", title: "数据库版本高于当前程序", message: "请使用更新版本的程序打开此数据库。",
      unknownMigrations: error.unknownMigrations, foundVersion: error.userVersion,
    };
  }
  if (error instanceof WorkspaceVersionTooNewError) {
    return {
      reason: "version-too-new", title: "工作区版本高于当前程序", message: "请使用更新版本的程序打开此工作区。",
      foundVersion: error.foundVersion,
    };
  }
  if (error instanceof UpgradeBackupError) {
    return {
      reason: "open-failed", title: "升级前备份失败",
      message: "数据库尚未升级，原资料没有改动。" + writeFailure("backup", error),
    };
  }
  if (error instanceof DatabaseCorruptError) {
    return { reason: "corrupt-db", title: "数据库文件损坏", message: "数据库未通过完整性检查，请选择可用的备份目录。" };
  }
  switch ((error as NodeJS.ErrnoException | null)?.code) {
    case "ENOSPC": case "EDQUOT":
      return { reason: "open-failed", title: "磁盘空间不足", message: "请释放空间后重试打开原库。" };
    case "EBUSY":
      return { reason: "locked", title: "工作区文件正在使用中", message: "请关闭占用文件的程序后重试。" };
    case "ENOENT": case "ENOTDIR": case "ENODEV": case "EIO":
      return { reason: "missing-offline", title: "工作区目录离线或缺失", message: "数据目录不存在或所在磁盘离线" };
    case "EACCES": case "EPERM": case "EROFS":
      return { reason: "permission-denied", title: "没有目录读写权限", message: "没有该数据目录的读写权限" };
    default:
      return { reason: "open-failed", title: "无法打开工作区", message: "请检查工作区目录和磁盘状态后重试。" };
  }
}

let recoveryId: string | undefined;

async function recordRecovery(phase: Diagnosis["phase"], configuredPath: string | null, failure: Failure): Promise<RecoveryState> {
  recoveryId ??= randomUUID();
  await diagnose(phase, "failed", failure.reason.toUpperCase().replaceAll("-", "_"), recoveryId);
  const { logPath, lines } = await readRecentRecoveryLog(userDataDir);
  return { mode: "recovery", ...failure, configuredPath, pointerPreserved: true, logPath, recentLogLines: lines };
}

function activateWorkspace(opened: LocalRuntime, lock: WorkspaceLockHandle, configured: boolean): StartupState {
  runtime = opened;
  activeWorkspaceLock = lock;
  dataDirState = { dataDir: lock.canonicalDir, configured };
  startScheduledPurge();
  backups.startSchedule();
  startupState = {
    mode: "ready", ...dataDirState, workspaceId: opened.workspaceId, directoryOwnership: opened.directoryOwnership,
  };
  return startupState;
}

async function tryOpenWorkspace(targetDir: string, configured: boolean, configuredPath: string | null): Promise<StartupState> {
  let lock;
  try {
    if (!configured) await mkdir(targetDir, { recursive: true });
    lock = await acquireWorkspaceLock(targetDir, { userDataDir });
  } catch (error) {
    return recordRecovery("lock", configuredPath, classifyOpenFailure(error));
  }
  if (!lock.ok) {
    return recordRecovery("lock", configuredPath, {
      reason: "locked", title: "当前目录已被另一实例占用",
      message: "检测到另一进程正在使用此工作区目录。请先关闭对应实例，再点击重试打开。",
      lockHolder: lock.holder,
    });
  }
  let opened: LocalRuntime;
  try {
    opened = await openRuntime(lock.handle.canonicalDir, lock.handle);
  } catch (error) {
    await lock.handle.release().catch(() => undefined);
    return recordRecovery("open", configuredPath, classifyOpenFailure(error));
  }
  return activateWorkspace(opened, lock.handle, configured);
}

async function resolveInitialStartup(): Promise<StartupState> {
  const inspection = await inspectDataDir(userDataDir);
  if (inspection.dataDir === null) {
    const titles = {
      "corrupt-settings": "数据目录设置损坏",
      "missing-offline": "工作区目录离线或缺失",
      "permission-denied": "没有目录读写权限",
    };
    startupState = await recordRecovery("inspect", inspection.configuredPath, {
      reason: inspection.status, title: titles[inspection.status], message: inspection.message,
    });
  } else {
    startupState = await tryOpenWorkspace(inspection.dataDir, inspection.configured, inspection.configuredPath);
  }
  return startupState;
}

function installApplicationMenu(): void {
  const template: MenuItemConstructorOptions[] = [
    {
      label: "文件",
      submenu: [{ label: "退出", role: "quit" }],
    },
    {
      label: "编辑",
      submenu: [
        { label: "撤销", role: "undo" },
        { label: "重做", role: "redo" },
        { type: "separator" },
        { label: "剪切", role: "cut" },
        { label: "复制", role: "copy" },
        { label: "粘贴", role: "paste" },
        { label: "全选", role: "selectAll" },
      ],
    },
    {
      label: "视图",
      submenu: [
        { label: "刷新", click: () => reloadAfterSave() },
        { type: "separator" },
        { label: "重置缩放", role: "resetZoom" },
        { label: "放大", role: "zoomIn" },
        { label: "缩小", role: "zoomOut" },
        { type: "separator" },
        { label: "切换全屏", role: "togglefullscreen" },
      ],
    },
    {
      label: "窗口",
      submenu: [
        { label: "最小化", role: "minimize" },
        { label: "关闭", role: "close" },
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

function captureWindowState(win: BrowserWindow): WindowState {
  const bounds = win.getNormalBounds();
  return {
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    maximized: win.isMaximized(),
  };
}

function queueWindowStateSave(state: WindowState): void {
  lastWindowState = state;
  if (userDataDir === "") {
    return;
  }
  const targetDir = userDataDir;
  windowStateSave = windowStateSave
    .then(() => writeWindowState(targetDir, state))
    .catch((error) => { writeFailure("window-state", error); });
}

function scheduleWindowStateSave(win: BrowserWindow): void {
  if (windowStateTimer !== null) {
    clearTimeout(windowStateTimer);
  }
  windowStateTimer = setTimeout(() => {
    windowStateTimer = null;
    if (!win.isDestroyed()) {
      queueWindowStateSave(captureWindowState(win));
    }
  }, WINDOW_STATE_DEBOUNCE_MS);
  windowStateTimer.unref();
}

interface NavigationFrame {
  url: string;
  parent: NavigationFrame | null;
}

/** 从子框自身沿父框链向上，返回遇到的第一个 local-html:// 框的 URL；整条链都不是 local-html（如主框直接挂的展台框）则返回 undefined。 */
function findLocalHtmlOwnerUrl(frame: NavigationFrame): string | undefined {
  const seen = new Set<NavigationFrame>();
  for (let current: NavigationFrame | null = frame; current !== null && !seen.has(current); current = current.parent) {
    seen.add(current);
    if (extractLocalHtmlEntryId(current.url) !== null) {
      return current.url;
    }
  }
  return undefined;
}

function applyWindowGuards(win: BrowserWindow): void {
  watchWindow(win, {
    quitting: () => quitting, quit: () => app.quit(),
    report: (action, id, code) => { void diagnose("renderer", action, code, id); },
  });
  win.webContents.setWindowOpenHandler((details) => {
    if (
      process.env.WORKBENCH_DISABLE_EXTERNAL_OPEN !== "1" &&
      isExternalHttpUrl(details.url) &&
      !isLocalHtmlOrigin(details.referrer.url) &&
      isAllowedNavigationUrl(win.webContents.getURL())
    ) {
      void shell.openExternal(details.url);
    }
    return { action: "deny" };
  });

  const guardNavigation = (details: {
    url: string;
    isMainFrame: boolean;
    frame: NavigationFrame | null;
    preventDefault(): void;
  }): void => {
    // 框已销毁或拿不到时无法判断归属，一律拒绝。
    const frame = details.frame;
    if (frame == null) {
      details.preventDefault();
      return;
    }
    if (details.isMainFrame) {
      if (!isAllowedNavigationUrl(details.url)) {
        details.preventDefault();
      }
      return;
    }
    // 空白或尚未加载的子框沿父框链向上找第一个 local-html 登记项作为归属，多层嵌套 about:blank 也不能跳到别的登记项。
    const anchorUrl = findLocalHtmlOwnerUrl(frame);
    if (!isAllowedSubframeNavigationUrl(details.url, (id) => htmlRegistry.has(id), anchorUrl)) {
      details.preventDefault();
    }
  };

  win.webContents.on("will-navigate", guardNavigation);
  win.webContents.on("will-frame-navigate", guardNavigation);
  win.webContents.on("will-redirect", guardNavigation);

  win.webContents.on("console-message", (details) => {
    const message = details.message;
    if (
      !message.includes("Content Security Policy directive") &&
      !message.includes("Refused to ")
    ) {
      return;
    }
    const urlMatch = /(?:https?|wss?):\/\/[^\s'"<>)]+/i.exec(message);
    if (urlMatch === null) {
      return;
    }
    const entryId =
      extractLocalHtmlEntryId(details.sourceId) ??
      (details.frame ? extractLocalHtmlEntryId(findLocalHtmlOwnerUrl(details.frame) ?? "") : null);
    if (entryId) {
      htmlBlocked.record(entryId, { target: urlMatch[0], reason: "external-network", status: null });
    }
  });
}

// 页面画出来之前窗口先是这个颜色，深色模式下打开时不闪白。值与 shell.css 的 --page 一致。
function windowBackground(): string {
  return nativeTheme.shouldUseDarkColors ? "#161617" : "#ffffff";
}

function createRecoveryWindow(preloadPath: string): BrowserWindow {
  const win = new BrowserWindow({
    width: 720,
    height: 580,
    title: "恢复工作区",
    autoHideMenuBar: process.platform === "win32",
    show: true,
    backgroundColor: windowBackground(),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });
  applyWindowGuards(win);
  recoveryWindow = win;
  win.on("closed", () => {
    if (recoveryWindow === win) recoveryWindow = null;
  });
  void win.loadURL(`${WORKBENCH_ENTRY_URL}#/recovery`).catch(() => undefined);
  return win;
}

function markRecovered(): void {
  if (recoveryId) void diagnose("open", "recovered", undefined, recoveryId);
  recoveryId = undefined;
}

function enterMainWindowFromRecovery(): void {
  markRecovered();
  if (quitting) return;
  createMainWindow(mainPreloadPath);
  if (recoveryWindow !== null && !recoveryWindow.isDestroyed()) {
    recoveryWindow.close();
  }
}

function createMainWindow(preloadPath: string): BrowserWindow {
  mainPreloadPath = preloadPath;
  const workAreas = screen.getAllDisplays().map((display) => display.workArea);
  const initialBounds = sanitizeWindowBounds(lastWindowState, workAreas);
  const win = new BrowserWindow({
    width: initialBounds.width,
    height: initialBounds.height,
    ...(initialBounds.x !== undefined && initialBounds.y !== undefined
      ? { x: initialBounds.x, y: initialBounds.y }
      : {}),
    autoHideMenuBar: process.platform === "win32",
    show: true,
    backgroundColor: windowBackground(),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  if (initialBounds.maximized) {
    win.maximize();
  }

  applyWindowGuards(win);
  win.on("resize", () => scheduleWindowStateSave(win));
  win.on("move", () => scheduleWindowStateSave(win));
  win.on("maximize", () => scheduleWindowStateSave(win));
  win.on("unmaximize", () => scheduleWindowStateSave(win));
  win.on("close", (event) => {
    if (quitReady || startupState?.mode !== "ready") return;
    event.preventDefault();
    if (!quitting) app.quit();
  });
  win.webContents.on("before-input-event", (event, input) => {
    if (input.type === "keyDown" && (input.key === "F5" || ((input.control || input.meta) && input.key.toLowerCase() === "r"))) {
      event.preventDefault();
      reloadAfterSave();
    }
  });
  win.webContents.on("will-prevent-unload", () => reloadAfterSave());
  // A blocked or cancelled navigation still emits did-start-navigation. The current
  // document owns the save handler until a replacement main document commits.
  win.webContents.on("did-navigate", () => resetSaveClient(win));
  win.webContents.on("render-process-gone", () => resetSaveClient(win));
  win.on("closed", () => resetSaveClient(win));

  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  void win.loadURL(WORKBENCH_ENTRY_URL).catch(() => undefined);
  mainWindow = win;
  return win;
}

function isLocalHtmlOrigin(value: string | undefined): boolean {
  return typeof value === "string" && value.startsWith("local-html://");
}

function isExternalHttpUrl(rawUrl: string): boolean {
  try {
    const protocolName = new URL(rawUrl).protocol;
    return protocolName === "http:" || protocolName === "https:";
  } catch {
    return false;
  }
}

function isExternalNetworkUrl(rawUrl: string): boolean {
  try {
    const protocolName = new URL(rawUrl).protocol;
    return (
      protocolName === "http:" ||
      protocolName === "https:" ||
      protocolName === "ws:" ||
      protocolName === "wss:"
    );
  } catch {
    return false;
  }
}

function installLocalHtmlNetworkBlock(): void {
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    if (!isExternalNetworkUrl(details.url)) {
      callback({ cancel: false });
      return;
    }
    const entryId = extractLocalHtmlEntryId(details.initiatorOrigin ?? "") ??
      extractLocalHtmlEntryId(details.referrer) ??
      (details.frame ? extractLocalHtmlEntryId(findLocalHtmlOwnerUrl(details.frame) ?? "") : null);
    if (entryId) {
      htmlBlocked.record(entryId, { target: details.url, reason: "external-network", status: null });
    }
    callback({ cancel: !!entryId || isLocalHtmlOrigin(details.initiatorOrigin) || isLocalHtmlOrigin(details.referrer) });
  });
}

/** 次实例请求唤回主窗口：最小化则还原，再显示并聚焦；窗口已关闭则重建。 */
function revealMainWindow(): void {
  if (quitting) return;
  const win = mainWindow !== null && !mainWindow.isDestroyed() ? mainWindow : recoveryWindow;
  if (win !== null && !win.isDestroyed()) {
    if (win.isMinimized()) {
      win.restore();
    }
    win.show();
    win.focus();
    return;
  }
  if (mainPreloadPath !== "" && app.isReady()) {
    if (startupState?.mode === "ready") createMainWindow(mainPreloadPath);
    else if (startupState?.mode === "recovery") createRecoveryWindow(mainPreloadPath);
  }
}

let saveClient: BrowserWindow | null = null;
let request: { nonce: string; finish: (ok: boolean) => void } | null = null;

function resetSaveClient(win: BrowserWindow) {
  if (saveClient !== win) return;
  saveClient = null;
  request?.finish(false);
}

function resumeEditor() {
  if (saveClient && !saveClient.isDestroyed()) saveClient.webContents.send("workbench:resume");
}

// Switches and reloads run on the same queue. Quit waits for the queue before issuing its own request.
function saveBeforeLeaving(): Promise<boolean> {
  const win = saveClient;
  if (!win || win.isDestroyed() || win.webContents.isCrashed()) return Promise.resolve(true);
  const nonce = randomUUID();
  return new Promise((resolve) => {
    const finish = (ok: boolean) => {
      if (request?.nonce !== nonce) return;
      clearTimeout(timer);
      request = null;
      if (!ok) resumeEditor();
      resolve(ok);
    };
    const timer = setTimeout(() => finish(false), 30_000);
    request = { nonce, finish };
    try {
      win.webContents.send("workbench:save", nonce);
    } catch {
      finish(false);
    }
  });
}

function reloadAfterSave() {
  if (quitting) return;
  void enqueueSwitch(async () => {
    if (!await saveBeforeLeaving()) return;
    const target = mainWindow ?? recoveryWindow;
    if (target && !target.isDestroyed()) target.webContents.reload();
  });
}

function isTrustedSender(event: IpcMainInvokeEvent): boolean {
  const frame = event.senderFrame;
  if (frame === null || frame.parent !== null) {
    return false;
  }
  // 自定义协议在 Node 的 URL.origin 里是 "null"，所以按协议与主机判断。
  try {
    const url = new URL(frame.url);
    return url.protocol === "workbench:" && url.host === "app";
  } catch {
    return false;
  }
}

/** 串行执行切换，避免并发切换交错关闭或打开 runtime。 */
function enqueueSwitch<T>(task: () => Promise<T>): Promise<T> {
  if (quitting) return Promise.reject(new Error("程序正在退出"));
  const next = switching.then(task, task);
  switching = next.catch(() => undefined);
  return next;
}

async function restorePreviousWorkspace(previous: DataDirState, oldLock: WorkspaceLockHandle): Promise<void> {
  try {
    const opened = await openRuntime(previous.dataDir, oldLock);
    activateWorkspace(opened, oldLock, previous.configured);
  } catch (error) {
    await releaseActiveWorkspaceLock();
    startupState = await recordRecovery("rollback", previous.configured ? previous.dataDir : null, classifyOpenFailure(error));
    if (!quitting) {
      createRecoveryWindow(mainPreloadPath);
      mainWindow?.close();
    }
    throw new Error(startupState.title);
  }
}

const BACKUP_DATA_MESSAGE = "这是备份内的数据，直接打开会改动备份。请使用“从备份恢复”";

async function switchDataDir(
  nextDir: string,
  sender: BrowserWindow | null,
  options?: { migrate?: boolean },
): Promise<DataDirState> {
  const previous = dataDirState;
  const oldLock = activeWorkspaceLock;
  if (!oldLock || startupState?.mode !== "ready" || runtime === null) {
    throw new Error("当前工作区不可用");
  }
  if (await isBackupData(nextDir)) throw new Error(BACKUP_DATA_MESSAGE);
  const nextCanonical = await canonicalDataDir(nextDir);
  if (normalizeCompareKey(nextCanonical) === normalizeCompareKey(previous.dataDir)) {
    if (options?.migrate) {
      throw new Error("目标目录与当前数据目录相同");
    }
    try {
      await writeDataDir(userDataDir, nextCanonical);
    } catch (error) {
      throw new Error("无法保存数据目录设置。" + writeFailure("write-settings", error));
    }
    dataDirState = { dataDir: nextCanonical, configured: true };
    startupState = { ...startupState, ...dataDirState };
    return dataDirState;
  }

  const nextLock = await acquireWorkspaceLock(nextCanonical, { userDataDir });
  if (!nextLock.ok) {
    throw new Error("目标目录已被另一实例占用，请先关闭对应实例");
  }

  if (!await saveBeforeLeaving()) {
    await nextLock.handle.release();
    throw new Error("请先处理未保存的更改，工作区没有切换。");
  }

  // 新指针落盘前保留旧锁。任何一步失败都在原锁下重新打开旧库。
  let nextRuntime: LocalRuntime | undefined;
  let migrationError: Error | undefined;
  try {
    await closeRuntime();
    if (options?.migrate) {
      const migrated = await migrateDataDir(previous.dataDir, nextCanonical);
      if (!migrated.ok) {
        migrationError = new Error(migrated.message);
        throw migrationError;
      }
    }
    nextRuntime = await openRuntime(nextCanonical, nextLock.handle);
    await writeDataDir(userDataDir, nextCanonical);
  } catch (error) {
    await nextRuntime?.close().catch(() => undefined);
    await nextLock.handle.release().catch(() => undefined);
    await restorePreviousWorkspace(previous, oldLock);
    resumeEditor();
    if (migrationError) throw migrationError;
    const message = nextRuntime
      ? "无法保存数据目录设置。" + writeFailure("write-settings", error)
      : classifyOpenFailure(error).title;
    throw new Error(message, { cause: error });
  }

  activateWorkspace(nextRuntime, nextLock.handle, true);
  await oldLock.release().catch(() => undefined);
  if (sender !== null && !sender.isDestroyed()) {
    void sender.loadURL(WORKBENCH_ENTRY_URL).catch(() => undefined);
  }
  return dataDirState;
}

async function pickRecoveryDirectory(event: IpcMainInvokeEvent, create: boolean): Promise<PickDataDirResult> {
  const previous = startupState;
  if (previous?.mode !== "recovery") {
    return { status: "rejected", message: "当前不在恢复模式" };
  }
  const sender = BrowserWindow.fromWebContents(event.sender);
  const options = { properties: create ? ["openDirectory" as const, "createDirectory" as const] : ["openDirectory" as const] };
  const picked = sender === null
    ? await dialog.showOpenDialog(options)
    : await dialog.showOpenDialog(sender, options);
  if (picked.canceled || picked.filePaths[0] === undefined || quitting) {
    return { status: "cancelled" };
  }
  const valid = await validateDataDir(picked.filePaths[0]);
  if (valid === null) {
    return { status: "rejected", message: "所选位置不是可用的目录" };
  }
  if (!create) {
    let database;
    try {
      database = await lstat(join(valid, "workbench.sqlite"));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
        return { status: "rejected", message: classifyOpenFailure(error).message };
      }
    }
    if (!database?.isFile()) {
      return {
        status: "rejected",
        message: "所选目录不包含已有工作台数据库（workbench.sqlite）。如需新建或改用其他目录，请使用“选择或新建其他目录”。",
      };
    }
  }
  if (await isBackupData(valid)) return { status: "rejected", message: BACKUP_DATA_MESSAGE };
  return openFromRecovery(valid, previous);
}

async function openFromRecovery(valid: string, previous: RecoveryState): Promise<PickDataDirResult> {
  const state = await tryOpenWorkspace(valid, true, valid);
  if (state.mode === "recovery") {
    return { status: "rejected", message: state.title + "。" + state.message };
  }
  try {
    await writeDataDir(userDataDir, valid);
  } catch (error) {
    await closeRuntime().catch(() => undefined);
    await releaseActiveWorkspaceLock();
    dataDirState = { dataDir: "", configured: false };
    startupState = await recordRecovery("write-settings", previous.configuredPath, {
      reason: "open-failed", title: "无法保存数据目录设置", message: writeFailure("write-settings", error),
    });
    return { status: "rejected", message: startupState.title + "。" + startupState.message };
  }
  enterMainWindowFromRecovery();
  return { status: "switched", dataDir: valid };
}

async function pickKaoyanPath(
  event: IpcMainInvokeEvent,
  kind: "profile" | "skills-root" | "python",
): Promise<PickHtmlPathResult> {
  const sender = BrowserWindow.fromWebContents(event.sender);
  const options =
    kind === "profile"
      ? {
          properties: ["openFile" as const],
          filters: [{ name: "profile.json", extensions: ["json"] }],
        }
      : kind === "python"
        ? {
            properties: ["openFile" as const],
            ...(process.platform === "win32"
              ? {
                  filters: [
                    { name: "Python", extensions: ["exe"] },
                    { name: "All Files", extensions: ["*"] },
                  ],
                }
              : {}),
          }
        : { properties: ["openDirectory" as const] };
  const picked = sender === null
    ? await dialog.showOpenDialog(options)
    : await dialog.showOpenDialog(sender, options);
  const chosen = picked.filePaths[0];
  if (picked.canceled || chosen === undefined) {
    return { status: "cancelled" };
  }
  return { status: "picked", path: chosen };
}

async function pickDirectory(event: IpcMainInvokeEvent, title: string, create: boolean): Promise<string | null> {
  const sender = BrowserWindow.fromWebContents(event.sender);
  const options: OpenDialogOptions = { title, properties: create ? ["openDirectory", "createDirectory"] : ["openDirectory"] };
  const picked = sender === null ? await dialog.showOpenDialog(options) : await dialog.showOpenDialog(sender, options);
  return picked.canceled || quitting ? null : picked.filePaths[0] ?? null;
}

function registerBackupIpc(): void {
  const handle = <T>(name: string, run: (event: IpcMainInvokeEvent, ...args: unknown[]) => Promise<T>) => {
    ipcMain.handle("workbench:backup:" + name, (event, ...args: unknown[]) => {
      if (!isTrustedSender(event)) throw new Error("Forbidden sender");
      return run(event, ...args);
    });
  };
  handle("status", (): Promise<BackupStatus> => backups.status());
  handle("create", () => backups.create("manual"));
  handle("pick-dir", async (event): Promise<BackupActionResult> => {
    const chosen = await pickDirectory(event, "选择备份位置", true);
    return chosen === null ? { status: "cancelled" } : backups.setRoot(chosen);
  });
  handle("open-dir", async (): Promise<BackupActionResult> => {
    const message = await shell.openPath(await backups.root());
    return message ? { status: "rejected", message: "备份位置还不存在或暂时无法打开" } : { status: "done" };
  });
  handle("restore", async (event, id): Promise<BackupActionResult> => {
    const source = id === null
      ? await pickDirectory(event, "选择一份备份（包含 manifest.json 的文件夹）", false)
      : await backups.findBackup(id);
    if (source === null) return id === null ? { status: "cancelled" } : { status: "rejected", message: "这份备份已不存在" };
    const target = await pickDirectory(event, "选择用于恢复的空文件夹", true);
    return target === null ? { status: "cancelled" } : backups.restore(source, target);
  });
  handle("open-restored", (event): Promise<PickDataDirResult> => enqueueSwitch(async () => {
    const target = await backups.restoredDir();
    const valid = target === null ? null : await validateDataDir(target);
    if (valid === null) return { status: "rejected", message: "恢复目录已不可用" };
    if (startupState?.mode === "recovery") return openFromRecovery(valid, startupState);
    try {
      const state = await switchDataDir(valid, BrowserWindow.fromWebContents(event.sender));
      return { status: "switched", dataDir: state.dataDir };
    } catch (error) {
      return { status: "rejected", message: error instanceof Error ? error.message : "没能打开恢复目录" };
    }
  }));
  handle("external", async (_event, kind, enable): Promise<BackupActionResult> => {
    if ((kind !== "html" && kind !== "kaoyan") || typeof enable !== "boolean") {
      return { status: "rejected", message: "无效的外部资料设置" };
    }
    return backups.confirmExternal(kind, enable);
  });
}

function registerDesktopIpc(): void {
  registerBackupIpc();
  ipcMain.handle("workbench:quick-setup", (event) => {
    if (!isTrustedSender(event) || event.sender !== mainWindow?.webContents) throw new Error("Forbidden sender");
    return assistant.setup();
  });
  ipcMain.handle("workbench:agent", (event, action: unknown) => {
    if (!isTrustedSender(event) || event.sender !== mainWindow?.webContents) throw new Error("Forbidden sender");
    const active = runtime;
    return enqueueSwitch(async () => {
      if (!active || active !== runtime) throw new Error("当前工作区不可用");
      return assistant.access(action);
    });
  });
  ipcMain.handle("workbench:save:ready", (event) => {
    if (isTrustedSender(event) && event.sender === mainWindow?.webContents) saveClient = mainWindow;
  });
  ipcMain.handle("workbench:save:result", (event, nonce, ok) => {
    if (isTrustedSender(event) && event.sender === saveClient?.webContents && request && nonce === request.nonce) {
      request.finish(ok === true);
    }
  });
  ipcMain.handle("workbench:diagnostics:read", async (event) => {
    if (!isTrustedSender(event)) throw new Error("Forbidden sender");
    return (await readRecentRecoveryLog(userDataDir)).lines;
  });

  ipcMain.handle("workbench:startup:get", async (event): Promise<StartupState | null> => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    await switching;
    const state = startupState;
    if (state?.mode !== "recovery") return state;
    const { lines } = await readRecentRecoveryLog(userDataDir);
    return { ...state, recentLogLines: lines };
  });

  ipcMain.handle("workbench:recovery:retry", (event) => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    return enqueueSwitch(async () => {
      if (startupState?.mode === "ready") {
        return { status: "ready", state: startupState };
      }
      const state = await resolveInitialStartup();
      if (state.mode === "ready") enterMainWindowFromRecovery();
      return { status: state.mode, state };
    });
  });

  ipcMain.handle("workbench:recovery:relocate", (event) => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    return enqueueSwitch(() => pickRecoveryDirectory(event, false));
  });

  ipcMain.handle("workbench:recovery:create-new", (event, options?: { confirmed?: unknown }) => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    if (options?.confirmed !== true) {
      return { status: "rejected", message: "请先确认创建或切换新目录" };
    }
    return enqueueSwitch(() => pickRecoveryDirectory(event, true));
  });

  ipcMain.handle("workbench:recovery:open-log-dir", async (event) => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    await mkdir(userDataDir, { recursive: true });
    const logPath = recoveryLogPath(userDataDir);
    const target = await access(logPath).then(() => logPath, () => userDataDir);
    shell.showItemInFolder(target);
    return { ok: true, logPath };
  });

  ipcMain.handle("workbench:kaoyan:pick-profile", (event): Promise<PickHtmlPathResult> => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    return pickKaoyanPath(event, "profile");
  });

  ipcMain.handle("workbench:kaoyan:pick-skills-root", (event): Promise<PickHtmlPathResult> => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    return pickKaoyanPath(event, "skills-root");
  });

  ipcMain.handle("workbench:kaoyan:pick-python", (event): Promise<PickHtmlPathResult> => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    return pickKaoyanPath(event, "python");
  });

  ipcMain.handle("workbench:kaoyan:config:get", (event): KaoyanConfigLoad => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    return kaoyan.config.state;
  });

  ipcMain.handle("workbench:kaoyan:config:preview", (event, input: unknown) => {
    if (!isTrustedSender(event)) throw new Error("Forbidden sender");
    return enqueueSwitch(async () => {
      if (!runtime) return { message: "当前工作区不可用" };
      const valid = await validateKaoyanConfig(input);
      if ("message" in valid) return valid;
      const preview = new KaoyanBridge();
      try {
        const result = await preview.request("inspect", valid.config);
        return result.state === "ok" ? { paths: result.workspace.paths } : { message: result.message };
      } finally {
        await preview.close();
      }
    });
  });

  // 保存即用户确认：校验通过后写入当前数据目录，并结束旧桥，下次请求按新配置启动。
  ipcMain.handle("workbench:kaoyan:config:save", (event, input: unknown): Promise<SaveKaoyanConfigResult> => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    const active = runtime;
    return enqueueSwitch(async () => {
      if (!runtime || active !== runtime) return { status: "rejected", message: "当前工作区不可用" };
      const saved = await kaoyan.saveConfig(input).catch((error) => ({
        ok: false as const, message: "考研配置未保存。" + writeFailure("kaoyan-config", error),
      }));
      if (!saved.ok) {
        return { status: "rejected", message: saved.message };
      }
      return { status: "saved", config: saved.config };
    });
  });

  ipcMain.handle("workbench:kaoyan:config:clear", (event): Promise<{ status: "cleared" }> => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    const active = runtime;
    return enqueueSwitch(async () => {
      if (!runtime || active !== runtime) throw new Error("当前工作区不可用");
      await kaoyan.clearConfig().catch((error) => {
        throw new Error("未清除考研配置。" + writeFailure("kaoyan-config", error));
      });
      return { status: "cleared" };
    });
  });

  ipcMain.handle("workbench:data-dir:get", (event): DataDirState => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    return dataDirState;
  });

  ipcMain.handle("workbench:data-dir:default", (event): Promise<DataDirState> => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    const sender = BrowserWindow.fromWebContents(event.sender);
    return enqueueSwitch(() => switchDataDir(resolve(userDataDir), sender));
  });

  ipcMain.handle("workbench:data-dir:pick", async (event, rawOptions?: unknown): Promise<PickDataDirResult> => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    const migrate =
      typeof rawOptions === "object" &&
      rawOptions !== null &&
      (rawOptions as { migrate?: unknown }).migrate === true;
    const sender = BrowserWindow.fromWebContents(event.sender);
    const options = { properties: ["openDirectory" as const, "createDirectory" as const] };
    const picked = sender === null
      ? await dialog.showOpenDialog(options)
      : await dialog.showOpenDialog(sender, options);
    const chosen = picked.filePaths[0];
    if (picked.canceled || chosen === undefined) {
      return { status: "cancelled" };
    }
    const valid = await validateDataDir(chosen);
    if (valid === null) {
      return { status: "rejected", message: "所选位置不是可用的目录" };
    }
    try {
      const state = await enqueueSwitch(() => switchDataDir(valid, sender, { migrate }));
      return { status: "switched", dataDir: state.dataDir };
    } catch (error) {
      const message = error instanceof Error && error.message.trim() !== ""
        ? error.message
        : migrate
          ? "没能迁移数据目录"
          : "没能更换数据目录";
      return { status: "rejected", message };
    }
  });

  ipcMain.handle("workbench:html:pick-file", async (event): Promise<PickHtmlPathResult> => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    const sender = BrowserWindow.fromWebContents(event.sender);
    const options = {
      properties: ["openFile" as const],
      filters: [{ name: "HTML 文件", extensions: ["html", "htm"] }],
    };
    const picked = sender === null
      ? await dialog.showOpenDialog(options)
      : await dialog.showOpenDialog(sender, options);
    const chosen = picked.filePaths[0];
    if (picked.canceled || chosen === undefined) {
      return { status: "cancelled" };
    }
    return { status: "picked", path: chosen };
  });

  ipcMain.handle("workbench:html:pick-asset-files", async (event) => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    const sender = BrowserWindow.fromWebContents(event.sender);
    const options: OpenDialogOptions = { properties: ["openFile", "multiSelections"] };
    const picked = sender === null
      ? await dialog.showOpenDialog(options)
      : await dialog.showOpenDialog(sender, options);
    return picked.canceled || picked.filePaths.length === 0
      ? { status: "cancelled" }
      : { status: "picked", paths: picked.filePaths };
  });

  ipcMain.handle("workbench:html:pick-dir", async (event): Promise<PickHtmlPathResult> => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    const sender = BrowserWindow.fromWebContents(event.sender);
    const options = { properties: ["openDirectory" as const] };
    const picked = sender === null
      ? await dialog.showOpenDialog(options)
      : await dialog.showOpenDialog(sender, options);
    const chosen = picked.filePaths[0];
    if (picked.canceled || chosen === undefined) {
      return { status: "cancelled" };
    }
    return { status: "picked", path: chosen };
  });

  ipcMain.handle("workbench:html:reveal", (event, rawId: unknown): RevealHtmlResult => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    if (typeof rawId !== "string" || rawId.trim() === "") {
      return { status: "not-found" };
    }
    const entry = htmlRegistry.get(rawId);
    if (entry === null) {
      return { status: "not-found" };
    }
    shell.showItemInFolder(entry.path);
    return { status: "revealed", path: entry.path };
  });
}

const logApiOrigin = process.env.WORKBENCH_LOG_API_ORIGIN === "1"
  ? (observation: ApiOriginObservation): void => {
      process.stdout.write(`WORKBENCH_API_ORIGIN:${JSON.stringify(observation)}\n`);
    }
  : undefined;

app.on("window-all-closed", () => {
  app.quit();
});

app.on("before-quit", (event) => {
  if (quitReady) {
    return;
  }
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  void switching.then(async () => {
    if (!await saveBeforeLeaving()) {
      quitting = false;
      return;
    }
    assistant?.stop();
    backups.stop();
    if (windowStateTimer) clearTimeout(windowStateTimer);
    if (mainWindow && !mainWindow.isDestroyed()) queueWindowStateSave(captureWindowState(mainWindow));
    try {
      await windowStateSave;
      await closeRuntime();
    } catch (error) {
      writeFailure("close", error);
    }
    try {
      await backups.settled();
      await releaseActiveWorkspaceLock();
      await flushRecoveryLog();
    } finally {
      quitReady = true;
      app.quit();
    }
  });
});

// Electron 启动时已应用 --user-data-dir，锁按最终 userData 目录划分。
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  quitReady = true;
  app.quit();
} else {
  app.on("second-instance", () => {
    if (quitting) {
      // Electron 会在旧进程退出后启动一个新实例。合并关闭期间的重复双击。
      if (!restartRequested) {
        restartRequested = true;
        app.relaunch();
        void diagnose("restart", "scheduled");
      }
      return;
    }
    revealMainWindow();
  });
}

async function initializeDesktop(): Promise<void> {
  userDataDir = resolve(app.getPath("userData"));
  const paths = resolveDesktopPaths(userDataDir);
  staticAssetsFetch = createAssetsFetcher(paths.assetsDir);
  lastWindowState = await readWindowState(userDataDir);
  const desktopApiFetch = createDesktopApiHandler(htmlRegistry, {
    getStatus: () => runtime === null ? null : {
      ...dataDirState,
      workspaceId: runtime.workspaceId,
      directoryOwnership: runtime.directoryOwnership,
      mirror: runtime.getMirrorStatus(),
    },
    rebuildMirror: async () => {
      if (!runtime) throw new Error("当前工作区不可用");
      return runtime.rebuildMirror();
    },
    switchMirrorDir: async (name) => {
      if (!runtime) throw new Error("当前工作区不可用");
      return runtime.switchMirrorDir(name);
    },
  }, htmlBlocked);
  function handleDesktopRequest(request: Request): Promise<Response> {
    const active = runtime;
    if (active === null && new URL(request.url).pathname !== "/api/desktop/workspace/status") {
      return currentRuntimeFetch(request);
    }
    if (request.method === "GET") return desktopApiFetch(request);
    // 在解析请求体前排队，避免旧窗口的写操作落在切换后的新库。
    return enqueueSwitch(async () => {
      if (active !== runtime) return new Response("Workspace changed", { status: 409 });
      try {
        return await desktopApiFetch(request);
      } catch (error) {
        const message = "网页登记未保存。" + writeFailure("html-registry", error);
        return Response.json({ error: { code: "WRITE_FAILED", message } }, { status: 500 });
      }
    });
  }
  const kaoyanApiFetch = createKaoyanApiHandler(kaoyan);
  installWorkbenchProtocol(
    protocol, currentRuntimeFetch, logApiOrigin, handleDesktopRequest,
    (request) => {
      const active = runtime;
      if (!active) return currentRuntimeFetch(request);
      return enqueueSwitch(() => active === runtime
        ? kaoyanApiFetch(request)
        : Promise.resolve(new Response("Workspace changed", { status: 409 })));
    },
  );
  installLocalHtmlProtocol(
    protocol,
    (id) => runtime === null ? null : htmlRegistry.get(id),
    (entryId, event) => htmlBlocked.record(entryId, event),
  );
  installLocalHtmlNetworkBlock();
  installApplicationMenu();
  assistant = createAssistant(userDataDir, dirname(paths.preloadPath), {
    current: () => runtime && dataDirState.configured ? { runtime, dataDir: dataDirState.dataDir } : null,
    window: () => mainWindow, enqueue: enqueueSwitch, backups, kaoyan,
  });
  registerDesktopIpc();
  await resolveInitialStartup();
  if (runtime) await assistant.resume();
  mainPreloadPath = paths.preloadPath;
  revealMainWindow();
  app.on("activate", revealMainWindow);
}

void app.whenReady().then(() => {
  if (gotSingleInstanceLock && !quitting) return enqueueSwitch(initializeDesktop);
}).catch((error) => {
  if (quitting) return;
  const message = writeFailure("startup", error);
  dialog.showErrorBox("工作台启动失败", message + "程序将关闭并释放工作区锁。");
  app.quit();
});
