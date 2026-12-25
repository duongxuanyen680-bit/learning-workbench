import type { KaoyanConfigStore, KaoyanStatus } from "./kaoyan-config";
import type { KaoyanBridge, KaoyanBridgeMethod, KaoyanBridgeResult } from "./kaoyan-bridge";
import { invalidatePythonLaunchCache, parseActionRequest, runKaoyanAction } from "./kaoyan-actions";

function jsonError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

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
    if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
      const raw = (parsed as Record<string, unknown>).knownHash;
      if (typeof raw === "string" && raw.trim() !== "") {
        return raw.trim();
      }
    }
  } catch {
    return undefined;
  }
  return undefined;
}

export interface KaoyanServiceDeps {
  config: KaoyanConfigStore;
  createBridge: () => KaoyanBridge;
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

  constructor(private readonly deps: KaoyanServiceDeps) {}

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
    });
  }

  async close(): Promise<void> {
    await this.enqueue(() => this.closeBridge());
  }

  private async closeBridge(): Promise<void> {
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
      return result.state === "ok" ? { state: "ready", inspect: result.inspect } : result;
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
        return { status: 200, body: { unchanged: true, inspect: result.inspect } };
      }
      return { status: 200, body: result.model };
    }
    return { status: 200, body: result };
  }

  /** 受控写回。segment 是 /api/kaoyan/actions/ 之后的路径段，body 是已解析的 JSON。 */
  async action(segment: string, body: unknown): Promise<{ status: number; body: unknown }> {
    const parsed = parseActionRequest(segment, body);
    if (!parsed.ok) {
      return { status: parsed.status, body: { error: { code: parsed.code, message: parsed.message } } };
    }
    return this.enqueue(async () => {
      const loaded = this.deps.config.state;
      if (loaded.kind === "unconfigured") {
        return { status: 400, body: { error: { code: "UNCONFIGURED", message: "尚未配置 kaoyan-skills 的 profile.json" } } };
      }
      if (loaded.kind === "invalid") {
        return { status: 400, body: { error: { code: "BAD_REQUEST", message: loaded.message } } };
      }
      this.bridge ??= this.deps.createBridge();
      return runKaoyanAction(parsed, loaded.config, {
        pythonBin: this.bridge.pythonOverride,
        readback: async () => {
          const result = await this.call("refresh");
          if (result.state === "ok") return { state: "ok", model: result.model };
          if (result.state === "python-missing") return { state: "python-missing", message: result.message };
          return { state: "error", message: result.state === "error" ? result.message : "考研数据未配置" };
        },
      });
    });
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
