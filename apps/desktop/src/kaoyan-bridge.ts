import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { KaoyanConfig, KaoyanInspect } from "./kaoyan-config";
import { resolvePythonLaunch } from "./kaoyan-actions";

export type KaoyanBridgeMethod = "inspect" | "model" | "refresh";

export type KaoyanBridgeResult =
  | { state: "ok"; inspect: KaoyanInspect; model: unknown; unchanged: boolean }
  | { state: "python-missing"; message: string }
  | { state: "error"; message: string };

export interface KaoyanBridgeRequestOptions {
  knownHash?: string;
}

export interface KaoyanBridgeOptions {
  /** Python 可执行文件，默认走 resolvePythonLaunch。测试可用不存在的路径模拟未安装。 */
  pythonBin?: string;
  /** 桥接脚本路径，默认与本模块同目录的 kaoyan-bridge.py（构建后位于 dist/）。 */
  scriptPath?: string;
  timeoutMs?: number;
}

interface BridgeResponse {
  ok: boolean;
  unchanged?: boolean;
  inspect?: KaoyanInspect;
  model?: unknown;
  error?: string;
}

class PythonMissingError extends Error {}
class BridgeProcessError extends Error {}

const DEFAULT_TIMEOUT_MS = 30_000;
const STOP_GRACE_MS = 2_000;
const STDERR_LIMIT_BYTES = 4_096;

interface StderrRingBuffer {
  push(chunk: Buffer | string): void;
  text(): string;
}

/** 保留最近 maxBytes 字节的 stderr，按 UTF-8 丢弃截断处开头的后续字节。 */
function createStderrBuffer(maxBytes = STDERR_LIMIT_BYTES): StderrRingBuffer {
  let buf = Buffer.alloc(0);
  return {
    push(chunk) {
      const next = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, "utf8");
      if (next.length === 0) return;
      if (next.length >= maxBytes) {
        buf = Buffer.from(next.subarray(next.length - maxBytes));
        return;
      }
      const combined = Buffer.concat([buf, next]);
      buf = combined.length > maxBytes ? Buffer.from(combined.subarray(combined.length - maxBytes)) : combined;
    },
    text() {
      let start = 0;
      while (start < buf.length && (buf[start]! & 0xc0) === 0x80) {
        start += 1;
      }
      return buf.subarray(start).toString("utf8");
    },
  };
}

function appendStderr(base: string, stderrBuf: StderrRingBuffer): string {
  const detail = stderrBuf.text().trim();
  return detail === "" ? base : `${base}\nstderr:\n${detail}`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function errorCode(error: unknown): unknown {
  return isRecord(error) ? error.code : undefined;
}

function defaultScriptPath(): string {
  return join(dirname(fileURLToPath(import.meta.url)), "kaoyan-bridge.py");
}

/** 单个常驻 Python 子进程，按行收发 JSON，请求串行。绑定一个 skillsRoot 与 pythonPath。 */
export class KaoyanBridge {
  private readonly pythonBin: string | undefined;
  private readonly scriptPath: string;
  private readonly timeoutMs: number;
  private child: ChildProcessWithoutNullStreams | null = null;
  private childStderr: StderrRingBuffer = createStderrBuffer();
  private exited: Promise<void> = Promise.resolve();
  private skillsRoot = "";
  private profilePath = "";
  private pythonPath: string | undefined = undefined;
  private queue: Promise<unknown> = Promise.resolve();
  private closed = false;

  constructor(options: KaoyanBridgeOptions = {}) {
    this.pythonBin = options.pythonBin;
    this.scriptPath = options.scriptPath ?? defaultScriptPath();
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** 调用方显式指定的解释器（测试用）；未指定时由 resolvePythonLaunch 决定。 */
  get pythonOverride(): string | undefined {
    return this.pythonBin;
  }

  /** 当前子进程 PID，未运行时为 null。 */
  get pid(): number | null {
    return this.child?.pid ?? null;
  }

  request(
    method: KaoyanBridgeMethod,
    config: KaoyanConfig,
    options?: KaoyanBridgeRequestOptions,
  ): Promise<KaoyanBridgeResult> {
    const run = this.queue.then(() => this.runWithRecovery(method, config, options));
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async runWithRecovery(
    method: KaoyanBridgeMethod,
    config: KaoyanConfig,
    options?: KaoyanBridgeRequestOptions,
  ): Promise<KaoyanBridgeResult> {
    if (this.closed) {
      return { state: "error", message: "考研桥接已关闭" };
    }
    if ((this.skillsRoot !== config.skillsRoot || this.pythonPath !== config.pythonPath) && this.child !== null) {
      await this.stopChild();
    }
    this.skillsRoot = config.skillsRoot;
    this.profilePath = config.profilePath;
    this.pythonPath = config.pythonPath;
    try {
      return await this.runOnce(method, config.profilePath, options?.knownHash);
    } catch (error) {
      if (error instanceof PythonMissingError) {
        return { state: "python-missing", message: error.message };
      }
      if (!(error instanceof BridgeProcessError)) {
        return { state: "error", message: String(error) };
      }
      // 子进程异常退出或超时：结束它，下一次尝试重启一次。
      await this.stopChild();
    }
    try {
      return await this.runOnce(method, config.profilePath, options?.knownHash);
    } catch (error) {
      if (error instanceof PythonMissingError) {
        return { state: "python-missing", message: error.message };
      }
      await this.stopChild();
      return { state: "error", message: `考研 Python 桥接失败：${error instanceof Error ? error.message : String(error)}` };
    }
  }

  private async runOnce(
    method: KaoyanBridgeMethod,
    profilePath: string,
    knownHash?: string,
  ): Promise<KaoyanBridgeResult> {
    const child = this.child ?? (await this.startChild());
    const payload: Record<string, unknown> = { method, profilePath };
    if (typeof knownHash === "string" && knownHash !== "") {
      payload.knownHash = knownHash;
    }
    const response = await this.exchange(child, this.childStderr, payload);
    if (!response.ok) {
      return { state: "error", message: response.error ?? "考研数据读取失败" };
    }
    if (response.inspect === undefined) {
      return { state: "error", message: "考研桥接响应缺少 inspect" };
    }
    return {
      state: "ok",
      inspect: response.inspect,
      model: response.model ?? null,
      unchanged: response.unchanged === true,
    };
  }

  private async startChild(): Promise<ChildProcessWithoutNullStreams> {
    const launch = await resolvePythonLaunch({
      explicit: this.pythonBin,
      configuredPath: this.pythonPath,
    });
    if (!launch.ok) {
      throw new PythonMissingError(launch.message);
    }
    const stderrBuf = createStderrBuffer();
    const scriptsDir = join(this.skillsRoot, "skills", "kaoyan-dashboard", "scripts");
    const inheritedPythonPath = process.env.PYTHONPATH?.trim();
    const pythonPath = inheritedPythonPath ? `${scriptsDir}${delimiter}${inheritedPythonPath}` : scriptsDir;
    return new Promise((resolve, reject) => {
      const env: NodeJS.ProcessEnv = {
        ...process.env,
        PYTHONUTF8: "1",
        PYTHONDONTWRITEBYTECODE: "1",
        PYTHONPATH: pythonPath,
        KAOYAN_PROFILE: this.profilePath,
      };
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(launch.command, [...launch.prefixArgs, "-B", this.scriptPath], {
          env,
          stdio: ["pipe", "pipe", "pipe"],
          windowsHide: true,
        });
      } catch (error) {
        reject(spawnFailure(error, launch.command));
        return;
      }
      let settled = false;
      const exited = new Promise<void>((done) => {
        child.once("close", () => done());
      });
      child.once("error", (error) => {
        if (!settled) {
          settled = true;
          reject(spawnFailure(error, launch.command));
        }
      });
      child.once("spawn", () => {
        if (!settled) {
          settled = true;
          child.stdin.on("error", () => undefined);
          child.stderr.on("data", (chunk: Buffer | string) => {
            stderrBuf.push(chunk);
          });
          this.child = child;
          this.childStderr = stderrBuf;
          this.exited = exited;
          resolve(child);
        }
      });
      void exited.then(() => {
        if (this.child === child) {
          this.child = null;
        }
      });
    });
  }

  private exchange(
    child: ChildProcessWithoutNullStreams,
    stderrBuf: StderrRingBuffer,
    payload: Record<string, unknown>,
  ): Promise<BridgeResponse> {
    return new Promise((resolve, reject) => {
      let buffer = "";
      const cleanup = (): void => {
        clearTimeout(timer);
        child.stdout.off("data", onData);
        child.off("close", onClose);
      };
      const onData = (chunk: string): void => {
        buffer += chunk;
        const newline = buffer.indexOf("\n");
        if (newline < 0) {
          return;
        }
        cleanup();
        try {
          const parsed: unknown = JSON.parse(buffer.slice(0, newline));
          if (!isRecord(parsed) || typeof parsed.ok !== "boolean") {
            reject(new Error("考研桥接响应格式无效"));
            return;
          }
          resolve({
            ok: parsed.ok,
            unchanged: parsed.unchanged === true,
            inspect: isRecord(parsed.inspect) ? (parsed.inspect as unknown as KaoyanInspect) : undefined,
            model: parsed.model,
            error: typeof parsed.error === "string" ? parsed.error : undefined,
          });
        } catch (error) {
          reject(new Error(`考研桥接响应不是合法 JSON：${String(error)}`));
        }
      };
      const onClose = (code: number | null, signal: NodeJS.Signals | null): void => {
        cleanup();
        reject(new BridgeProcessError(appendStderr(`Python 子进程已退出（code=${code}, signal=${signal}）`, stderrBuf)));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new BridgeProcessError(appendStderr(`Python 子进程响应超时（${this.timeoutMs}ms）`, stderrBuf)));
      }, this.timeoutMs);
      child.stdout.setEncoding("utf8");
      child.stdout.on("data", onData);
      child.once("close", onClose);
      child.stdin.write(`${JSON.stringify(payload)}\n`, (error) => {
        if (error) {
          cleanup();
          reject(new BridgeProcessError(appendStderr(`写入 Python 子进程失败：${error.message}`, stderrBuf)));
        }
      });
    });
  }

  private async stopChild(): Promise<void> {
    const child = this.child;
    if (child === null) {
      return;
    }
    const exited = this.exited;
    child.stdin.end();
    if (await settledWithin(exited, STOP_GRACE_MS)) {
      return;
    }
    if (process.platform === "win32" && child.pid !== undefined) {
      // Windows venv 启动器（PEP 397）会派生子 python.exe，单独 kill 父进程会留下孤儿进程。
      try {
        const killer = spawn("taskkill", ["/PID", String(child.pid), "/T", "/F"], {
          stdio: "ignore",
          windowsHide: true,
        });
        killer.once("error", () => child.kill("SIGKILL"));
      } catch {
        child.kill("SIGKILL");
      }
      if (await settledWithin(exited, STOP_GRACE_MS)) {
        return;
      }
    }
    child.kill("SIGTERM");
    if (await settledWithin(exited, STOP_GRACE_MS)) {
      return;
    }
    child.kill("SIGKILL");
    await exited;
  }

  /** 结束子进程并等待退出，保证切换目录或退出应用后没有残留桥接进程。 */
  async close(): Promise<void> {
    this.closed = true;
    await this.queue.catch(() => undefined);
    await this.stopChild();
  }
}

function spawnFailure(error: unknown, pythonBin: string): Error {
  if (errorCode(error) === "ENOENT") {
    return new PythonMissingError(`未找到 Python 解释器：${pythonBin}`);
  }
  return new Error(`无法启动 Python：${error instanceof Error ? error.message : String(error)}`);
}

async function settledWithin(promise: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), ms);
  });
  const result = await Promise.race([promise.then(() => true), timeout]);
  clearTimeout(timer);
  return result;
}
