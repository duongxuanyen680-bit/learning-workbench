/** 在 Windows 上启动 Rust 版的开发构建，用 Playwright 操作它的窗口。 */
import { spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";
import { collectProcessTree, listProcesses, stopProcessTree } from "../../scripts/desktop-session.mjs";
import { root } from "../../scripts/repo.mjs";
import { realTmpdir } from "../../scripts/test-helpers.mjs";
import { until } from "./wait.mjs";
import { debugPolicy, DIALOG, postClose, powershell, windows } from "./windows-desktop.mjs";

export const nativeProgram = path.join(root, "rust", "target", "debug", process.platform === "win32" ? "learning-workbench.exe" : "learning-workbench");

// 端口由浏览器自己挑，几个窗口可以同时开。
const DEBUG_ARGS = "--remote-debugging-port=0 --remote-allow-origins=*";

// 同一个浏览器进程里的窗口要用同样的参数，所以有程序开着就不能撤销，否则恢复页打不开主窗口。
let running = 0;
let undoPolicy;
function keepPolicy() {
  if (running++ === 0) undoPolicy = debugPolicy(nativeProgram, DEBUG_ARGS);
  let kept = true;
  return () => {
    if (kept && --running === 0) undoPolicy();
    kept = false;
  };
}

/** 还在用这个数据目录的浏览器进程。按目录找，不按进程号，进程号会被系统重新分配。 */
const browsersOf = (userDataDir) =>
  listProcesses(path.join(path.basename(path.dirname(userDataDir)), path.basename(userDataDir), "webview")).filter((item) => /msedgewebview2/i.test(item.line));

export async function launchNative({ userDataDir: given, env = {} } = {}) {
  if (process.platform !== "win32") throw new Error("Rust 版的窗口流程只能在 Windows 上测");
  if (!existsSync(nativeProgram)) throw new Error(`没有 ${nativeProgram}。先在 rust/ 里运行 cargo build -p workbench-app`);
  const userDataDir = given ?? await mkdtemp(path.join(realTmpdir(), "workbench-native-"));
  const desk = await mkdtemp(path.join(realTmpdir(), "workbench-desk-"));
  const portFile = path.join(userDataDir, "webview", "EBWebView", "DevToolsActivePort");
  // 上次留下的端口已经没用了。
  await rm(portFile, { force: true });

  const dropPolicy = keepPolicy();
  const child = spawn(nativeProgram, [`--user-data-dir=${userDataDir}`], {
    env: { WORKBENCH_DISABLE_EXTERNAL_OPEN: "1", ...process.env, ...env, WORKBENCH_TEST_DESK: desk, WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: DEBUG_ARGS },
    stdio: ["ignore", "inherit", "inherit"],
  });
  const exited = () => child.exitCode !== null || child.signalCode !== null;
  const kill = () => stopProcessTree(child, () => collectProcessTree(child.pid));
  const discard = () => rm(desk, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });

  let browser;
  let page;
  try {
    await until(() => {
      if (exited()) throw new Error(`程序提前退出，退出码 ${child.exitCode}`);
      return readFileSync(portFile, "utf8").includes("\n");
    }, "页面没有打开调试端口（在 CI 之外以管理员身份运行时，WebView2 会忽略调试参数）", 60_000);
    const [port, address] = readFileSync(portFile, "utf8").split("\n");
    browser = await chromium.connectOverCDP(`ws://127.0.0.1:${port.trim()}${address.trim()}`);
    const [context] = browser.contexts();
    const loaded = () => context.pages().find((item) => item.url() !== "about:blank");
    await until(loaded, "没有出现工作台页面");
    page = loaded();
    await page.waitForLoadState("domcontentloaded");
  } catch (error) {
    await kill();
    await discard();
    dropPolicy();
    throw error;
  }

  const context = page.context();
  const write = (name, text) => writeFile(path.join(desk, name), text);
  const mainWindow = () => windows(child.pid).find((window) => window.cls !== DIALOG);
  let closed = false;
  const session = {
    page,
    userDataDir,
    pid: child.pid,
    exited,
    kill,
    picks: (...paths) => write("picks", paths.map((item) => `${item ?? ""}\n`).join("")),
    confirms: (text) => (text === null ? rm(path.join(desk, "confirm"), { force: true }) : write("confirm", text)),
    opened() {
      const file = path.join(desk, "opened");
      return existsSync(file) ? readFileSync(file, "utf8").split("\n").filter(Boolean) : [];
    },
    readClipboard: () => powershell("Out-Ascii ([string](Get-Clipboard -Raw))"),
    writeClipboard: (text) => powershell(`Set-Clipboard -Value '${text.replaceAll("'", "''")}'`),
    windowCount: () => context.pages().length,
    nextPage: () => context.waitForEvent("page", { timeout: 15000 }),
    /** 相当于点关闭按钮，不等退出。 */
    async requestClose() {
      postClose(mainWindow().handle);
    },
    /** 正常关闭并等浏览器进程放开文件。关不掉就结束进程并报错。 */
    async close() {
      if (closed) return;
      closed = true;
      try {
        if (!exited()) {
          await session.requestClose();
          await until(exited, "发出关闭后程序没有退出", 20_000).catch((error) => {
            throw new Error(`${error.message}；现有窗口 ${JSON.stringify(windows(child.pid))}`, { cause: error });
          });
        }
        // 浏览器进程比程序晚退出，期间还占着数据目录里的文件。
        await until(() => browsersOf(userDataDir).length === 0, "程序退出后浏览器进程还在", 15_000).catch((error) => {
          throw new Error(`${error.message}：${JSON.stringify(browsersOf(userDataDir))}`, { cause: error });
        });
      } finally {
        await kill();
        dropPolicy();
        await browser.close().catch(() => undefined);
        await discard();
        if (!given) await rm(userDataDir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
      }
    },
  };
  return session;
}
