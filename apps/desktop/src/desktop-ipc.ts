import { DESKTOP_CALLS, callChannel, type DesktopCallName, type DesktopCalls } from "@workbench/desktop-contract";
import { BrowserWindow, dialog, ipcMain, type IpcMainInvokeEvent, type OpenDialogOptions } from "electron";

/** 每个调用的主进程实现。页面传来的参数一律按 unknown 接收，由实现自己校验。 */
export type DesktopHandlers = {
  [Name in DesktopCallName]: (
    event: IpcMainInvokeEvent,
    ...args: unknown[]
  ) => ReturnType<DesktopCalls[Name]> | Awaited<ReturnType<DesktopCalls[Name]>>;
};

/** 只接受工作台自己的顶层页面，展台里的本地网页和子框架一律拒绝。 */
export function isTrustedSender(event: IpcMainInvokeEvent): boolean {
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

/** 登记全部调用。来源检查只在这里做一次，实现不需要也不能绕过。 */
export function serveDesktopCalls(handlers: DesktopHandlers): void {
  for (const name of DESKTOP_CALLS) {
    ipcMain.handle(callChannel(name), (event, ...args: unknown[]) => {
      if (!isTrustedSender(event)) throw new Error("Forbidden sender");
      return handlers[name](event, ...args);
    });
  }
}

/** 在发起调用的窗口上打开选择框。取消时返回空数组。 */
export async function openDialog(event: IpcMainInvokeEvent, options: OpenDialogOptions): Promise<string[]> {
  const sender = BrowserWindow.fromWebContents(event.sender);
  const picked = sender === null ? await dialog.showOpenDialog(options) : await dialog.showOpenDialog(sender, options);
  return picked.canceled ? [] : picked.filePaths;
}
