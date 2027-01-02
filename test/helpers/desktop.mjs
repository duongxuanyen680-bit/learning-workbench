/**
 * 启动桌面版，给两个版本同一套操作。`WORKBENCH_DESKTOP=native` 时测 Rust 版，否则测 Electron 版。
 */
import { collectProcessTree, desktopLaunch, launchDesktopSession, probeProductListeningPorts, stopProcessTree } from "../../scripts/desktop-session.mjs";
import { launchNative, nativeProgram } from "./native-session.mjs";

export const NATIVE = process.env.WORKBENCH_DESKTOP === "native";

/** 只适用于 Electron 版的用例写 `{ skip: ELECTRON_ONLY }`。 */
export const ELECTRON_ONLY = NATIVE && "检查的是 Electron 版自己的代码";

/** 工作台页面的来源。笔记里保存的链接在两个版本里都是 workbench://app。 */
export const ORIGIN = NATIVE ? "https://workbench.app.localhost" : "workbench://app";

/** 展台里一个登记项的网页地址。 */
export const standUrl = (id, rest = "") => (NATIVE ? `https://local-html.${id}.stand.localhost/${rest}` : `local-html://${id}/${rest}`);

async function launchElectron(options) {
  const session = await launchDesktopSession(options);
  const { app } = session;
  const child = app.process();
  await app.evaluate(({ dialog, shell }) => {
    const desk = { picks: [], confirm: null, opened: [] };
    globalThis.__desk = desk;
    dialog.showOpenDialog = async () => {
      const next = desk.picks.shift() ?? null;
      return next === null ? { canceled: true, filePaths: [] } : { canceled: false, filePaths: [next] };
    };
    // 三个按钮的是「没有响应」提示，第一个是继续等待。
    dialog.showMessageBox = async (_window, { buttons, detail = "" }) => ({
      response: buttons.length > 2 || (desk.confirm !== null && detail.includes(desk.confirm)) ? 0 : 1,
    });
    shell.openExternal = async (url) => { desk.opened.push(url); };
    shell.showItemInFolder = (file) => { desk.opened.push(file); };
  });
  return {
    ...session,
    pid: await app.evaluate(() => process.pid),
    exited: () => child.exitCode !== null || child.signalCode !== null,
    async kill() {
      // Windows 上 Playwright 经 cmd.exe 启动，只结束它会留下占着数据目录的程序。
      if (process.platform === "win32") await stopProcessTree(child, () => collectProcessTree(child.pid));
      else child.kill("SIGKILL");
    },
    picks: (...paths) => app.evaluate((_electron, next) => { globalThis.__desk.picks = next; }, paths),
    confirms: (text) => app.evaluate((_electron, next) => { globalThis.__desk.confirm = next; }, text),
    opened: () => app.evaluate(() => globalThis.__desk.opened),
    readClipboard: () => app.evaluate(({ clipboard }) => clipboard.readText()),
    writeClipboard: (text) => app.evaluate(({ clipboard }, value) => clipboard.writeText(value), text),
    windowCount: () => app.windows().length,
    nextPage: () => app.waitForEvent("window", { timeout: 15000 }),
    requestClose: () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close()),
  };
}

/**
 * 返回的会话：
 * - `page`：第一个窗口的页面；`nextPage()` 等下一个窗口；`windowCount()` 现有窗口数。
 * - `picks(...paths)`：接下来几次选择框依次选中的路径，null 或用完了都算取消。
 * - `confirms(text)`：确认框的说明里有这段文字才同意。一开始和 null 都是拒绝。
 * - `opened()`：交给其他程序打开或在文件管理器里显示的网址和文件。
 * - `readClipboard()`、`writeClipboard(text)`。
 * - `requestClose()` 点关闭但不等；`close()` 关闭并等退出；`kill()` 强行结束；`exited()`；`pid`。
 */
export const launchDesktop = (options) => (NATIVE ? launchNative(options) : launchElectron(options));

/** 不经 Playwright 直接启动时用的命令。 */
export const desktopCommand = (userDataDir) =>
  (NATIVE ? { command: nativeProgram, args: [`--user-data-dir=${userDataDir}`] } : desktopLaunch(userDataDir));

/** 照平常的样子启动一次，列出它的进程和在监听的端口。 */
export const probeListening = () => probeProductListeningPorts(NATIVE ? { executablePath: nativeProgram } : {});
