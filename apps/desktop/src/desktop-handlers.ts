import type { PickDataDirResult, PickPathResult, SaveKaoyanConfigResult } from "@workbench/desktop-contract";
import { isRecord } from "@workbench/domain";
import { BrowserWindow, shell, type IpcMainInvokeEvent, type OpenDialogOptions } from "electron";
import { access, mkdir } from "node:fs/promises";
import type { createAssistant } from "./assistant";
import type { BackupService } from "./backup-service";
import { validateDataDir } from "./data-dir";
import { openDialog, type DesktopHandlers } from "./desktop-ipc";
import type { Diagnostics } from "./diagnostics";
import type { HtmlRegistryStore } from "./html-registry";
import type { KaoyanService } from "./kaoyan-api";
import { KaoyanBridge } from "./kaoyan-bridge";
import { validateKaoyanConfig } from "./kaoyan-config";
import { readRecentRecoveryLog, recoveryLogPath } from "./recovery-log";
import type { Windows } from "./windows";
import { WORKBENCH_ENTRY_URL } from "./workbench-protocol";
import { UNAVAILABLE, type Workspace } from "./workspace";

function unavailable(): never {
  throw new Error(UNAVAILABLE);
}

async function pickPath(event: IpcMainInvokeEvent, options: OpenDialogOptions): Promise<PickPathResult> {
  const [path] = await openDialog(event, options);
  return path === undefined ? { status: "cancelled" } : { status: "picked", path };
}

/** 页面能调用的全部桌面能力。这里只管选择框、参数校验和窗口，工作区怎么更换由 `Workspace` 决定。 */
export function createDesktopHandlers({
  userDataDir, workspace, windows, backups, kaoyan, html, assistant, diagnostics, quitting,
}: {
  userDataDir: string;
  workspace: Workspace;
  windows: Windows;
  backups: BackupService;
  kaoyan: KaoyanService;
  html: HtmlRegistryStore;
  assistant: ReturnType<typeof createAssistant>;
  diagnostics: Diagnostics;
  quitting: () => boolean;
}): DesktopHandlers {
  async function pickDirectory(event: IpcMainInvokeEvent, title: string, create: boolean): Promise<string | null> {
    const [path] = await openDialog(event, { title, properties: create ? ["openDirectory", "createDirectory"] : ["openDirectory"] });
    return quitting() ? null : path ?? null;
  }

  /** 快速设置和 Agent 授权只能从主窗口发起，恢复窗口不行。 */
  function requireMainWindow(event: IpcMainInvokeEvent): void {
    if (event.sender !== windows.main?.webContents) throw new Error("Forbidden sender");
  }

  async function openInstead(dataDir: string, options?: { existing?: boolean }): Promise<PickDataDirResult> {
    const result = await workspace.openInstead(dataDir, options);
    if (result.status === "switched") windows.leaveRecovery();
    return result;
  }

  async function pickInstead(event: IpcMainInvokeEvent, create: boolean): Promise<PickDataDirResult> {
    if (workspace.startup?.mode !== "recovery") {
      return { status: "rejected", message: "当前不在恢复模式" };
    }
    const [chosen] = await openDialog(event, { properties: create ? ["openDirectory", "createDirectory"] : ["openDirectory"] });
    if (chosen === undefined || quitting()) {
      return { status: "cancelled" };
    }
    const valid = await validateDataDir(chosen);
    if (valid === null) {
      return { status: "rejected", message: "所选位置不是可用的目录" };
    }
    return openInstead(valid, { existing: !create });
  }

  /** 换好后让发起的窗口从头载入，页面里不留旧工作区的内容。 */
  async function switchTo(dataDir: string, sender: BrowserWindow | null, options?: { migrate?: boolean }) {
    const moved = await workspace.switchTo(dataDir, options);
    if (moved && sender !== null && !sender.isDestroyed()) {
      void sender.loadURL(WORKBENCH_ENTRY_URL).catch(() => undefined);
    }
    return workspace.location;
  }

  return {
    quickSetup(event) {
      requireMainWindow(event);
      return assistant.setup();
    },
    agentAccess(event, action) {
      requireMainWindow(event);
      return workspace.enqueueCurrent(() => assistant.access(action), unavailable);
    },
    async readDiagnostics() {
      return (await readRecentRecoveryLog(userDataDir)).lines;
    },

    async getStartupState() {
      await workspace.settled();
      const state = workspace.startup;
      if (state?.mode !== "recovery") return state;
      const { lines } = await readRecentRecoveryLog(userDataDir);
      return { ...state, recentLogLines: lines };
    },
    recoveryRetry: () => workspace.enqueue(async () => {
      if (workspace.startup?.mode === "ready") {
        return { status: "ready", state: workspace.startup };
      }
      const state = await workspace.open();
      if (state.mode === "ready") windows.leaveRecovery();
      return { status: state.mode, state };
    }),
    recoveryRelocate: (event) => workspace.enqueue(() => pickInstead(event, false)),
    recoveryCreateNew(event, options) {
      if (!isRecord(options) || options.confirmed !== true) {
        return { status: "rejected", message: "请先确认创建或切换新目录" };
      }
      return workspace.enqueue(() => pickInstead(event, true));
    },
    async recoveryOpenLogDir() {
      await mkdir(userDataDir, { recursive: true });
      const logPath = recoveryLogPath(userDataDir);
      const target = await access(logPath).then(() => logPath, () => userDataDir);
      shell.showItemInFolder(target);
      return { ok: true, logPath };
    },

    getBackupStatus: () => backups.status(),
    createBackup: () => backups.create("manual"),
    async pickBackupDir(event) {
      const chosen = await pickDirectory(event, "选择备份位置", true);
      return chosen === null ? { status: "cancelled" } : backups.setRoot(chosen);
    },
    async openBackupDir() {
      const message = await shell.openPath(await backups.root());
      return message ? { status: "rejected", message: "备份位置还不存在或暂时无法打开" } : { status: "done" };
    },
    async restoreBackup(event, id) {
      const source = id === null
        ? await pickDirectory(event, "选择一份备份（包含 manifest.json 的文件夹）", false)
        : await backups.findBackup(id);
      if (source === null) return id === null ? { status: "cancelled" } : { status: "rejected", message: "这份备份已不存在" };
      const target = await pickDirectory(event, "选择用于恢复的空文件夹", true);
      return target === null ? { status: "cancelled" } : backups.restore(source, target);
    },
    openRestored: (event) => workspace.enqueue(async () => {
      const target = await backups.restoredDir();
      const valid = target === null ? null : await validateDataDir(target);
      if (valid === null) return { status: "rejected", message: "恢复目录已不可用" };
      if (workspace.startup?.mode === "recovery") return openInstead(valid);
      try {
        const { dataDir } = await switchTo(valid, BrowserWindow.fromWebContents(event.sender));
        return { status: "switched", dataDir };
      } catch (error) {
        return { status: "rejected", message: error instanceof Error ? error.message : "没能打开恢复目录" };
      }
    }),
    confirmRestoredExternal(_event, kind, enable) {
      if ((kind !== "html" && kind !== "kaoyan") || typeof enable !== "boolean") {
        return { status: "rejected", message: "无效的外部资料设置" };
      }
      return backups.confirmExternal(kind, enable);
    },

    getDataDir: () => workspace.location,
    confirmDefaultDataDir(event) {
      const sender = BrowserWindow.fromWebContents(event.sender);
      return workspace.enqueue(() => switchTo(userDataDir, sender));
    },
    async pickDataDir(event, options) {
      const migrate = isRecord(options) && options.migrate === true;
      const sender = BrowserWindow.fromWebContents(event.sender);
      const [chosen] = await openDialog(event, { properties: ["openDirectory", "createDirectory"] });
      if (chosen === undefined) {
        return { status: "cancelled" };
      }
      const valid = await validateDataDir(chosen);
      if (valid === null) {
        return { status: "rejected", message: "所选位置不是可用的目录" };
      }
      try {
        const { dataDir } = await workspace.enqueue(() => switchTo(valid, sender, { migrate }));
        return { status: "switched", dataDir };
      } catch (error) {
        const message = error instanceof Error && error.message.trim() !== ""
          ? error.message
          : migrate
            ? "没能迁移数据目录"
            : "没能更换数据目录";
        return { status: "rejected", message };
      }
    },

    pickHtmlFile: (event) => pickPath(event, {
      properties: ["openFile"],
      filters: [{ name: "HTML 文件", extensions: ["html", "htm"] }],
    }),
    async pickHtmlAssetFiles(event) {
      const paths = await openDialog(event, { properties: ["openFile", "multiSelections"] });
      return paths.length === 0 ? { status: "cancelled" } : { status: "picked", paths };
    },
    pickHtmlDirectory: (event) => pickPath(event, { properties: ["openDirectory"] }),
    revealHtmlEntry(_event, id) {
      const entry = typeof id === "string" && id.trim() !== "" ? html.get(id) : null;
      if (entry === null) {
        return { status: "not-found" };
      }
      shell.showItemInFolder(entry.path);
      return { status: "revealed", path: entry.path };
    },

    pickKaoyanProfile: (event) => pickPath(event, {
      properties: ["openFile"],
      filters: [{ name: "profile.json", extensions: ["json"] }],
    }),
    pickKaoyanSkillsRoot: (event) => pickPath(event, { properties: ["openDirectory"] }),
    pickKaoyanPython: (event) => pickPath(event, {
      properties: ["openFile"],
      ...(process.platform === "win32"
        ? { filters: [{ name: "Python", extensions: ["exe"] }, { name: "All Files", extensions: ["*"] }] }
        : {}),
    }),
    getKaoyanConfig: () => kaoyan.config.state,
    previewKaoyanConfig: (_event, input) => workspace.enqueue(async () => {
      if (!workspace.current) return { message: UNAVAILABLE };
      const valid = await validateKaoyanConfig(input);
      if ("message" in valid) return valid;
      const preview = new KaoyanBridge();
      try {
        const result = await preview.request("inspect", valid.config);
        return result.state === "ok" ? { paths: result.workspace.paths } : { message: result.message };
      } finally {
        await preview.close();
      }
    }),
    // 保存即用户确认：校验通过后写入当前数据目录，并结束旧桥，下次请求按新配置启动。
    saveKaoyanConfig: (_event, input) => workspace.enqueueCurrent<SaveKaoyanConfigResult>(async () => {
      const saved = await kaoyan.saveConfig(input).catch((error) => ({
        ok: false as const, message: "考研配置未保存。" + diagnostics.failure("kaoyan-config", error),
      }));
      return saved.ok ? { status: "saved", config: saved.config } : { status: "rejected", message: saved.message };
    }, () => ({ status: "rejected", message: UNAVAILABLE })),
    clearKaoyanConfig: () => workspace.enqueueCurrent(async () => {
      await kaoyan.clearConfig().catch((error) => {
        throw new Error("未清除考研配置。" + diagnostics.failure("kaoyan-config", error));
      });
      return { status: "cleared" };
    }, unavailable),
  };
}
