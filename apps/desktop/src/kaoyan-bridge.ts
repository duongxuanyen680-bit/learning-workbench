import { isRecord } from "@workbench/domain";
import { randomUUID } from "node:crypto";
import { pythonEnv, pythonProcess, stopTree, resolvePythonLaunch } from "./kaoyan-process";
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { KaoyanConfig } from "./kaoyan-config";

export type KaoyanBridgeMethod = "inspect" | "model" | "refresh";

export interface WorkspaceInfo {
  profile: string;
  paths: Record<string, string>;
  fingerprint: string;
  python: string;
  pythonVersion: string;
  builderVersion: string;
  scripts: Record<string, string>;
  examDate: string | null;
}

export interface Evidence {
  matched: boolean;
  missing?: boolean;
  counts?: number[];
}

export type KaoyanBridgeResult =
  | { state: "ok"; inspect: KaoyanInspect; model: unknown; unchanged: boolean; workspace: WorkspaceInfo; evidence?: Evidence }
  | { state: "python-missing"; message: string }
  | { state: "error"; message: string };

export interface KaoyanBridgeRequestOptions {
  knownHash?: string;
  backup?: string;
  check?: { action: string; body: Record<string, unknown> };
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
  workspace?: WorkspaceInfo;
  evidence?: Evidence;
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
  private exchanging: ChildProcessWithoutNullStreams | null = null;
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
    if ((this.profilePath !== config.profilePath || this.skillsRoot !== config.skillsRoot || this.pythonPath !== config.pythonPath) && this.child !== null) {
      await this.stopChild();
    }
    this.skillsRoot = config.skillsRoot;
    this.profilePath = config.profilePath;
    this.pythonPath = config.pythonPath;
    try {
      return await this.runOnce(method, config.profilePath, options);
    } catch (error) {
      if (error instanceof PythonMissingError) {
        return { state: "python-missing", message: error.message };
      }
      if (!(error instanceof BridgeProcessError)) {
        await this.stopChild(true);
        return { state: "error", message: String(error) };
      }
      // 仅只读进程意外退出可重新启动。超时、协议错误立即隔离。
      await this.stopChild();
    }
    try {
      return await this.runOnce(method, config.profilePath, options);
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
    options?: KaoyanBridgeRequestOptions,
  ): Promise<KaoyanBridgeResult> {
    const child = this.child ?? (await this.startChild());
    const payload = { ...options, id: randomUUID(), method, profilePath };
    const response = await this.exchange(child, this.childStderr, payload);
    if (!response.ok) {
      return { state: "error", message: response.error ?? "考研数据读取失败" };
    }
    if (!response.inspect || !response.workspace || !response.inspect.input_hash ||
        !response.workspace.fingerprint || !isRecord(response.workspace.paths) ||
        (method !== "inspect" && !response.unchanged &&
          (!isRecord(response.model) || response.model.input_hash !== response.inspect.input_hash ||
            response.model.as_of !== response.inspect.as_of))) {
      throw new Error("考研桥接响应缺少工作区或版本不一致");
    }
    return {
      state: "ok",
      inspect: response.inspect,
      workspace: response.workspace,
      evidence: response.evidence,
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
      const env = { ...pythonEnv(process.env, this.profilePath), PYTHONPATH: pythonPath };
      let child: ChildProcessWithoutNullStreams;
      try {
        child = spawn(launch.command, [...launch.prefixArgs, "-B", this.scriptPath], {
          env,
          stdio: ["pipe", "pipe", "pipe"],
          ...pythonProcess,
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
          // 两个请求间出现的额外输出同样污染协议。
          child.stdout.on("data", () => {
            if (this.exchanging !== child && this.child === child) {
              this.child = null;
              stopTree(child);
            }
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
        if (this.exchanging === child) this.exchanging = null;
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
          if (buffer.slice(newline + 1) !== "" || !isRecord(parsed) || parsed.id !== payload.id || typeof parsed.ok !== "boolean") {
            reject(new Error("考研桥接响应格式无效"));
            return;
          }
          resolve({
            ok: parsed.ok,
            unchanged: parsed.unchanged === true,
            inspect: isRecord(parsed.inspect) ? (parsed.inspect as unknown as KaoyanInspect) : undefined,
            model: parsed.model,
            workspace: isRecord(parsed.workspace) ? parsed.workspace as unknown as WorkspaceInfo : undefined,
            evidence: isRecord(parsed.evidence) ? parsed.evidence as unknown as Evidence : undefined,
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
        reject(new Error(appendStderr(`Python 子进程响应超时（${this.timeoutMs}ms）`, stderrBuf)));
      }, this.timeoutMs);
      this.exchanging = child;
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

  private async stopChild(force = false): Promise<void> {
    const child = this.child;
    if (child === null) {
      return;
    }
    const exited = this.exited;
    if (!force) {
      child.stdin.end();
      if (await settledWithin(exited, STOP_GRACE_MS)) return;
    }
    stopTree(child);
    if (!(await settledWithin(exited, STOP_GRACE_MS))) {
      child.stdout.destroy();
      child.stderr.destroy();
      child.stdin.destroy();
      if (this.child === child) this.child = null;
    }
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

export interface KaoyanInspect {
  workspace: string;
  as_of: string;
  enabled_subjects: string[];
  subject_status: Record<string, string>;
  counts: Record<string, number>;
  weekly_sheets: number;
  quality_warnings: string[];
  input_hash: string;
}
