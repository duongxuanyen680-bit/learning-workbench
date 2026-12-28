import { randomUUID } from "node:crypto";
import { dialog, type BrowserWindow } from "electron";

type Fault = "UNRESPONSIVE" | "LOAD_FAILED" | "CRASH";
type Action = "failed" | "waiting" | "reloading" | "recovered" | "closing";

/** 恢复提示运行在主进程，渲染进程卡住或已退出时仍可选择重载或退出。 */
export function watchWindow(
  win: BrowserWindow,
  options: {
    quitting: () => boolean;
    quit: () => void;
    report: (action: Action, operationId: string, code: Fault) => void;
  },
): void {
  let active: { code: Fault; id: string } | null = null;
  let prompting = false;
  const available = () => !win.isDestroyed() && !options.quitting();

  function recovered(): void {
    if (!active) return;
    options.report("recovered", active.id, active.code);
    active = null;
  }

  async function prompt(): Promise<void> {
    if (prompting || !available()) return;
    prompting = true;
    try {
      while (active && available()) {
        const fault = active;
        const hung = fault.code === "UNRESPONSIVE";
        const { response } = await dialog.showMessageBox(win, {
          type: "warning",
          title: "学习工作台",
          message: hung ? "工作台长时间没有响应" : fault.code === "CRASH" ? "工作台界面意外退出" : "工作台界面加载失败",
          detail: "重新加载或退出可能丢失尚未保存的输入。已保存的数据可在重新打开后查看。",
          buttons: hung ? ["继续等待", "重新加载", "退出"] : ["重新加载", "退出"],
          defaultId: 0, cancelId: hung ? 0 : 1,
        });
        if (!available()) return;
        // 弹窗期间可能已恢复或崩溃，不能把旧选择套用到新的故障。
        if (fault !== active) continue;
        if (hung && response === 0) {
          options.report("waiting", fault.id, fault.code);
          return;
        }
        if (response === (hung ? 1 : 0)) {
          options.report("reloading", fault.id, fault.code);
          win.webContents.reload();
        } else {
          options.report("closing", fault.id, fault.code);
          options.quit();
          if (!win.isDestroyed()) win.destroy();
        }
        return;
      }
    } catch {
      if (available()) {
        dialog.showErrorBox("工作台界面不可用", "请重新启动工作台。尚未保存的输入可能丢失。");
        options.quit();
      }
    } finally {
      prompting = false;
    }
  }

  function fault(code: Fault): void {
    if (!available() || (code === "UNRESPONSIVE" && active && active.code !== code)) return;
    if (!active || active.code !== code) {
      active = { code, id: randomUUID() };
      options.report("failed", active.id, code);
    }
    void prompt();
  }

  win.on("unresponsive", () => fault("UNRESPONSIVE"));
  win.on("responsive", () => { if (active?.code === "UNRESPONSIVE") recovered(); });
  win.webContents.on("render-process-gone", () => fault("CRASH"));
  win.webContents.on("did-fail-load", (_event, errorCode, _description, _url, mainFrame) => {
    if (mainFrame && errorCode !== -3) fault("LOAD_FAILED"); // ERR_ABORTED 正常导航取消
  });
  win.webContents.on("did-finish-load", recovered);
}
