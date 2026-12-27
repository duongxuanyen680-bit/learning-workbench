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

function toReadableStream(req: IncomingMessage) {
  let closed = false;
  let onData: ((chunk: Uint8Array) => void) | null = null;
  let onEnd: (() => void) | null = null;
  let onError: ((error: Error) => void) | null = null;
  let onAborted: (() => void) | null = null;

  const detach = () => {
    closed = true;
    if (onData) req.off("data", onData);
    if (onEnd) req.off("end", onEnd);
    if (onError) req.off("error", onError);
    if (onAborted) req.off("aborted", onAborted);
    onData = null;
    onEnd = null;
    onError = null;
    onAborted = null;
  };

  const body = new ReadableStream<Uint8Array>({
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
        detach();
        controller.close();
      };
      onError = (error) => {
        if (closed) {
          return;
        }
        detach();
        controller.error(error);
      };
      onAborted = () => {
        if (closed) {
          return;
        }
        detach();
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
      if (closed) return;
      detach();
      req.pause();
    },
  });
  return { body, detach };
}

function toWebRequest(req: IncomingMessage, fallbackHost: string): { request: Request; detach?: () => void } {
  const method = (req.method ?? "GET").toUpperCase();
  const hostHeader = typeof req.headers.host === "string" && req.headers.host.length > 0
    ? req.headers.host
    : fallbackHost;
  const url = new URL(req.url ?? "/", `http://${hostHeader}`);
  const headers = toWebHeaders(req.headers);
  if (method === "GET" || method === "HEAD") {
    return { request: new Request(url, { method, headers }) };
  }
  const { body, detach } = toReadableStream(req);
  const init: RequestInit & { duplex: "half" } = {
    method,
    headers,
    body,
    duplex: "half",
  };
  return { request: new Request(url, init), detach };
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

const MAX_DRAIN_BYTES = 8 * 1024 * 1024;
const DRAIN_TIMEOUT_MS = 1000;

function prepareConnection(req: IncomingMessage, res: ServerResponse): void {
  // Even a small declared upload can outlast the drain deadline.
  if (!req.complete) {
    res.setHeader("connection", "close");
  }
}

function drainRequest(req: IncomingMessage): Promise<void> {
  return new Promise((resolve) => {
    let bytes = 0;
    const done = () => {
      clearTimeout(timer);
      req.off("data", onData);
      req.off("end", done);
      req.off("close", done);
      req.off("aborted", done);
      req.off("error", done);
      resolve();
    };
    const stop = () => {
      req.pause();
      done();
    };
    const onData = (chunk: Uint8Array) => {
      bytes += chunk.byteLength;
      if (bytes >= MAX_DRAIN_BYTES) stop();
    };
    const timer = setTimeout(stop, DRAIN_TIMEOUT_MS);
    req.on("end", done);
    req.on("close", done);
    req.on("aborted", done);
    req.on("error", done);
    req.on("data", onData);
    req.resume();
  });
}

// The local node:http declarations omit IncomingMessage.socket.
interface RequestSocket {
  readonly destroyed: boolean;
  end(): void;
  destroy(): void;
  once(event: "close", listener: () => void): void;
}

function closeAfterFlush(req: IncomingMessage, res: ServerResponse): void {
  const { socket } = req as IncomingMessage & { socket: RequestSocket };
  // Node sets _last when serializing Connection: close (including a client's
  // close request). Its finish listener would call destroySoon() before close.
  // Headers are already on the wire, so take over teardown for this response only.
  const outgoing = res as ServerResponse & {
    _last: boolean;
    once(event: "finish", listener: () => void): void;
  };
  outgoing._last = false;
  outgoing.once("finish", () => {
    if (socket.destroyed) return;
    // Send FIN without discarding the queued response. A stalled peer still
    // gets a fixed deadline to close its end, with no more request reads.
    socket.end();
    const timer = setTimeout(() => socket.destroy(), DRAIN_TIMEOUT_MS);
    socket.once("close", () => clearTimeout(timer));
  });
}

async function finishResponse(req: IncomingMessage, res: ServerResponse, detach?: () => void): Promise<void> {
  if (!req.complete && !req.destroyed && !res.destroyed) {
    // Send even a bodyless response's headers before waiting for a slow uploader.
    if (!res.headersSent) res.write("");
    // A streaming response may have consumed the request. Only take over now,
    // before end() can close a socket with unread data and cause a Windows RST.
    detach?.();
    await drainRequest(req);
    if (!req.complete && !req.destroyed && !res.destroyed) {
      closeAfterFlush(req, res);
    }
  }
  if (!res.writableEnded && !res.destroyed) {
    res.end();
  }
}

async function writeWebResponse(
  response: Response,
  req: IncomingMessage,
  method: string,
  res: ServerResponse,
  detach?: () => void,
): Promise<void> {
  res.statusCode = response.status;
  copyHeaders(response, res);
  prepareConnection(req, res);
  if (method === "HEAD" || !response.body) {
    await response.body?.cancel().catch(() => undefined);
    await finishResponse(req, res, detach);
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
    await finishResponse(req, res, detach);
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
      let detach: (() => void) | undefined;
      try {
        const web = toWebRequest(req, fallbackHost);
        detach = web.detach;
        const response = await options.fetch(web.request);
        await writeWebResponse(response, req, web.request.method, res, detach);
      } catch {
        if (!res.headersSent && !res.destroyed) {
          res.statusCode = 500;
          res.setHeader("content-type", "text/plain; charset=utf-8");
          prepareConnection(req, res);
          res.write("Internal Server Error");
          await finishResponse(req, res, detach);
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
