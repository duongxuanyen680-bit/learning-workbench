import { isRecord } from "@workbench/domain";
import { spawn, type ChildProcess } from "node:child_process";
import { join, delimiter } from "node:path";
import { stat, access, lstat } from "node:fs/promises";
import { constants } from "node:fs";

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

export type PythonLaunch =
  | { ok: true; command: string; prefixArgs: readonly string[] }
  | { ok: false; message: string };

export interface ResolvePythonOptions {
  explicit?: string;
  configuredPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

const PROBE_TIMEOUT_MS = 5_000;
const PROBE_CODE = "import sys; assert sys.version_info >= (3, 10)";
const PYTHON_MISSING_HINT = "请安装 Python 3.10+，或在「设置 -> 考研驾驶舱」中指定自定义 Python 路径。";
const pythonLaunchCache = new Map<string, PythonLaunch>();

export function invalidatePythonLaunchCache(): void {
  pythonLaunchCache.clear();
}

/** Windows 上的 .bat/.cmd 包装脚本不能直接 spawn。 */
export function isWindowsBatch(filePath: string, platform: NodeJS.Platform): boolean {
  return platform === "win32" && /\.(bat|cmd)$/i.test(filePath);
}

export async function isExecutableCandidate(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  if (isWindowsBatch(filePath, platform)) {
    return false;
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0) return false;
    await access(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch (error) {
    // Windows 10/11 商店版 Python 的 WindowsApps App Execution Alias 调用 stat() 会抛 EACCES，
    // 但 lstat() 为符号链接/重解析点且 access(F_OK) 可通过、直接 spawn 可正常运行；交给 probePython 实跑判定。
    if (platform === "win32" && isRecord(error) && (error.code === "EACCES" || error.code === "EPERM")) {
      try {
        const link = await lstat(filePath);
        if (link.isSymbolicLink() || link.isFile()) {
          await access(filePath, constants.F_OK);
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  }
}

export function probePython(
  command: string,
  prefixArgs: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(command, [...prefixArgs, "-B", "-c", PROBE_CODE], {
        env: pythonEnv(env),
        stdio: ["ignore", "ignore", "pipe"],
        ...pythonProcess,
      });
    } catch {
      resolvePromise(false);
      return;
    }
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(ok);
    };
    const timer = setTimeout(() => {
      stopTree(child);
      finish(false);
    }, PROBE_TIMEOUT_MS);
    child.stderr.resume();
    child.once("error", () => finish(false));
    child.once("close", (code, signal) => finish(signal === null && code === 0));
  });
}

async function findCandidatesOnPath(
  name: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter((dir) => dir !== "");
  const extensions = platform === "win32" ? [".exe", ""] : [""];
  const matches: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    for (const ext of extensions) {
      const fullPath = join(dir, name + ext);
      if (seen.has(fullPath)) continue;
      seen.add(fullPath);
      if (await isExecutableCandidate(fullPath, platform)) {
        matches.push(fullPath);
      }
    }
  }
  return matches;
}

/**
 * 只读桥与写回 CLI 共用的解释器解析：
 * 优先级：explicit（测试覆盖）> configuredPath（自定义路径）> WORKBENCH_KAOYAN_PYTHON > PATH 真实探活。
 * explicit 与 WORKBENCH_KAOYAN_PYTHON 跳过 -c 探活以兼容测试 audit 包装器。
 * 仅缓存成功结果，避免中途安装 Python 后刷新仍命中失败缓存。
 */
export async function resolvePythonLaunch(input: ResolvePythonOptions = {}): Promise<PythonLaunch> {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const explicit = input.explicit?.trim() ?? "";
  const configuredPath = input.configuredPath?.trim() ?? "";
  const envBin = env.WORKBENCH_KAOYAN_PYTHON?.trim() ?? "";
  const pathVar = env.PATH ?? env.Path ?? "";
  const cacheKey = JSON.stringify([platform, explicit, configuredPath, envBin, pathVar]);
  const cached = pythonLaunchCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  let result: PythonLaunch;
  if (explicit !== "") {
    result = { ok: true, command: explicit, prefixArgs: [] };
  } else if (configuredPath !== "") {
    if (isWindowsBatch(configuredPath, platform)) {
      result = {
        ok: false,
        message: `Windows 下不支持直接启动 .bat 或 .cmd 包装脚本，请选择真实的 python.exe：${configuredPath}。${PYTHON_MISSING_HINT}`,
      };
    } else {
      const valid =
        (await isExecutableCandidate(configuredPath, platform)) && (await probePython(configuredPath, [], env));
      result = valid
        ? { ok: true, command: configuredPath, prefixArgs: [] }
        : {
            ok: false,
            message: `自定义 Python 路径不可用（需要 Python 3.10+）：${configuredPath}。${PYTHON_MISSING_HINT}`,
          };
    }
  } else if (envBin !== "") {
    result = { ok: true, command: envBin, prefixArgs: [] };
  } else {
    const candidates: readonly { name: string; prefixArgs: readonly string[] }[] =
      platform === "win32"
        ? [
            { name: "python", prefixArgs: [] },
            { name: "py", prefixArgs: ["-3"] },
            { name: "python3", prefixArgs: [] },
          ]
        : [
            { name: "python3", prefixArgs: [] },
            { name: "python", prefixArgs: [] },
          ];
    let found: PythonLaunch | null = null;
    for (const candidate of candidates) {
      const files = await findCandidatesOnPath(candidate.name, platform, env);
      for (const file of files) {
        if (await probePython(file, candidate.prefixArgs, env)) {
          found = { ok: true, command: file, prefixArgs: candidate.prefixArgs };
          break;
        }
      }
      if (found !== null) break;
    }
    result =
      found ?? {
        ok: false,
        message: `未找到可用的 Python 3.10+ 解释器。${PYTHON_MISSING_HINT}`,
      };
  }

  if (result.ok) {
    pythonLaunchCache.set(cacheKey, result);
  }
  return result;
}
