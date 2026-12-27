import {
  app,
  BrowserWindow,
  dialog,
  ipcMain,
  Menu,
  protocol,
  screen,
  session,
  shell,
  type IpcMainInvokeEvent,
  type MenuItemConstructorOptions,
} from "electron";
import { resolve } from "node:path";
import { openLocalRuntime, type LocalRuntime } from "@workbench/local-runtime";
import { migrateDataDir, readDataDir, validateDataDir, writeDataDir, type DataDirState } from "./data-dir";
import { createDesktopApiHandler } from "./desktop-api";
import { HtmlRegistryStore } from "./html-registry";
import { createKaoyanApiHandler, KaoyanService } from "./kaoyan-api";
import { KaoyanBridge } from "./kaoyan-bridge";
import { KaoyanConfigStore, type KaoyanConfig, type KaoyanConfigLoad } from "./kaoyan-config";
import {
  LOCAL_HTML_SCHEME_PRIVILEGE,
  extractLocalHtmlEntryId,
  installLocalHtmlProtocol,
  isAllowedSubframeNavigationUrl,
} from "./local-html-protocol";
import { resolveDesktopPaths } from "./paths";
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
}

protocol.registerSchemesAsPrivileged([WORKBENCH_SCHEME_PRIVILEGE, LOCAL_HTML_SCHEME_PRIVILEGE]);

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
let quitReady = false;

const SCHEDULED_INITIAL_DELAY_MS = 10_000;
const SCHEDULED_INTERVAL_MS = 24 * 60 * 60 * 1000;
const WINDOW_STATE_DEBOUNCE_MS = 300;
const htmlRegistry = new HtmlRegistryStore();
const kaoyan = new KaoyanService({
  config: new KaoyanConfigStore(),
  createBridge: () => new KaoyanBridge(),
});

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
    console.error("[scheduled] 清理过期废纸篓失败", error);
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

function openRuntime(dataDir: string): Promise<LocalRuntime> {
  const paths = resolveDesktopPaths(userDataDir, dataDir);
  return openLocalRuntime({
    dataDir: paths.dataDir,
    assetsDir: paths.assetsDir,
    migrationsDir: paths.migrationsDir,
    mode: "prod",
    sqliteFileName: "workbench.sqlite",
  });
}

/** 协议在启动时只安装一次，请求总是转给当前 runtime。 */
function currentRuntimeFetch(request: Request): Promise<Response> {
  const active = runtime;
  if (active === null) {
    return Promise.resolve(new Response("Service Unavailable", { status: 503 }));
  }
  return active.fetch(request);
}

async function closeRuntime(): Promise<void> {
  clearScheduledPurge();
  const active = runtime;
  runtime = null;
  if (active !== null) {
    await active.close();
  }
  await kaoyan.close();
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
        { label: "刷新", role: "reload" },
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
    .catch(() => undefined);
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

  win.on("resize", () => scheduleWindowStateSave(win));
  win.on("move", () => scheduleWindowStateSave(win));
  win.on("maximize", () => scheduleWindowStateSave(win));
  win.on("unmaximize", () => scheduleWindowStateSave(win));
  win.on("close", () => {
    if (windowStateTimer !== null) {
      clearTimeout(windowStateTimer);
      windowStateTimer = null;
    }
    if (!win.isDestroyed()) {
      queueWindowStateSave(captureWindowState(win));
    }
  });

  win.on("closed", () => {
    if (mainWindow === win) {
      mainWindow = null;
    }
  });

  void win.loadURL(WORKBENCH_ENTRY_URL);
  mainWindow = win;
  return win;
}

function isLocalHtmlOrigin(value: string | undefined): boolean {
  return typeof value === "string" && value.startsWith("local-html://");
}

/** 请求是否来自舱 3：initiator/referrer 为 local-html，或请求框及其父框链上出现 local-html（覆盖嵌套 about:blank）。 */
function isRequestFromLocalHtml(details: {
  frame?: NavigationFrame | null;
  initiatorOrigin?: string;
  referrer: string;
}): boolean {
  if (isLocalHtmlOrigin(details.initiatorOrigin) || isLocalHtmlOrigin(details.referrer)) {
    return true;
  }
  const frame = details.frame;
  return frame != null && findLocalHtmlOwnerUrl(frame) !== undefined;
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
    const cancel = isExternalNetworkUrl(details.url) && isRequestFromLocalHtml(details);
    callback({ cancel });
  });
}

/** 次实例请求唤回主窗口：最小化则还原，再显示并聚焦；窗口已关闭则重建。 */
function revealMainWindow(): void {
  const win = mainWindow;
  if (win !== null && !win.isDestroyed()) {
    if (win.isMinimized()) {
      win.restore();
    }
    win.show();
    win.focus();
    return;
  }
  if (mainPreloadPath !== "" && app.isReady()) {
    createMainWindow(mainPreloadPath);
  }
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
  const next = switching.then(task, task);
  switching = next.catch(() => undefined);
  return next;
}

async function switchDataDir(
  nextDir: string,
  sender: BrowserWindow | null,
  options?: { migrate?: boolean },
): Promise<DataDirState> {
  const previous = dataDirState;
  const migrate = options?.migrate === true;
  if (migrate && nextDir === previous.dataDir) {
    throw new Error("目标目录与当前数据目录相同");
  }
  if (nextDir !== previous.dataDir) {
    await closeRuntime();
    if (migrate) {
      const migrated = await migrateDataDir(previous.dataDir, nextDir);
      if (!migrated.ok) {
        runtime = await openRuntime(previous.dataDir);
        startScheduledPurge();
        await kaoyan.reload(previous.dataDir);
        throw new Error(migrated.message);
      }
    }
    try {
      runtime = await openRuntime(nextDir);
      startScheduledPurge();
    } catch (error) {
      runtime = await openRuntime(previous.dataDir);
      startScheduledPurge();
      await kaoyan.reload(previous.dataDir);
      throw error;
    }
  }
  try {
    await writeDataDir(userDataDir, nextDir);
  } catch (error) {
    if (nextDir !== previous.dataDir) {
      await closeRuntime();
      runtime = await openRuntime(previous.dataDir);
      startScheduledPurge();
      await kaoyan.reload(previous.dataDir);
    }
    throw error;
  }
  dataDirState = { dataDir: nextDir, configured: true };
  if (nextDir !== previous.dataDir) {
    await htmlRegistry.load(nextDir);
    await kaoyan.reload(nextDir);
    if (sender !== null && !sender.isDestroyed()) {
      void sender.loadURL(WORKBENCH_ENTRY_URL);
    }
  }
  return dataDirState;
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

function registerDesktopIpc(): void {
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

  // 保存即用户确认：校验通过后写入当前数据目录，并结束旧桥，下次请求按新配置启动。
  ipcMain.handle("workbench:kaoyan:config:save", (event, input: unknown): Promise<SaveKaoyanConfigResult> => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    return enqueueSwitch(async () => {
      const saved = await kaoyan.config.save(input);
      if (!saved.ok) {
        return { status: "rejected", message: saved.message };
      }
      await kaoyan.close();
      return { status: "saved", config: saved.config };
    });
  });

  ipcMain.handle("workbench:kaoyan:config:clear", (event): Promise<{ status: "cleared" }> => {
    if (!isTrustedSender(event)) {
      throw new Error("Forbidden sender");
    }
    return enqueueSwitch(async () => {
      await kaoyan.config.clear();
      await kaoyan.close();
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
  void switching
    .then(() => windowStateSave)
    .then(() => closeRuntime())
    .catch(() => undefined)
    .finally(() => {
      quitReady = true;
      app.quit();
    });
});

// Electron 启动时已应用 --user-data-dir，锁按最终 userData 目录划分。
const gotSingleInstanceLock = app.requestSingleInstanceLock();
if (!gotSingleInstanceLock) {
  quitReady = true;
  app.quit();
} else {
  app.on("second-instance", () => {
    revealMainWindow();
  });
}

void app.whenReady().then(async () => {
  if (!gotSingleInstanceLock) {
    return;
  }
  userDataDir = resolve(app.getPath("userData"));
  dataDirState = await readDataDir(userDataDir);
  lastWindowState = await readWindowState(userDataDir);
  await htmlRegistry.load(dataDirState.dataDir);
  await kaoyan.reload(dataDirState.dataDir);
  runtime = await openRuntime(dataDirState.dataDir);
  startScheduledPurge();
  const desktopApiFetch = createDesktopApiHandler(htmlRegistry);
  const kaoyanApiFetch = createKaoyanApiHandler(kaoyan);
  installWorkbenchProtocol(protocol, currentRuntimeFetch, logApiOrigin, desktopApiFetch, kaoyanApiFetch);
  installLocalHtmlProtocol(protocol, (id) => htmlRegistry.get(id));
  installLocalHtmlNetworkBlock();
  installApplicationMenu();
  registerDesktopIpc();
  const { preloadPath } = resolveDesktopPaths(userDataDir);
  createMainWindow(preloadPath);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow(preloadPath);
    }
  });
});
