/**
 * 原生包在真实 Windows 上的窗口行为：最大化不能盖掉平常的大小；页面卡死后「重新加载」要在原窗口里换出能用的页面；
 * 下载先问保存位置。
 * 只在 Windows 上、且 dist-pack/ 里是当前提交的原生包时运行。
 */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import os from "node:os";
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
public class Child {
  public long handle; public string cls; public int id; public string text; public bool visible;
}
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
  [DllImport("user32.dll")] static extern bool EnumChildWindows(IntPtr parent, Callback f, IntPtr l);
  [DllImport("user32.dll")] public static extern int GetDlgCtrlID(IntPtr h);
  [DllImport("user32.dll")] public static extern IntPtr GetParent(IntPtr h);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")]
  static extern IntPtr GetText(IntPtr h, uint message, IntPtr size, StringBuilder text, uint flags, uint timeout, out IntPtr result);
  [DllImport("user32.dll", CharSet = CharSet.Unicode, EntryPoint = "SendMessageTimeoutW")]
  public static extern IntPtr SetText(IntPtr h, uint message, IntPtr w, string text, uint flags, uint timeout, out IntPtr result);
  public static Child[] Children(IntPtr parent) {
    var found = new List<Child>();
    EnumChildWindows(parent, (h, l) => {
      var cls = new StringBuilder(256);
      GetClassNameW(h, cls, 256);
      var text = new StringBuilder(1024);
      IntPtr result;
      GetText(h, 0x0D, (IntPtr)1024, text, 2, 1000, out result);
      found.Add(new Child { handle = h.ToInt64(), cls = cls.ToString(), id = GetDlgCtrlID(h), text = text.ToString(), visible = IsWindowVisible(h) });
      return true;
    }, IntPtr.Zero);
    return found.ToArray();
  }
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

const describeDialogs = (pid) => JSON.stringify(powershell(`
Out-Ascii @([Win]::Of(${pid}) | Where-Object { $_.cls -eq '${DIALOG}' } | ForEach-Object { @{ title = $_.title; controls = @([Win]::Children([IntPtr]$_.handle)) } })
`));

/** 等「另存为」对话框的控件出齐。给了 target 就填进文件名框并按「保存」，否则按「取消」。只发窗口消息。 */
const answerSaveDialog = (pid, target) => powershell(`
$target = '${(target ?? "").replaceAll("'", "''")}'
$id = ${target ? 1 : 2}
$stage = '没有标题为「另存为」的对话框'
$controls = @()
$edit = $null
$button = $null
function Fail { Out-Ascii @{ ok = $false; stage = $stage; controls = @($controls); windows = @([Win]::Of(${pid})) }; exit 0 }
$deadline = (Get-Date).AddSeconds(30)
while ((Get-Date) -lt $deadline) {
  $dialog = [Win]::Of(${pid}) | Where-Object { $_.cls -eq '${DIALOG}' -and $_.title -eq '另存为' } | Select-Object -First 1
  if ($dialog) {
    $stage = '对话框里没有填着「导出」的文件名框，或没有要按的按钮'
    $controls = [Win]::Children([IntPtr]$dialog.handle)
    # 地址栏和搜索框里也有 Edit，按现有文字认出文件名框。
    $edit = $controls | Where-Object { $_.cls -eq 'Edit' -and $_.visible -and $_.text.Contains('导出') } | Select-Object -First 1
    $button = $controls | Where-Object { $_.cls -eq 'Button' -and $_.id -eq $id } | Select-Object -First 1
    if ($edit -and $button) { break }
  }
  Start-Sleep -Milliseconds 500
}
if (-not ($edit -and $button)) { Fail }
# 对话框初始化没做完时写进去的文字会被它盖掉。
Start-Sleep -Milliseconds 1000
if ($target) {
  $result = [IntPtr]::Zero
  [void][Win]::SetText([IntPtr]$edit.handle, 0x0C, [IntPtr]::Zero, $target, 2, 5000, [ref]$result)
  $controls = [Win]::Children([IntPtr]$dialog.handle)
  $stage = '文件名框没有收下完整路径'
  if (-not ($controls | Where-Object { $_.handle -eq $edit.handle -and $_.text -eq $target })) { Fail }
  # 对话框自己记着一份文件名，只在收到 CBN_EDITCHANGE 时更新。打字会发这条通知，WM_SETTEXT 不会。
  $combo = [Win]::GetParent([IntPtr]$edit.handle)
  $owner = [Win]::GetParent($combo)
  $stage = '文件名框不在组合框里'
  if ($owner -eq [IntPtr]::Zero) { Fail }
  $change = (5 -shl 16) -bor ([Win]::GetDlgCtrlID($combo) -band 0xffff)
  if (-not [Win]::PostMessageW($owner, 0x111, [IntPtr]$change, $combo)) { throw 'CBN_EDITCHANGE failed' }
  Start-Sleep -Milliseconds 500
}
if (-not [Win]::PostMessageW([IntPtr]$dialog.handle, 0x111, [IntPtr]$id, [IntPtr]$button.handle)) { throw 'WM_COMMAND failed' }
Out-Ascii @{ ok = $true }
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

async function command(target, method, params, ms) {
  const socket = new WebSocket(target.webSocketDebuggerUrl);
  let timer;
  try {
    return await new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error(`页面 ${ms} ms 内没有回应`)), ms);
      socket.onerror = () => reject(new Error("调试连接出错"));
      socket.onopen = () => socket.send(JSON.stringify({ id: 1, method, params }));
      socket.onmessage = ({ data }) => {
        const message = JSON.parse(data);
        if (message.id !== 1) return;
        if (message.error) reject(new Error(JSON.stringify(message.error)));
        else resolve(message.result);
      };
    });
  } finally {
    clearTimeout(timer);
    socket.close();
  }
}

async function evaluate(target, expression, ms) {
  const { result, exceptionDetails } = await command(target, "Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true }, ms);
  if (exceptionDetails) throw new Error(JSON.stringify(exceptionDetails));
  return result.value;
}

async function pageTargets(port) {
  const response = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: AbortSignal.timeout(2000) });
  return (await response.json()).filter((target) => target.type === "page" && target.url.startsWith(ORIGIN));
}

/** 在能回应的页面里求值。重建后旧的调试目标可能还挂着，逐个试。 */
async function inPage(port, expression, ms = 2000) {
  let last = new Error("没有工作台页面的调试目标");
  for (const target of await pageTargets(port)) {
    try {
      return await evaluate(target, expression, ms);
    } catch (error) {
      last = error;
    }
  }
  throw last;
}

/** 带调试端口启动，等页面载好后交给 run；结束时收掉进程、临时目录和策略。 */
async function withDebugPage(run) {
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
    await run({ child, main, port, root });
  } finally {
    try {
      await cleanup(child, root);
    } finally {
      undoPolicy();
    }
  }
}

test("原生包：页面死循环时「重新加载」在原窗口里重建页面，之后能正常关闭", { skip, timeout: 240_000 }, () =>
  withDebugPage(async ({ child, main, port }) => {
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
  }));

/** 用鼠标事件点下载链接：脚本自己连着触发的下载，第二次起会被浏览器拦下。 */
async function clickDownload(port, name, text) {
  await inPage(port, `(() => {
    document.getElementById("test-download")?.remove();
    const link = document.createElement("a");
    link.id = "test-download";
    link.download = ${JSON.stringify(name)};
    link.href = URL.createObjectURL(new Blob([${JSON.stringify(text)}], { type: "text/markdown" }));
    link.textContent = "download";
    link.style.cssText = "position:fixed;left:0;top:0;width:160px;height:80px;z-index:2147483647;background:white";
    document.body.append(link);
    return true;
  })()`);
  const [target] = await pageTargets(port);
  for (const type of ["mousePressed", "mouseReleased"]) {
    await command(target, "Input.dispatchMouseEvent", { type, x: 60, y: 40, button: "left", clickCount: 1 }, 5000);
  }
}

async function dialogClosed(pid) {
  await until(() => windows(pid).every((window) => window.cls !== DIALOG), "对话框没有关掉").catch((error) => {
    throw new Error(`${error.message}；还开着的对话框 ${describeDialogs(pid)}`, { cause: error });
  });
}

/** 用户文件夹里叫「导出…」的文件。文件没去选好的位置时，从这里看它存到了哪里。 */
const exported = () => ["Downloads", "Documents", "Desktop"].flatMap((name) => {
  const folder = path.join(os.homedir(), name);
  return existsSync(folder) ? readdirSync(folder).filter((file) => file.startsWith("导出")).sort().map((file) => `${name}/${file}`) : [];
});

test("原生包：下载先问保存位置，取消不留文件", { skip, timeout: 240_000 }, () =>
  withDebugPage(async ({ child, main, port, root }) => {
    const text = "# 导出内容\n先问保存到哪里。\n";
    const folder = path.join(root, "另存到这里");
    const saved = path.join(folder, "记录.md");
    await mkdir(folder);
    const before = exported();

    const ask = async (target) => {
      await clickDownload(port, "导出.md", text);
      const answer = answerSaveDialog(child.pid, target);
      assert.ok(answer.ok, `没能操作「另存为」对话框：${JSON.stringify(answer)}`);
      await dialogClosed(child.pid);
    };

    await ask(saved);
    let content = "（没有文件）";
    await until(() => (content = readFileSync(saved, "utf8")) === text, "保存的文件没有出现或内容不对").catch((error) => {
      throw new Error(`${error.message}；文件内容 ${JSON.stringify(content)}；目录里有 ${JSON.stringify(readdirSync(folder))}；用户文件夹里有 ${JSON.stringify(exported())}；对话框 ${describeDialogs(child.pid)}`, { cause: error });
    });

    await ask(null);
    await sleep(1500);
    assert.deepEqual(readdirSync(folder), ["记录.md"], "取消后目录里不应多出文件");
    assert.equal(readFileSync(saved, "utf8"), text);
    assert.equal(await inPage(port, "1 + 1"), 2, "取消后页面应照常回应");
    assert.deepEqual(exported(), before, "用户文件夹里不应出现建议的文件名");

    await closeNormally(child, main.handle, 30_000);
  }));
