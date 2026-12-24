import type { CustomScheme, Protocol } from "electron";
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

  const fetcher = createAssetsFetcher(whitelistRootOf(entry));
  const response = await fetcher.fetch(request);
  const headers = new Headers(response.headers);
  headers.set("cache-control", "no-store");
  return new Response(request.method === "HEAD" ? null : response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

export function installLocalHtmlProtocol(
  electronProtocol: Protocol,
  lookupEntry: (id: string) => HtmlEntry | null,
): void {
  electronProtocol.handle(LOCAL_HTML_SCHEME, (request) =>
    handleLocalHtmlRequest(request, lookupEntry),
  );
}
