import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";

export type FetchHandler = (request: Request) => Promise<Response>;

export interface LocalHttpServer {
  readonly origin: string;
  readonly host: string;
  readonly port: number;
  close(): Promise<void>;
}

export interface StartHttpServerOptions {
  fetch: FetchHandler;
  host?: string;
  port?: number;
}

function toWebHeaders(raw: Record<string, string | string[] | undefined>): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(raw)) {
    if (typeof value === "string") {
      headers.append(name, value);
    } else if (Array.isArray(value)) {
      for (const item of value) {
        headers.append(name, item);
      }
    }
  }
  return headers;
}

function toReadableStream(req: IncomingMessage): ReadableStream<Uint8Array> {
  let closed = false;
  let onData: ((chunk: Uint8Array) => void) | null = null;
  let onEnd: (() => void) | null = null;
  let onError: ((error: Error) => void) | null = null;
  let onAborted: (() => void) | null = null;

  const cleanup = () => {
    if (onData) req.off("data", onData);
    if (onEnd) req.off("end", onEnd);
    if (onError) req.off("error", onError);
    if (onAborted) req.off("aborted", onAborted);
    onData = null;
    onEnd = null;
    onError = null;
    onAborted = null;
  };

  return new ReadableStream<Uint8Array>({
    start(controller) {
      onData = (chunk) => {
        if (closed) {
          return;
        }
        controller.enqueue(Uint8Array.from(chunk));
        if ((controller.desiredSize ?? 0) <= 0) {
          req.pause();
        }
      };
      onEnd = () => {
        if (closed) {
          return;
        }
        closed = true;
        cleanup();
        controller.close();
      };
      onError = (error) => {
        if (closed) {
          return;
        }
        closed = true;
        cleanup();
        controller.error(error);
      };
      onAborted = () => {
        if (closed) {
          return;
        }
        closed = true;
        cleanup();
        controller.error(new Error("Request aborted"));
      };
      req.on("data", onData);
      req.on("end", onEnd);
      req.on("error", onError);
      req.on("aborted", onAborted);
    },
    pull() {
      if (!closed) {
        req.resume();
      }
    },
    cancel() {
      if (closed) {
        return;
      }
      closed = true;
      cleanup();
    },
  });
}

function toWebRequest(req: IncomingMessage, fallbackHost: string): Request {
  const method = (req.method ?? "GET").toUpperCase();
  const hostHeader = typeof req.headers.host === "string" && req.headers.host.length > 0
    ? req.headers.host
    : fallbackHost;
  const url = new URL(req.url ?? "/", `http://${hostHeader}`);
  const headers = toWebHeaders(req.headers);
  if (method === "GET" || method === "HEAD") {
    return new Request(url, { method, headers });
  }
  const init: RequestInit & { duplex: "half" } = {
    method,
    headers,
    body: toReadableStream(req),
    duplex: "half",
  };
  return new Request(url, init);
}

function readSetCookies(headers: Headers): string[] {
  if ("getSetCookie" in headers && typeof headers.getSetCookie === "function") {
    const result: unknown = headers.getSetCookie();
    if (Array.isArray(result)) {
      return result.filter((item): item is string => typeof item === "string");
    }
  }
  return [];
}

function copyHeaders(response: Response, res: ServerResponse): void {
  const setCookies = readSetCookies(response.headers);
  for (const [name, value] of response.headers.entries()) {
    if (name.toLowerCase() === "set-cookie") {
      continue;
    }
    res.setHeader(name, value);
  }
  if (setCookies.length > 0) {
    res.setHeader("set-cookie", setCookies);
  }
}

function waitDrain(res: ServerResponse): Promise<void> {
  return new Promise((resolve) => {
    const done = () => {
      res.off("drain", done);
      res.off("close", done);
      resolve();
    };
    res.once("drain", done);
    res.once("close", done);
  });
}

async function writeWebResponse(
  response: Response,
  req: IncomingMessage,
  method: string,
  res: ServerResponse,
): Promise<void> {
  res.statusCode = response.status;
  copyHeaders(response, res);
  if (!req.complete) {
    res.setHeader("connection", "close");
  }
  if (method === "HEAD" || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
    return;
  }
  const reader = response.body.getReader();
  const onClose = () => {
    void reader.cancel().catch(() => undefined);
  };
  res.on("close", onClose);
  try {
    for (;;) {
      if (res.destroyed) {
        break;
      }
      const next = await reader.read();
      if (next.done) {
        break;
      }
      if (next.value && next.value.byteLength > 0) {
        if (!res.write(next.value) && !res.destroyed) {
          await waitDrain(res);
        }
      }
    }
  } finally {
    res.off("close", onClose);
    await reader.cancel().catch(() => undefined);
    if (!res.writableEnded && !res.destroyed) {
      res.end();
    }
  }
}

function listenServer(server: Server, host: string, port: number): Promise<{ host: string; port: number }> {
  return new Promise((resolve, reject) => {
    const onError = (error: Error) => {
      reject(error);
    };
    server.once("error", onError);
    server.listen(port, host, () => {
      server.off("error", onError);
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        reject(new Error("HTTP server bound to unexpected address"));
        return;
      }
      resolve({ host: addr.address, port: addr.port });
    });
  });
}

export async function startHttpServer(options: StartHttpServerOptions): Promise<LocalHttpServer> {
  const bindHost = options.host ?? "127.0.0.1";
  const bindPort = options.port ?? 0;
  let fallbackHost = `${bindHost}:${bindPort}`;

  const server = createServer((req, res) => {
    void (async () => {
      try {
        const request = toWebRequest(req, fallbackHost);
        const response = await options.fetch(request);
        await writeWebResponse(response, req, request.method, res);
      } catch {
        if (!res.headersSent && !res.destroyed) {
          res.statusCode = 500;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          res.end("Internal Server Error");
        } else if (!res.destroyed) {
          res.destroy();
        }
      }
    })();
  });

  const bound = await listenServer(server, bindHost, bindPort);
  fallbackHost = `${bound.host}:${bound.port}`;
  const origin = `http://${bound.host}:${bound.port}`;

  let closed = false;
  return {
    origin,
    host: bound.host,
    port: bound.port,
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      await new Promise<void>((resolve, reject) => {
        server.close((error) => {
          if (error) {
            reject(error);
            return;
          }
          resolve();
        });
        server.closeAllConnections?.();
      });
    },
  };
}
