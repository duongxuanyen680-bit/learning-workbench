/** 在 Windows 上查看和操作其他程序的窗口。 */
import { execFileSync } from "node:child_process";
import path from "node:path";

/** 系统对话框的窗口类名。 */
export const DIALOG = "#32770";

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

/** 运行一段 PowerShell，返回它用 Out-Ascii 写出的值。 */
export function powershell(body) {
  const encoded = Buffer.from(PRELUDE + body, "utf16le").toString("base64");
  const args = ["-NoProfile", "-NonInteractive", "-OutputFormat", "Text", "-EncodedCommand", encoded];
  const out = execFileSync("powershell.exe", args, { encoding: "utf8", timeout: 90_000 }).trim();
  return out ? JSON.parse(out) : null;
}

/** 进程现有的可见窗口。 */
export const windows = (pid) => [powershell(`Out-Ascii ([Win]::Of(${pid}))`)].flat();
/** 相当于点窗口右上角的关闭。 */
export const postClose = (handle) =>
  powershell(`if (-not [Win]::PostMessageW([IntPtr]${handle}, 0x10, [IntPtr]::Zero, [IntPtr]::Zero)) { throw 'WM_CLOSE failed' }`);

/**
 * CI 的 Windows 账户是管理员，新版 WebView2 不理会提权进程的 WEBVIEW2_* 环境变量，只认 HKLM 策略。
 * 只在一次性的 CI 机器上写注册表，返回撤销函数。
 */
export function debugPolicy(program, args) {
  if (process.env.GITHUB_ACTIONS !== "true") return () => {};
  const key = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Edge\\WebView2\\AdditionalBrowserArguments";
  const name = path.basename(program);
  execFileSync("reg.exe", ["add", key, "/v", name, "/t", "REG_SZ", "/d", args, "/f"], { stdio: "ignore" });
  return () => execFileSync("reg.exe", ["delete", key, "/v", name, "/f"], { stdio: "ignore" });
}
