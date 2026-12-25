import type { CustomScheme, Protocol } from "electron";
import { lstat } from "node:fs/promises";
import { resolve } from "node:path";
import { createAssetsFetcher } from "@workbench/local-runtime";
import { whitelistRootOf, type HtmlEntry } from "./html-registry";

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
  "frame-src 'self' about: data: blob:",
  "object-src 'none'",
  "base-uri 'self'",
  "form-action 'self'",
].join("; ");

/** 舱 3 可通过 local-html:// 读取的静态资源后缀（单文件与目录登记共用）。 */
const LOCAL_HTML_ALLOWED_EXTENSIONS = new Set([
  ".html", ".htm", ".css", ".js", ".mjs", ".svg", ".png", ".jpg", ".jpeg", ".gif", ".webp", ".ico", ".avif",
  ".woff", ".woff2", ".ttf", ".otf", ".mp3", ".wav", ".ogg", ".mp4", ".webm", ".pdf", ".wasm",
]);

function withOfflineHeaders(response: Response, method: string): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  headers.set("content-security-policy", LOCAL_HTML_CSP);
  return new Response(method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

function notFound(): Response {
  return new Response("Not Found", {
    status: 404,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

function methodNotAllowed(): Response {
  return new Response("Method Not Allowed", {
    status: 405,
    headers: { allow: "GET, HEAD", "content-type": "text/plain; charset=utf-8" },
  });
}

function extensionForbidden(): Response {
  return new Response("Forbidden: 该后缀不允许通过 local-html:// 读取", {
    status: 403,
    headers: { "content-type": "text/plain; charset=utf-8" },
  });
}

/**
 * 与 createAssetsFetcher 相同的路径规则：返回解码后的相对路径；null 表示路径非法（交给 fetcher 返回 404）。
 * 根路径 "/" 对应 index.html。
 */
function safeRelativePath(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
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

async function pathEntryExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

function isAllowedLocalHtmlPath(pathname: string): boolean {
  const relativePath = safeRelativePath(pathname);
  return relativePath === null || LOCAL_HTML_ALLOWED_EXTENSIONS.has(extensionOf(relativePath));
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

export async function handleLocalHtmlRequest(
  request: Request,
  lookupEntry: (id: string) => HtmlEntry | null,
): Promise<Response> {
  return withOfflineHeaders(await resolveLocalHtmlRequest(request, lookupEntry), request.method);
}

async function resolveLocalHtmlRequest(
  request: Request,
  lookupEntry: (id: string) => HtmlEntry | null,
): Promise<Response> {
  let url: URL;
  try {
    url = new URL(request.url);
  } catch {
    return new Response("Bad Request", { status: 400 });
  }

  if (url.protocol !== `${LOCAL_HTML_SCHEME}:` || url.host === "") {
    return notFound();
  }

  const entry = lookupEntry(url.host.toLowerCase());
  if (entry === null) {
    return notFound();
  }

  if (request.method !== "GET" && request.method !== "HEAD") {
    return methodNotAllowed();
  }

  // 路径非法时不在这里判定，继续交给 fetcher 按原有沙箱规则返回 404。
  // 非白名单后缀：路径上存在文件或符号链接（含指向根外的符号链接）返回 403；不存在则仍交给 fetcher 返回 404。
  if (!isAllowedLocalHtmlPath(url.pathname)) {
    const relativePath = safeRelativePath(url.pathname);
    if (relativePath !== null && (await pathEntryExists(resolve(whitelistRootOf(entry), relativePath)))) {
      return extensionForbidden();
    }
  }

  const fetcher = createAssetsFetcher(whitelistRootOf(entry));
  return fetcher.fetch(request);
}

export function installLocalHtmlProtocol(
  electronProtocol: Protocol,
  lookupEntry: (id: string) => HtmlEntry | null,
): void {
  electronProtocol.handle(LOCAL_HTML_SCHEME, (request) =>
    handleLocalHtmlRequest(request, lookupEntry),
  );
}
