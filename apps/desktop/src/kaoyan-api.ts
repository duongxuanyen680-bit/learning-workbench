import type { KaoyanConfig, KaoyanInspect } from "@workbench/desktop-contract";
import { isRecord } from "@workbench/domain";
import { jsonError } from "@workbench/local-runtime";
import { KaoyanWriteback } from "./kaoyan-writeback";
import type { KaoyanConfigStore } from "./kaoyan-config";
import type { KaoyanBridge, KaoyanBridgeMethod, KaoyanBridgeResult, WorkspaceInfo } from "./kaoyan-bridge";
import { invalidatePythonLaunchCache } from "./kaoyan-process";
import { parseActionRequest } from "./kaoyan-actions";

type KaoyanStatus =
  | { state: "unconfigured" }
  | { state: "python-missing"; message: string }
  | { state: "error"; message: string }
  | { state: "ready"; inspect: KaoyanInspect; binding: WorkspaceInfo };

async function readOptionalKnownHash(request: Request, url: URL): Promise<string | undefined> {
  const fromQuery = url.searchParams.get("knownHash")?.trim();
  if (fromQuery) {
    return fromQuery;
  }
  const text = await request.text();
  if (text.trim() === "") {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(text);
    const raw = isRecord(parsed) ? parsed.knownHash : undefined;
    if (typeof raw === "string" && raw.trim() !== "") {
      return raw.trim();
    }
  } catch {
    return undefined;
  }
  return undefined;
}

interface KaoyanServiceDeps {
  config: KaoyanConfigStore;
  createBridge: () => KaoyanBridge;
  cliTimeoutMs?: number;
}

const ACTIONS_PREFIX = "/api/kaoyan/actions/";

/**
 * 舱 2 的运行时：当前数据目录的配置 + 对应的 Python 桥。
 * reload 先结束旧桥并等它退出，再读新目录的 kaoyan-config.json，因此切换目录不会串用旧进程。
 * 只读请求与受控写回共用一条串行队列，写回 CLI 与随后的回读之间不会插入其他请求。
 */
export class KaoyanService {
  private bridge: KaoyanBridge | null = null;
  private queue: Promise<unknown> = Promise.resolve();

  private writes: KaoyanWriteback;

  constructor(private readonly deps: KaoyanServiceDeps) {
    this.writes = new KaoyanWriteback(deps.config.currentDataDir);
  }

  get config(): KaoyanConfigStore {
    return this.deps.config;
  }

  get bridgePid(): number | null {
    return this.bridge?.pid ?? null;
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const run = this.queue.then(task, task);
    this.queue = run.catch(() => undefined);
    return run;
  }

  async reload(dataDir: string): Promise<void> {
    await this.enqueue(async () => {
      await this.closeBridge();
      await this.deps.config.load(dataDir);
      this.writes = new KaoyanWriteback(this.config.currentDataDir);
    });
  }

  saveConfig(input: unknown) {
    return this.enqueue(async () => {
      const saved = await this.config.save(input);
      if (saved.ok) await this.closeBridge();
      return saved;
    });
  }

  clearConfig() {
    return this.enqueue(async () => {
      await this.config.clear();
      await this.closeBridge();
    });
  }

  async close(): Promise<void> {
    await this.enqueue(() => this.closeBridge());
  }

  private async closeBridge(): Promise<void> {
    this.writes = new KaoyanWriteback(this.config.currentDataDir);
    invalidatePythonLaunchCache();
    const active = this.bridge;
    this.bridge = null;
    if (active !== null) {
      await active.close();
    }
  }

  private async call(
    method: KaoyanBridgeMethod,
    options?: { knownHash?: string },
  ): Promise<KaoyanBridgeResult | KaoyanStatus> {
    const loaded = this.deps.config.state;
    if (loaded.kind === "unconfigured") {
      return { state: "unconfigured" };
    }
    if (loaded.kind === "invalid") {
      return { state: "error", message: loaded.message };
    }
    this.bridge ??= this.deps.createBridge();
    return this.bridge.request(method, loaded.config, options);
  }

  async status(): Promise<KaoyanStatus> {
    return this.enqueue(async () => {
      const result = await this.call("inspect");
      return result.state === "ok" ? { state: "ready", inspect: result.inspect, binding: await this.writes.binding(result) } : result;
    });
  }

  /** model 与 refresh 成功时返回模型；命中 knownHash 时仅返回 { unchanged: true, inspect } 跳过整包传输。 */
  async model(
    method: "model" | "refresh",
    options?: { knownHash?: string },
  ): Promise<{ status: number; body: unknown }> {
    return this.enqueue(() => this.modelNow(method, options));
  }

  private async modelNow(
    method: "model" | "refresh",
    options?: { knownHash?: string },
  ): Promise<{ status: number; body: unknown }> {
    const result = await this.call(method, options);
    if (result.state === "ok") {
      if (result.unchanged) {
        return { status: 200, body: { unchanged: true, inspect: result.inspect, binding: await this.writes.binding(result) } };
      }
      return { status: 200, body: await this.writes.model(result) };
    }
    return { status: 200, body: result };
  }

  private withWorkspace(task: (bridge: KaoyanBridge, config: KaoyanConfig) =>
    Promise<{ status: number; body: unknown }>) {
    return this.enqueue(async () => {
      const loaded = this.config.state;
      if (loaded.kind !== "configured") {
        const error = loaded.kind === "invalid" ? { code: "BAD_REQUEST", message: loaded.message } :
          { code: "UNCONFIGURED", message: "尚未配置 kaoyan-skills 的 profile.json" };
        return { status: 400, body: { error } };
      }
      this.bridge ??= this.deps.createBridge();
      try {
        return await task(this.bridge, loaded.config);
      } catch {
        return { status: 500, body: { error: { code: "UNCERTAIN", message: "无法核对操作记录，已暂停写回，请检查工作台数据目录" } } };
      }
    });
  }

  verifyBackup(id: string, path: string) {
    return this.withWorkspace((bridge, config) => this.writes.verify(bridge, config, id, path));
  }

  reconcile(id: string, requestId: string) {
    return this.withWorkspace((bridge, config) => this.writes.reconcile(bridge, config, id, requestId));
  }

  async action(segment: string, body: unknown): Promise<{ status: number; body: unknown }> {
    const parsed = parseActionRequest(segment, body);
    if (!parsed.ok) {
      return { status: parsed.status, body: { error: { code: parsed.code, message: parsed.message } } };
    }
    return this.withWorkspace((bridge, config) => this.writes.execute(bridge, config, parsed, this.deps.cliTimeoutMs));
  }
}

export function createKaoyanApiHandler(service: KaoyanService): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const { pathname } = url;

    if (pathname === "/api/kaoyan/status") {
      if (request.method !== "GET") {
        return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      }
      return Response.json(await service.status(), { status: 200 });
    }

    if (pathname === "/api/kaoyan/model") {
      if (request.method !== "GET") {
        return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      }
      const knownHash = url.searchParams.get("knownHash")?.trim() || undefined;
      const result = await service.model("model", knownHash ? { knownHash } : undefined);
      return Response.json(result.body, { status: result.status });
    }

    if (pathname === "/api/kaoyan/refresh") {
      if (request.method !== "POST") {
        return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      }
      const knownHash = await readOptionalKnownHash(request, url);
      const result = await service.model("refresh", knownHash ? { knownHash } : undefined);
      return Response.json(result.body, { status: result.status });
    }

    if (pathname === "/api/kaoyan/verify-backup" || pathname === "/api/kaoyan/reconcile") {
      if (request.method !== "POST") return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      const input = await request.json().catch(() => null) as Record<string, unknown> | null;
      const verify = pathname.endsWith("/verify-backup");
      const value = verify ? input?.backup : input?.requestId;
      if (typeof input?.workspaceId !== "string" || typeof value !== "string") {
        return jsonError(400, "BAD_REQUEST", "缺少工作区或核对信息");
      }
      const result = await (verify ? service.verifyBackup(input.workspaceId, value) : service.reconcile(input.workspaceId, value));
      return Response.json(result.body, { status: result.status });
    }

    if (pathname.startsWith(ACTIONS_PREFIX)) {
      if (request.method !== "POST") {
        return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      }
      let body: unknown;
      try {
        body = await request.json();
      } catch {
        return jsonError(400, "BAD_REQUEST", "请求体不是合法 JSON");
      }
      const result = await service.action(pathname.slice(ACTIONS_PREFIX.length), body);
      return Response.json(result.body, { status: result.status });
    }

    return jsonError(404, "NOT_FOUND", "Not Found");
  };
}
