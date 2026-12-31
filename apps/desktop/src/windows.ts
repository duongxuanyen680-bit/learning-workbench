import { app, BrowserWindow, nativeTheme, screen, type BrowserWindowConstructorOptions } from "electron";
import type { EditorHandshake } from "./editor-handshake";
import { watchWindow } from "./window-health";
import type { WindowStateKeeper } from "./window-state";
import { WORKBENCH_ENTRY_URL } from "./workbench-protocol";

interface WindowsHost {
  preloadPath: string;
  editor: EditorHandshake;
  bounds: WindowStateKeeper;
  /** 窗口能显示什么：正常打开、需要恢复，或还没启动完。 */
  mode(): "ready" | "recovery" | null;
  quitting(): boolean;
  /** 退出流程已经走完，主窗口可以直接关。 */
  quitReady(): boolean;
  guard(win: BrowserWindow): void;
  report: Parameters<typeof watchWindow>[1]["report"];
  /** 排队执行，和更换工作区互斥。 */
  enqueue(task: () => Promise<void>): Promise<void>;
}

/** 主窗口和恢复窗口。同一时刻只有一个在用，显示哪个由启动状态决定。 */
export class Windows {
  private mainWindow: BrowserWindow | null = null;
  private recoveryWindow: BrowserWindow | null = null;
  private started = false;

  constructor(private readonly host: WindowsHost) {}

  get main(): BrowserWindow | null {
    return this.mainWindow !== null && !this.mainWindow.isDestroyed() ? this.mainWindow : null;
  }

  /** 启动完成后第一次显示窗口。在此之前 `reveal` 不做任何事。 */
  start(): void {
    this.started = true;
    this.reveal();
  }

  /** 唤回窗口：最小化则还原，再显示并聚焦；窗口已关闭则重建。 */
  reveal(): void {
    if (this.host.quitting()) return;
    const win = this.shown;
    if (win !== null) {
      if (win.isMinimized()) {
        win.restore();
      }
      win.show();
      win.focus();
      return;
    }
    if (!this.started) return;
    if (this.host.mode() === "ready") this.openMain();
    else if (this.host.mode() === "recovery") this.openRecovery();
  }

  /** 工作区重新可用，从恢复窗口回到主窗口。 */
  leaveRecovery(): void {
    if (this.host.quitting()) return;
    const recovery = this.recoveryWindow;
    this.openMain();
    if (recovery !== null && !recovery.isDestroyed()) recovery.close();
  }

  /** 工作区打不开了，换成恢复窗口。 */
  enterRecovery(): void {
    if (this.host.quitting()) return;
    this.openRecovery();
    this.mainWindow?.close();
  }

  /** 主窗口还能接收消息时发一条通知。 */
  notify(channel: string): void {
    const contents = this.main?.webContents;
    if (contents && !contents.isDestroyed() && !contents.isCrashed()) contents.send(channel);
  }

  /** 先保存再重新载入，用户的更改没处理完就不动。 */
  reload(): void {
    if (this.host.quitting()) return;
    void this.host.enqueue(async () => {
      if (await this.host.editor.save()) this.shown?.webContents.reload();
    });
  }

  private get shown(): BrowserWindow | null {
    const win = this.main ?? this.recoveryWindow;
    return win !== null && !win.isDestroyed() ? win : null;
  }

  private open(options: BrowserWindowConstructorOptions): BrowserWindow {
    const win = new BrowserWindow({
      ...options,
      autoHideMenuBar: process.platform === "win32",
      show: true,
      // 页面画出来之前窗口先是这个颜色，深色模式下打开时不闪白。值与 apps/web/src/ui/tokens.css 的 --page 一致。
      backgroundColor: nativeTheme.shouldUseDarkColors ? "#161617" : "#ffffff",
      webPreferences: {
        preload: this.host.preloadPath,
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        webSecurity: true,
      },
    });
    watchWindow(win, { quitting: this.host.quitting, quit: () => app.quit(), report: this.host.report });
    this.host.guard(win);
    return win;
  }

  private openRecovery(): void {
    const win = this.open({ width: 720, height: 580, title: "恢复工作区" });
    this.recoveryWindow = win;
    win.on("closed", () => {
      if (this.recoveryWindow === win) this.recoveryWindow = null;
    });
    void win.loadURL(`${WORKBENCH_ENTRY_URL}#/recovery`).catch(() => undefined);
  }

  private openMain(): void {
    const { maximized, ...bounds } = this.host.bounds.bounds(screen.getAllDisplays().map((display) => display.workArea));
    const win = this.open(bounds);
    if (maximized) {
      win.maximize();
    }
    this.host.bounds.track(win);
    win.on("close", (event) => {
      if (this.host.quitReady() || this.host.mode() !== "ready") return;
      event.preventDefault();
      if (!this.host.quitting()) app.quit();
    });
    win.webContents.on("before-input-event", (event, input) => {
      if (input.type === "keyDown" && (input.key === "F5" || ((input.control || input.meta) && input.key.toLowerCase() === "r"))) {
        event.preventDefault();
        this.reload();
      }
    });
    win.webContents.on("will-prevent-unload", () => this.reload());
    this.host.editor.watch(win);
    win.on("closed", () => {
      if (this.mainWindow === win) {
        this.mainWindow = null;
      }
    });
    void win.loadURL(WORKBENCH_ENTRY_URL).catch(() => undefined);
    this.mainWindow = win;
  }
}
