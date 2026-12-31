import { DESKTOP_CHANNELS } from "@workbench/desktop-contract";
import { ipcMain, type BrowserWindow } from "electron";
import { randomUUID } from "node:crypto";
import { isTrustedSender } from "./desktop-ipc";

const SAVE_TIMEOUT_MS = 30_000;

/** 离开页面前请编辑器先保存。页面准备好后自己登记，换页、崩溃或关窗后作废。 */
export class EditorHandshake {
  private editor: BrowserWindow | null = null;
  private pending: { nonce: string; finish: (ok: boolean) => void } | null = null;

  /** 其他窗口发来的消息直接忽略。 */
  serve(mainWindow: () => BrowserWindow | null): void {
    ipcMain.handle(DESKTOP_CHANNELS.saveReady, (event) => {
      const win = mainWindow();
      if (isTrustedSender(event) && event.sender === win?.webContents) this.editor = win;
    });
    ipcMain.handle(DESKTOP_CHANNELS.saveResult, (event, nonce, ok) => {
      if (isTrustedSender(event) && event.sender === this.editor?.webContents && nonce === this.pending?.nonce) {
        this.pending?.finish(ok === true);
      }
    });
  }

  /** 被拦下或取消的跳转也会触发 did-start-navigation，所以等新页面真正换上（did-navigate）才算作废。 */
  watch(win: BrowserWindow): void {
    const forget = () => {
      if (this.editor !== win) return;
      this.editor = null;
      this.pending?.finish(false);
    };
    win.webContents.on("did-navigate", forget);
    win.webContents.on("render-process-gone", forget);
    win.on("closed", forget);
  }

  /** false 表示没保存成，调用方不能离开。没有编辑器时直接算成功。同一时刻只能有一个请求，由调用方排队。 */
  save(): Promise<boolean> {
    const win = this.editor;
    if (!win || win.isDestroyed() || win.webContents.isCrashed()) return Promise.resolve(true);
    const nonce = randomUUID();
    return new Promise((resolve) => {
      const finish = (ok: boolean) => {
        if (this.pending?.nonce !== nonce) return;
        clearTimeout(timer);
        this.pending = null;
        if (!ok) this.resume();
        resolve(ok);
      };
      const timer = setTimeout(() => finish(false), SAVE_TIMEOUT_MS);
      this.pending = { nonce, finish };
      try {
        win.webContents.send(DESKTOP_CHANNELS.save, nonce);
      } catch {
        finish(false);
      }
    });
  }

  /** 没有离开成，让编辑器继续接受输入。 */
  resume(): void {
    if (this.editor && !this.editor.isDestroyed()) this.editor.webContents.send(DESKTOP_CHANNELS.resume);
  }
}
