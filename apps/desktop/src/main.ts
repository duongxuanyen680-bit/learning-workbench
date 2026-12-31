import { DESKTOP_CHANNELS } from "@workbench/desktop-contract";
import { app, dialog, protocol } from "electron";
import { dirname, resolve } from "node:path";
import { installApplicationMenu } from "./app-menu";
import { createAssistant } from "./assistant";
import { BackupService } from "./backup-service";
import { createDesktopApiHandler } from "./desktop-api";
import { createDesktopHandlers } from "./desktop-handlers";
import { serveDesktopCalls } from "./desktop-ipc";
import { createDiagnostics } from "./diagnostics";
import { EditorHandshake } from "./editor-handshake";
import { HtmlRegistryStore } from "./html-registry";
import { createKaoyanApiHandler, KaoyanService } from "./kaoyan-api";
import { KaoyanBridge } from "./kaoyan-bridge";
import { KaoyanConfigStore } from "./kaoyan-config";
import { HtmlBlockedTracker, LOCAL_HTML_SCHEME_PRIVILEGE, installLocalHtmlProtocol } from "./local-html-protocol";
import { resolveDesktopPaths } from "./paths";
import { flushRecoveryLog } from "./recovery-log";
import { blockLocalHtmlNetwork, guardWindow } from "./window-guards";
import { WindowStateKeeper } from "./window-state";
import { Windows } from "./windows";
import { WORKBENCH_SCHEME_PRIVILEGE, installWorkbenchProtocol, type ApiOriginObservation } from "./workbench-protocol";
import { UNAVAILABLE, Workspace } from "./workspace";

if (app.isPackaged) {
  delete process.env.WORKBENCH_TEST_DATE;
  delete process.env.WORKBENCH_ALLOW_TEST_CLOCK;
  delete process.env.WORKBENCH_TEST_BACKUP_DELAY_MS;
}

if (process.platform === "win32") app.setAppUserModelId("io.github.duongxuanyen680-bit.learning-workbench");

protocol.registerSchemesAsPrivileged([WORKBENCH_SCHEME_PRIVILEGE, LOCAL_HTML_SCHEME_PRIVILEGE]);

let quitting = false;
/** 保存、关库和释放锁都已完成，可以真正退出。 */
let quitReady = false;
let restartRequested = false;

// Electron 启动时已应用 --user-data-dir。单实例锁也按这个目录划分。
const userDataDir = resolve(app.getPath("userData"));
const { assetsDir, migrationsDir, preloadPath } = resolveDesktopPaths(userDataDir);
const appVersion = app.getVersion();
const diagnostics = createDiagnostics(userDataDir, appVersion);
const html = new HtmlRegistryStore();
const htmlBlocked = new HtmlBlockedTracker();
const kaoyan = new KaoyanService({
  config: new KaoyanConfigStore(),
  createBridge: () => new KaoyanBridge(),
});
const editor = new EditorHandshake();
const bounds = new WindowStateKeeper(userDataDir, (error) => { diagnostics.failure("window-state", error); });

// 下面几个对象互相需要对方，只在启动之后才会真正调用。
const backups: BackupService = new BackupService({
  userDataDir, assetsDir, migrationsDir, appVersion,
  active: () => workspace.current,
  enqueue: (task) => workspace.enqueue(task),
  failure: diagnostics.failure,
  reloadHtml: async (dataDir) => { await html.load(dataDir); },
  reloadKaoyan: (dataDir) => kaoyan.reload(dataDir),
  hasKaoyanConfig: () => kaoyan.config.state.kind !== "unconfigured",
}, Number(process.env.WORKBENCH_TEST_BACKUP_DELAY_MS) || undefined);

const workspace: Workspace = new Workspace({
  userDataDir, assetsDir, migrationsDir, appVersion, diagnostics, backups, html, kaoyan,
  quitting: () => quitting,
  saveEdits: () => editor.save(),
  resumeEdits: () => editor.resume(),
  mirrorChanged: () => windows.notify(DESKTOP_CHANNELS.mirrorChanged),
  lost: () => windows.enterRecovery(),
});

const windows: Windows = new Windows({
  preloadPath, editor, bounds,
  mode: () => workspace.startup?.mode ?? null,
  quitting: () => quitting,
  quitReady: () => quitReady,
  guard: (win) => guardWindow(win, { registry: html, blocked: htmlBlocked }),
  report: (action, id, code) => { void diagnostics.record("renderer", action, code, id); },
  enqueue: (task) => workspace.enqueue(task),
});

const assistant = createAssistant(userDataDir, dirname(preloadPath), {
  current: () => workspace.location.configured ? workspace.current : null,
  window: () => windows.main,
  enqueue: (task) => workspace.enqueue(task),
  backups, kaoyan,
});

function installProtocols(): void {
  const changed = () => new Response("Workspace changed", { status: 409 });
  const running = () => {
    if (!workspace.current) throw new Error(UNAVAILABLE);
    return workspace.current.runtime;
  };
  const desktopApi = createDesktopApiHandler(html, {
    getStatus: () => {
      const active = workspace.current;
      return active && {
        ...workspace.location,
        workspaceId: active.runtime.workspaceId,
        directoryOwnership: active.runtime.directoryOwnership,
        mirror: active.runtime.getMirrorStatus(),
      };
    },
    rebuildMirror: async () => running().rebuildMirror(),
    switchMirrorDir: async (name) => running().switchMirrorDir(name),
  }, htmlBlocked);
  const kaoyanApi = createKaoyanApiHandler(kaoyan);

  installWorkbenchProtocol(
    protocol,
    (request) => workspace.fetch(request),
    process.env.WORKBENCH_LOG_API_ORIGIN === "1"
      ? (observation: ApiOriginObservation) => { process.stdout.write(`WORKBENCH_API_ORIGIN:${JSON.stringify(observation)}\n`); }
      : undefined,
    async (request) => {
      if (!workspace.current && new URL(request.url).pathname !== "/api/desktop/workspace/status") {
        return workspace.fetch(request);
      }
      if (!workspace.current || request.method === "GET") return desktopApi(request);
      // 在解析请求体前排队，避免旧窗口的写操作落在切换后的新库。
      return workspace.enqueueCurrent(async () => {
        try {
          return await desktopApi(request);
        } catch (error) {
          const message = "网页登记未保存。" + diagnostics.failure("html-registry", error);
          return Response.json({ error: { code: "WRITE_FAILED", message } }, { status: 500 });
        }
      }, changed);
    },
    (request) => workspace.current
      ? workspace.enqueueCurrent(() => kaoyanApi(request), changed)
      : workspace.fetch(request),
  );
  installLocalHtmlProtocol(
    protocol,
    (id) => workspace.current ? html.get(id) : null,
    (entryId, event) => htmlBlocked.record(entryId, event),
  );
  blockLocalHtmlNetwork(htmlBlocked);
}

async function start(): Promise<void> {
  await bounds.load();
  installProtocols();
  installApplicationMenu(() => windows.reload());
  serveDesktopCalls(createDesktopHandlers({
    userDataDir, workspace, windows, backups, kaoyan, html, assistant, diagnostics, quitting: () => quitting,
  }));
  editor.serve(() => windows.main);
  await workspace.open();
  if (workspace.current) await assistant.resume();
  windows.start();
  app.on("activate", () => windows.reveal());
}

/** 先存完编辑内容，再依次停后台任务、关库、释放目录锁。返回 false 表示用户还有没处理的更改。 */
async function shutDown(): Promise<boolean> {
  await workspace.settled();
  if (!await editor.save()) return false;
  assistant.stop();
  backups.stop();
  try {
    await bounds.flush(windows.main);
    await workspace.close();
  } catch (error) {
    diagnostics.failure("close", error);
  }
  await backups.settled();
  await workspace.release();
  await flushRecoveryLog();
  return true;
}

app.on("window-all-closed", () => {
  app.quit();
});

app.on("before-quit", (event) => {
  if (quitReady) return;
  event.preventDefault();
  if (quitting) return;
  quitting = true;
  // 收尾出错也要退出，否则窗口关不掉。
  void shutDown().catch(() => true).then((done) => {
    quitting = done;
    quitReady = done;
    if (done) app.quit();
  });
});

const isOnlyInstance = app.requestSingleInstanceLock();
if (!isOnlyInstance) {
  quitReady = true;
  app.quit();
} else {
  app.on("second-instance", () => {
    if (quitting) {
      // Electron 会在旧进程退出后启动一个新实例。合并关闭期间的重复双击。
      if (!restartRequested) {
        restartRequested = true;
        app.relaunch();
        void diagnostics.record("restart", "scheduled");
      }
      return;
    }
    windows.reveal();
  });
}

void app.whenReady().then(() => {
  if (isOnlyInstance && !quitting) return workspace.enqueue(start);
}).catch((error) => {
  if (quitting) return;
  const message = diagnostics.failure("startup", error);
  dialog.showErrorBox("工作台启动失败", message + "程序将关闭并释放工作区锁。");
  app.quit();
});
