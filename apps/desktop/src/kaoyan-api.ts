import type { KaoyanConfigStore, KaoyanStatus } from "./kaoyan-config";
import type { KaoyanBridge, KaoyanBridgeMethod, KaoyanBridgeResult } from "./kaoyan-bridge";

function jsonError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

export interface KaoyanServiceDeps {
  config: KaoyanConfigStore;
  createBridge: () => KaoyanBridge;
}

/**
 * 舱 2 的运行时：当前数据目录的配置 + 对应的 Python 桥。
 * reload 先结束旧桥并等它退出，再读新目录的 kaoyan-config.json，因此切换目录不会串用旧进程。
 */
export class KaoyanService {
  private bridge: KaoyanBridge | null = null;

  constructor(private readonly deps: KaoyanServiceDeps) {}

  get config(): KaoyanConfigStore {
    return this.deps.config;
  }

  get bridgePid(): number | null {
    return this.bridge?.pid ?? null;
  }

  async reload(dataDir: string): Promise<void> {
    await this.close();
    await this.deps.config.load(dataDir);
  }

  async close(): Promise<void> {
    const active = this.bridge;
    this.bridge = null;
    if (active !== null) {
      await active.close();
    }
  }

  private async call(method: KaoyanBridgeMethod): Promise<KaoyanBridgeResult | KaoyanStatus> {
    const loaded = this.deps.config.state;
    if (loaded.kind === "unconfigured") {
      return { state: "unconfigured" };
    }
    if (loaded.kind === "invalid") {
      return { state: "error", message: loaded.message };
    }
    this.bridge ??= this.deps.createBridge();
    return this.bridge.request(method, loaded.config);
  }

  async status(): Promise<KaoyanStatus> {
    const result = await this.call("inspect");
    return result.state === "ok" ? { state: "ready", inspect: result.inspect } : result;
  }

  /** model 与 refresh 成功时返回模型；否则返回可展示的状态对象。 */
  async model(method: "model" | "refresh"): Promise<{ status: number; body: unknown }> {
    const result = await this.call(method);
    if (result.state === "ok") {
      return { status: 200, body: result.model };
    }
    return { status: 200, body: result };
  }
}

export function createKaoyanApiHandler(service: KaoyanService): (request: Request) => Promise<Response> {
  return async (request: Request): Promise<Response> => {
    const { pathname } = new URL(request.url);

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
      const result = await service.model("model");
      return Response.json(result.body, { status: result.status });
    }

    if (pathname === "/api/kaoyan/refresh") {
      if (request.method !== "POST") {
        return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      }
      const result = await service.model("refresh");
      return Response.json(result.body, { status: result.status });
    }

    return jsonError(404, "NOT_FOUND", "Not Found");
  };
}
