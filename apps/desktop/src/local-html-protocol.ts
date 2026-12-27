import type { CustomScheme, Protocol } from "electron";
import { open, readFile, realpath, stat } from "node:fs/promises";
import { basename, dirname, resolve } from "node:path";
import { escapesRoot, isFilesystemRoot, normalizeComparePath, type HtmlEntry } from "./html-registry";

export const LOCAL_HTML_SCHEME = "local-html";

export const LOCAL_HTML_SCHEME_PRIVILEGE: CustomScheme = {
  scheme: LOCAL_HTML_SCHEME,
  privileges: {
    standard: true,
    secure: true,
    supportFetchAPI: true,
    corsEnabled: false,
    stream: true,
  },
};

/** 舱 3 离线 CSP：只允许同源与 data:/blob:，不放行任何 http(s) 外部来源。 */
export const LOCAL_HTML_CSP = [
  "default-src 'self' data: blob:",
  "script-src 'self' 'unsafe-inline' 'unsafe-eval' data: blob:",
  "style-src 'self' 'unsafe-inline' data: blob:",
  "img-src 'self' data: blob:",
  "font-src 'self' data: blob:",
  "media-src 'self' data: blob:",
  "connect-src 'self' data: blob:",
  "worker-src 'self' blob:",
  "frame-src 'self' about: blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

export type HtmlBlockReason =
  | "external-network"
  | "unauthorized-sibling"
  | "disallowed-extension"
  | "path-escape"
  | "method-not-allowed";

export interface HtmlBlockedEvent {
  target: string;
  reason: HtmlBlockReason;
  status: number | null;
  at: string;
}

export interface HtmlBlockedSummary {
  total: number;
  counts: Record<HtmlBlockReason, number>;
  recent: HtmlBlockedEvent[];
}

type BlockInput = Pick<HtmlBlockedEvent, "target" | "reason"> & Partial<Pick<HtmlBlockedEvent, "status" | "at">>;
type BlockListener = (entryId: string, event: BlockInput) => void;

export function emptySummary(): HtmlBlockedSummary {
  return {
    total: 0,
    counts: {
      "external-network": 0,
      "unauthorized-sibling": 0,
      "disallowed-extension": 0,
      "path-escape": 0,
      "method-not-allowed": 0,
    },
    recent: [],
  };
}

function diagnosticTarget(target: string): string {
  try {
    const url = new URL(target);
    return `${url.protocol}//${url.host}${url.pathname}`.slice(0, 240);
  } catch {
    return target.split(/[?#]/, 1)[0].slice(0, 240);
  }
}

export class HtmlBlockedTracker {
  private readonly summaries = new Map<string, HtmlBlockedSummary>();
  private readonly maxRecent = 50;

  record(entryId: string, event: BlockInput): void {
    const id = entryId.toLowerCase();
    const summary = this.summaries.get(id) ?? emptySummary();
    summary.recent[summary.total % this.maxRecent] = {
      target: diagnosticTarget(event.target),
      reason: event.reason,
      status: event.status ?? null,
      at: event.at ?? new Date().toISOString(),
    };
    summary.total++;
    summary.counts[event.reason]++;
    this.summaries.set(id, summary);
  }

  getSummary(entryId: string): HtmlBlockedSummary {
    const summary = this.summaries.get(entryId.toLowerCase());
    if (!summary) return emptySummary();
    const { total, counts, recent } = summary;
    return {
      total,
      counts: { ...counts },
      recent: recent.map((_, i) => ({ ...recent[(total - 1 - i) % this.maxRecent] })),
    };
  }

  clear(entryId: string): void {
    this.summaries.delete(entryId.toLowerCase());
  }
}

const MIME_BY_EXTENSION: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".htm": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".ico": "image/x-icon",
  ".avif": "image/avif",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".mp3": "audio/mpeg",
  ".wav": "audio/wav",
  ".ogg": "audio/ogg",
  ".mp4": "video/mp4",
  ".webm": "video/webm",
  ".pdf": "application/pdf",
  ".wasm": "application/wasm",
  ".vtt": "text/vtt; charset=utf-8",
  ".srt": "text/plain; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".csv": "text/csv; charset=utf-8",
};

const DATA_ASSET_EXTENSIONS = new Set([".json", ".csv"]);
const LOCAL_HTML_ALLOWED_EXTENSIONS = new Set(
  Object.keys(MIME_BY_EXTENSION).filter((ext) => !DATA_ASSET_EXTENSIONS.has(ext)),
);

function withOfflineHeaders(response: Response, method: string): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  headers.set("content-security-policy", LOCAL_HTML_CSP);
  headers.set("x-content-type-options", "nosniff");
  return new Response(method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function notFound(): Response {
  return new Response("Not Found", { status: 404 });
}

/** 先解码并检查所有路径段，拒绝 Windows 盘符和备用数据流。 */
function safeRelativePath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes(":")) return null;
  if (decoded === "/") {
    return "index.html";
  }
  for (const candidate of [pathname, decoded]) {
    if (candidate.includes("\0") || candidate.includes("\\")) {
      return null;
    }
  }
  const segments = decoded.slice(1).split("/");
  if (segments.some((segment) => segment === "" || segment === "." || segment === "..")) {
    return null;
  }
  return segments.join("/");
}

/** 取文件名后缀（小写，含点）；无后缀或点开头的隐藏文件（如 .env）返回空串。 */
function extensionOf(relativePath: string): string {
  const name = relativePath.slice(relativePath.lastIndexOf("/") + 1);
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot).toLowerCase();
}

export function extractLocalHtmlEntryId(rawUrl: string): string | null {
  try {
    const url = new URL(rawUrl);
    if (url.protocol !== `${LOCAL_HTML_SCHEME}:` || url.host === "") {
      return null;
    }
    return url.host.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * 子框导航白名单：
 * - 允许 about:blank
 * - 允许已登记的 local-html://<entryId>/...
 * - 若子框已经在某个 local-html://<currentId> 源内，则只能停在同一个 entryId 源内。
 */
export function isAllowedSubframeNavigationUrl(
  targetUrl: string,
  hasEntry: (id: string) => boolean,
  currentFrameUrl?: string,
): boolean {
  if (targetUrl === "about:blank") {
    return true;
  }
  const targetId = extractLocalHtmlEntryId(targetUrl);
  if (targetId === null || !hasEntry(targetId)) {
    return false;
  }
  if (currentFrameUrl !== undefined && currentFrameUrl !== "") {
    const currentId = extractLocalHtmlEntryId(currentFrameUrl);
    if (currentId !== null && currentId !== targetId) {
      return false;
    }
  }
  return true;
}

function grantedFile(entry: HtmlEntry, rel: string): string | undefined {
  if (entry.kind !== "file" || entry.authMode !== "companion-assets") return undefined;
  const segments = rel.split("/");
  if (segments.length === 2 && segments[0] === "_assets") {
    const name = normalizeComparePath(segments[1]);
    const match = entry.allowedFiles.find((file) => normalizeComparePath(basename(file)) === name);
    if (match) return match;
  }
  const candidate = normalizeComparePath(resolve(dirname(entry.path), rel));
  return entry.allowedFiles.find((file) => normalizeComparePath(file) === candidate);
}

function isDataExtensionAllowed(entry: HtmlEntry, relativePath: string): boolean {
  return entry.allowDataAssets === true || grantedFile(entry, relativePath) !== undefined;
}

// 单文件先做纯字符串授权。禁止通过文件系统探测未授权的同级路径。
async function resolveTarget(entry: HtmlEntry, rel: string, indexRequest: boolean): Promise<
  { path: string } | "unauthorized-sibling" | "path-escape"
> {
  let realRoot: string;
  let candidate: string;
  if (entry.kind === "file") {
    const exact = !rel.includes("/") && normalizeComparePath(rel) === normalizeComparePath(basename(entry.path));
    if (indexRequest && !exact) return "unauthorized-sibling";
    const file = exact ? entry.path : grantedFile(entry, rel);
    if (file) {
      const real = await realpath(file);
      return normalizeComparePath(real) === normalizeComparePath(file) ? { path: real } : "path-escape";
    }
    if (entry.authMode !== "companion-assets" || !entry.assetsDir) return "unauthorized-sibling";

    const root = resolve(entry.assetsDir);
    const mounted = rel.startsWith("_assets/");
    candidate = mounted ? resolve(root, rel.slice("_assets/".length)) : resolve(dirname(entry.path), rel);
    if (escapesRoot(root, candidate)) return mounted ? "path-escape" : "unauthorized-sibling";
    realRoot = await realpath(root);
    if (normalizeComparePath(realRoot) !== normalizeComparePath(root)) return "path-escape";
  } else {
    realRoot = await realpath(entry.path);
    if (normalizeComparePath(realRoot) !== normalizeComparePath(entry.path)) return "path-escape";
    candidate = resolve(realRoot, rel);
    if (escapesRoot(realRoot, candidate)) return "path-escape";
  }

  if (isFilesystemRoot(realRoot)) return "path-escape";
  const real = await realpath(candidate);
  return escapesRoot(realRoot, real) ? "path-escape" : { path: real };
}

function parseRange(header: string, size: number): { start: number; end: number } | null {
  const match = /^bytes=(\d*)-(\d*)$/i.exec(header);
  if (!match || !size || (!match[1] && !match[2])) return null;
  const start = match[1] ? Number(match[1]) : Math.max(0, size - Number(match[2]));
  const end = match[1] && match[2] ? Math.min(Number(match[2]), size - 1) : size - 1;
  return start >= size || start > end ? null : { start, end };
}

async function serveFile(request: Request, path: string, ext: string): Promise<Response> {
  const info = await stat(path);
  if (!info.isFile()) return notFound();
  const { size } = info;
  const headers = new Headers({ "content-type": MIME_BY_EXTENSION[ext], "accept-ranges": "bytes" });
  const range = request.headers.get("range");
  if (range === null) {
    const bytes = request.method === "HEAD" ? null : await readFile(path);
    headers.set("content-length", String(bytes?.byteLength ?? size));
    return new Response(bytes, { headers });
  }

  const slice = parseRange(range, size);
  if (!slice) {
    headers.set("content-range", `bytes */${size}`);
    headers.set("content-length", "0");
    return new Response(null, { status: 416, statusText: "Range Not Satisfiable", headers });
  }
  const { start, end } = slice;
  const length = end - start + 1;
  headers.set("content-range", `bytes ${start}-${end}/${size}`);
  headers.set("content-length", String(length));
  const init = { status: 206, statusText: "Partial Content", headers };
  if (request.method === "HEAD") return new Response(null, init);

  const handle = await open(path, "r");
  try {
    const buf = new Uint8Array(length);
    let offset = 0;
    while (offset < length) {
      const { bytesRead } = await handle.read(buf, offset, length - offset, start + offset);
      if (bytesRead === 0) return notFound();
      offset += bytesRead;
    }
    return new Response(buf, init);
  } finally {
    await handle.close();
  }
}

export async function handleLocalHtmlRequest(
  request: Request,
  lookupEntry: (id: string) => HtmlEntry | null,
  onBlocked?: BlockListener,
): Promise<Response> {
  return withOfflineHeaders(await resolveLocalHtmlRequest(request, lookupEntry, onBlocked), request.method);
}

async function resolveLocalHtmlRequest(
  request: Request,
  lookupEntry: (id: string) => HtmlEntry | null,
  onBlocked?: BlockListener,
): Promise<Response> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }
  if (url.protocol !== `${LOCAL_HTML_SCHEME}:` || !url.host) return notFound();
  const id = url.host.toLowerCase();
  const entry = lookupEntry(id);
  if (!entry) return notFound();

  function block(reason: HtmlBlockReason, response: Response): Response {
    onBlocked?.(id, { target: url.href, reason, status: response.status });
    return response;
  }
  function forbiddenExtension(): Response {
    return block("disallowed-extension", new Response("Forbidden: 该后缀不允许通过 local-html:// 读取", { status: 403 }));
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return block("method-not-allowed", new Response("Method Not Allowed", {
      status: 405, headers: { allow: "GET, HEAD" },
    }));
  }
  const rel = safeRelativePath(url.pathname);
  if (rel === null) return block("path-escape", notFound());
  const ext = extensionOf(rel);
  if (!LOCAL_HTML_ALLOWED_EXTENSIONS.has(ext) &&
      !(DATA_ASSET_EXTENSIONS.has(ext) && isDataExtensionAllowed(entry, rel))) {
    return forbiddenExtension();
  }

  try {
    const target = await resolveTarget(entry, rel, url.pathname === "/");
    if (target === "unauthorized-sibling") {
      return block(target, new Response("Forbidden: 未授权访问该本地资源", { status: 403 }));
    }
    if (target === "path-escape") return block(target, notFound());
    // 目录内的链接也不能借用允许的后缀读取受限文件。
    const actualExt = extensionOf(basename(target.path));
    if (actualExt !== ext && !LOCAL_HTML_ALLOWED_EXTENSIONS.has(actualExt) &&
        !(DATA_ASSET_EXTENSIONS.has(actualExt) && entry.allowDataAssets)) {
      return forbiddenExtension();
    }
    return await serveFile(request, target.path, ext);
  } catch {
    return notFound();
  }
}

export function installLocalHtmlProtocol(
  electronProtocol: Protocol,
  lookupEntry: (id: string) => HtmlEntry | null,
  onBlocked?: BlockListener,
): void {
  electronProtocol.handle(LOCAL_HTML_SCHEME, (request) =>
    handleLocalHtmlRequest(request, lookupEntry, onBlocked),
  );
}
