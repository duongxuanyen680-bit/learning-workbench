/**
 * 原生包在真实 Windows 上的窗口行为：最大化不能盖掉平常的大小；页面卡死后「重新加载」要在原窗口里换出能用的页面。
 * 只在 Windows 上、且 dist-pack/ 里是当前提交的原生包时运行。
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import path from "node:path";
import test from "node:test";
import { setTimeout as sleep } from "node:timers/promises";

import { collectProcessTree, stopProcessTree } from "../../scripts/desktop-session.mjs";
import { NATIVE_DIR, packIsCurrent } from "../../scripts/pack-info.mjs";
import { realTmpdir } from "../../scripts/test-helpers.mjs";
import { until } from "../helpers/wait.mjs";

const program = path.join(NATIVE_DIR, "workbench.exe");
const ORIGIN = "https://workbench.app.localhost/";
const TITLE = "学习工作台";
const DIALOG = "#32770";
// rfd 给三个自定义按钮的编号依次是 1004、1008、1001。
const RELOAD_BUTTON = 1008;
const required = process.env.WORKBENCH_REQUIRE_NATIVE_PACK === "1";

const skip = process.platform !== "win32"
  ? "只在 Windows 上运行"
  : !required && !(existsSync(program) && packIsCurrent(NATIVE_DIR))
    ? "没有当前提交的原生包；运行 npm run pack:native，或设 WORKBENCH_REQUIRE_NATIVE_PACK=1"
    : false;

const PRELUDE = `
$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
Add-Type -TypeDefinition @'
using System;
using System.Collections.Generic;
using System.Runtime.InteropServices;
using System.Text;
public class Win {
  public long handle; public string title; public string cls; public bool zoomed;
  delegate bool Callback(IntPtr h, IntPtr l);
  [DllImport("user32.dll")] static extern bool EnumWindows(Callback f, IntPtr l);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr h, out uint pid);
  [DllImport("user32.dll")] static extern bool IsWindowVisible(IntPtr h);
  [DllImport("user32.dll")] static extern bool IsZoomed(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetWindowTextW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll", CharSet = CharSet.Unicode)] static extern int GetClassNameW(IntPtr h, StringBuilder s, int n);
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int command);
  [DllImport("user32.dll")] public static extern bool MoveWindow(IntPtr h, int x, int y, int width, int height, bool repaint);
  [DllImport("user32.dll")] public static extern bool PostMessageW(IntPtr h, uint message, IntPtr w, IntPtr l);
  [DllImport("user32.dll")] public static extern bool SetProcessDPIAware();
  public static Win[] Of(uint pid) {
    var found = new List<Win>();
    EnumWindows((h, l) => {
      uint owner;
      GetWindowThreadProcessId(h, out owner);
      if (owner == pid && IsWindowVisible(h)) {
        var title = new StringBuilder(256);
        GetWindowTextW(h, title, 256);
        var cls = new StringBuilder(256);
        GetClassNameW(h, cls, 256);
        found.Add(new Win { handle = h.ToInt64(), title = title.ToString(), cls = cls.ToString(), zoomed = IsZoomed(h) });
      }
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
}
'@
[void][Win]::SetProcessDPIAware()
# 输出只用 ASCII，避开控制台代码页。
function Out-Ascii($value) {
  $json = ConvertTo-Json -InputObject $value -Compress -Depth 4
  [regex]::Replace($json, '[^\\x20-\\x7e]', { param($m) '\\u{0:x4}' -f [int][char]$m.Value })
}
`;

function powershell(body) {
  const encoded = Buffer.from(PRELUDE + body, "utf16le").toString("base64");
  const args = ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded];
  const out = execFileSync("powershell.exe", args, { encoding: "utf8", timeout: 90_000 }).trim();
  return out ? JSON.parse(out) : null;
}

const windows = (pid) => [powershell(`Out-Ascii ([Win]::Of(${pid}))`)].flat();
const showWindow = (handle, command) => powershell(`[void][Win]::ShowWindow([IntPtr]${handle}, ${command})`);
const maximize = (handle) => showWindow(handle, 3);
const restore = (handle) => showWindow(handle, 9);
const moveWindow = (handle, width, height) =>
  powershell(`if (-not [Win]::MoveWindow([IntPtr]${handle}, 40, 30, ${width}, ${height}, $true)) { throw 'MoveWindow failed' }`);
const postClose = (handle) =>
  powershell(`if (-not [Win]::PostMessageW([IntPtr]${handle}, 0x10, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'WM_CLOSE failed' }`);

const pressReload = (pid) => powershell(`
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
$seen = @{}
$deadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $deadline) {
  # 只查对话框自己的控件树：从主窗口往下查会走进卡死的网页。
  foreach ($window in [Win]::Of(${pid}) | Where-Object { $_.cls -eq '${DIALOG}' }) {
    $dialog = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$window.handle)
    foreach ($element in $dialog.FindAll([System.Windows.Automation.TreeScope]::Descendants, [System.Windows.Automation.Condition]::TrueCondition)) {
      $name = $element.Current.Name
      $seen[$name] = $true
      # 系统的任务对话框不给按钮提供 Invoke，按编号发 TDM_CLICK_BUTTON。
      if ($name -eq '重新加载') {
        if (-not [Win]::PostMessageW([IntPtr]$window.handle, 0x466, [IntPtr]${RELOAD_BUTTON}, [IntPtr]::Zero)) { throw 'TDM_CLICK_BUTTON failed' }
        Out-Ascii @{ pressed = $true; names = @($seen.Keys) }
        exit 0
      }
    }
  }
  Start-Sleep -Milliseconds 500
}
Out-Ascii @{ pressed = $false; names = @($seen.Keys) }
`);

/** 临时目录里放好用户数据和资料位置，启动时就不会出现首次选择。 */
async function profile() {
  const root = await mkdtemp(path.join(realTmpdir(), "workbench-window-"));
  const userData = path.join(root, "user");
  const dataDir = path.join(root, "data");
  await mkdir(userData);
  await mkdir(dataDir);
  await writeFile(path.join(userData, "desktop-settings.json"), JSON.stringify({ dataDir }));
  return { root, userData };
}

const launch = (userData, env = {}) =>
  spawn(program, [`--user-data-dir=${userData}`], {
    env: { ...process.env, WORKBENCH_DISABLE_EXTERNAL_OPEN: "1", ...env },
    stdio: "inherit",
  });

async function cleanup(child, root) {
  if (child) await stopProcessTree(child, () => collectProcessTree(child.pid));
  await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 });
}

async function mainWindow(child) {
  let seen = [];
  await until(() => {
    assert.equal(child.exitCode, null, "程序提前退出了");
    seen = windows(child.pid);
    return seen.some((window) => window.cls !== DIALOG && window.title === TITLE);
  }, `没有出现标题为「${TITLE}」的主窗口`, 60_000).catch((error) => {
    throw new Error(`${error.message}；现有窗口 ${JSON.stringify(seen)}`, { cause: error });
  });
  return seen.find((window) => window.cls !== DIALOG && window.title === TITLE);
}

const isZoomed = (child, handle) => windows(child.pid).some((window) => window.handle === handle && window.zoomed);

/** 关闭后在限时内以 0 退出。弹出任何对话框都会让进程停住，所以这里同时说明没有对话框。 */
async function closeNormally(child, handle, ms) {
  postClose(handle);
  await until(() => child.exitCode !== null, "程序没有退出", ms).catch((error) => {
    throw new Error(`发出关闭后 ${ms / 1000} 秒内没有退出；现有窗口 ${JSON.stringify(windows(child.pid))}`, { cause: error });
  });
  assert.equal(child.exitCode, 0, "正常关闭的退出码应为 0");
}

/** 等文件变成要的样子；保存有 300 ms 延迟，所以再过一会儿重读，确认没有被后来的写入改掉。 */
async function savedState(userData, what, matches) {
  const file = path.join(userData, "window-state.json");
  let text = "（没有文件）";
  await until(() => {
    text = readFileSync(file, "utf8");
    return matches(JSON.parse(text));
  }, `window-state.json 一直没有变成${what}`).catch((error) => {
    throw new Error(`${error.message}；当前内容 ${text}`, { cause: error });
  });
  await sleep(1500);
  return JSON.parse(readFileSync(file, "utf8"));
}

test("原生包：最大化只改标记，平常的大小和位置保留，重启后仍是最大化", { skip, timeout: 240_000 }, async () => {
  const { root, userData } = await profile();
  let child;
  try {
    child = launch(userData);
    let main = await mainWindow(child);
    await sleep(2000);
    // 没有记录时是 1280x800；改到 CI 的 1024x768 屏幕放得下的大小。文件里是逻辑像素，只会小于等于这里的数。
    moveWindow(main.handle, 860, 640);
    const normal = await savedState(userData, "调整后的平常大小", (state) => !state.maximized && state.width <= 860 && state.height <= 640);
    assert.ok(Number.isFinite(normal.x) && Number.isFinite(normal.y), `应记下位置：${JSON.stringify(normal)}`);
    const maximized = { ...normal, maximized: true };

    maximize(main.handle);
    await until(() => isZoomed(child, main.handle), "窗口没有最大化");
    assert.deepEqual(await savedState(userData, "maximized: true", (state) => state.maximized), maximized, "最大化不应改平常的大小和位置");

    restore(main.handle);
    assert.deepEqual(await savedState(userData, "maximized: false", (state) => !state.maximized), normal, "还原后应和最大化前一样");

    maximize(main.handle);
    await savedState(userData, "maximized: true", (state) => state.maximized);
    await closeNormally(child, main.handle, 30_000);
    assert.deepEqual(await savedState(userData, "maximized: true", (state) => state.maximized), maximized, "关闭时不应改记录");

    child = launch(userData);
    main = await mainWindow(child);
    await until(() => isZoomed(child, main.handle), "重启后窗口不是最大化的");
    await sleep(2000);
    assert.deepEqual(await savedState(userData, "maximized: true", (state) => state.maximized), maximized, "重启后平常的大小和位置应不变");
    await closeNormally(child, main.handle, 30_000);
    assert.deepEqual(await savedState(userData, "maximized: true", (state) => state.maximized), maximized);

    const log = path.join(userData, "workbench-recovery.log");
    assert.ok(!existsSync(log) || !readFileSync(log, "utf8").includes('"status":"failed"'), existsSync(log) ? readFileSync(log, "utf8") : "");
  } finally {
    await cleanup(child, root);
  }
});

async function freePort() {
  const server = createServer();
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address();
  await new Promise((resolve) => server.close(resolve));
  return port;
}

/**
 * CI 的 Windows 账户是管理员，新版 WebView2 不理会提权进程的 WEBVIEW2_* 环境变量，只认 HKLM 策略。
 * 只在一次性的 CI 机器上写注册表，返回撤销函数。
 */
function debugPolicy(args) {
  if (process.env.GITHUB_ACTIONS !== "true") return () => {};
  const key = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";
  const name = path.basename(program);
  execFileSync("reg.exe", ["add", key, "/v", name, "/t", "REG_SZ", "/d", args, "/f"], { stdio: "ignore" });
  return () => execFileSync("reg.exe", ["delete", key, "/v", name, "/f"], { stdio: "ignore" });
}

async function evaluate(target, expression, ms) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`页面 ${ms} ms 内没有回应`)), ms);
      socket.onerror = () => reject(new Error("调试连接出错"));
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression, awaitPromise: true, returnByValue: true } }));
      socket.onmessage = ({ data }) => {
        const message = JSON.parse(data);
        if (message.id !== 1) return;
        const failed = message.error ?? message.result.exceptionDetails;
        if (failed) reject(new Error(JSON.stringify(failed)));
        else resolve(message.result.result.value);
      };
    });
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

/** 在能回应的页面里求值。重建后旧的调试目标可能还挂着，逐个试。 */
async function inPage(port, expression, ms = 2000) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
  const targets = (await response.json()).filter((target) => target.type === "page" && target.url.startsWith(ORIGIN));
  let last = new Error("没有工作台页面的调试目标");
  for (const target of targets) {
    try {
      return await evaluate(target, expression, ms);
    } catch (error) {
      last = error;
    }
  }
  throw last;
}

test("原生包：页面死循环时「重新加载」在原窗口里重建页面，之后能正常关闭", { skip, timeout: 240_000 }, async () => {
  const { root, userData } = await profile();
  const port = await freePort();
  const args = `--remote-debugging-port=${port} --remote-allow-origins=*`;
  let child;
  let undoPolicy = () => {};
  try {
    undoPolicy = debugPolicy(args);
    child = launch(userData, { WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS: args });
    const main = await mainWindow(child);
    moveWindow(main.handle, 900, 650);
    await until(() => inPage(port, "document.readyState === 'complete' && document.body.childElementCount > 0"),
      "连不上页面的调试端口（以管理员身份在 CI 之外运行时，WebView2 会忽略调试参数）", 60_000);

    const id = await inPage(port, `(async () => {
      location.hash = "#/library";
      const response = await fetch("/api/pages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "卡死后重建", icon: null, parentId: null }),
      });
      if (response.status !== 201) throw new Error(response.status + " " + await response.text());
      return (await response.json()).id;
    })()`, 15_000);
    const hash = JSON.stringify(`#/library/${id}`);
    const editorShown = `location.hash === ${hash} && document.querySelector(".bn-editor") !== null`;
    await inPage(port, `location.hash = ${hash}`);
    await until(() => inPage(port, editorShown), "编辑器没有出现", 30_000);
    // 关闭时只有登记过保存回调的编辑器才会被问询。
    await sleep(1500);

    await inPage(port, "window.__beforeHang = true; setTimeout(() => { for (;;); }, 200); true");
    await sleep(1000);
    await assert.rejects(inPage(port, "true"), "页面应已卡死");

    postClose(main.handle);
    const pressed = pressReload(child.pid);
    assert.ok(pressed.pressed, `30 秒内没有按到「重新加载」；对话框里的控件 ${JSON.stringify(pressed.names)}；现有窗口 ${JSON.stringify(windows(child.pid))}`);
    await until(() => windows(child.pid).every((window) => window.cls !== DIALOG), "按下「重新加载」后对话框没有关掉");

    await until(() => inPage(port, `1 + 1 === 2 && window.__beforeHang === undefined && ${editorShown}`),
      "重新加载后没有出现能用的新页面（要求地址不变且编辑器回来）", 45_000);
    assert.equal(child.exitCode, null, "重新加载不应退出程序");
    assert.equal((await mainWindow(child)).handle, main.handle, "应在原来的窗口里重建");

    const width = await inPage(port, "innerWidth");
    moveWindow(main.handle, 640, 600);
    await until(async () => Math.abs(await inPage(port, "innerWidth") - width) > 100, `窗口变窄后页面宽度一直是 ${width} 左右，网页区域没有跟着窗口`);

    await sleep(1500);
    await closeNormally(child, main.handle, 10_000);
  } finally {
    try {
      await cleanup(child, root);
    } finally {
      undoPolicy();
    }
  }
});
