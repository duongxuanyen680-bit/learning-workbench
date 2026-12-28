import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";

/** Windows 环境变量名不区分大小写。探活、看板和写回都不能继承别的库。 */
export function pythonEnv(source: NodeJS.ProcessEnv, profile?: string, paths?: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(source)) {
    if (!/^(KAOYAN_(?:.*_DATA_DIR|PROFILE|PROFILE_POINTER)|WRITING_DATA_DIR)$/i.test(key)) env[key] = value;
  }
  env.PYTHONDONTWRITEBYTECODE = "1";
  env.PYTHONUTF8 = "1";
  if (profile) env.KAOYAN_PROFILE = profile;
  for (const [subject, path] of Object.entries(paths ?? {})) {
    if (path && ["vocab", "math", "politics", "reading", "writing"].includes(subject)) {
      env["KAOYAN_" + subject.toUpperCase() + "_DATA_DIR"] = path;
    }
  }
  return env;
}

// POSIX 子进程独立进程组，Windows 保留父 PID 供 taskkill /T 定位启动器的子进程。
export const pythonProcess = { detached: process.platform !== "win32", windowsHide: true };

export function stopTree(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === "win32") {
    const killer = spawn(join(process.env.SystemRoot ?? "C:\\Windows", "System32", "taskkill.exe"),
      ["/PID", String(child.pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    killer.once("error", () => child.kill("SIGKILL"));
    killer.once("close", (code) => { if (code !== 0) child.kill("SIGKILL"); });
  } else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      child.kill("SIGKILL");
    }
  }
}
