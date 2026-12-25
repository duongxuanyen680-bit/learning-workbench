import { readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";

const MIME_BY_EXTENSION: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json",
  map: "application/json",
  txt: "text/plain; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  ico: "image/x-icon",
  wasm: "application/wasm",
  woff: "font/woff",
  woff2: "font/woff2",
  ttf: "font/ttf",
  otf: "font/otf",
  pdf: "application/pdf",
  avif: "image/avif",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  ogg: "audio/ogg",
  mp4: "video/mp4",
  webm: "video/webm",
};

function mimeOf(file: string): string {
  const dot = file.lastIndexOf(".");
  const ext = dot === -1 ? "" : file.slice(dot + 1).toLowerCase();
  return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

function notFound(): Response {
  return new Response("Not Found", { status: 404, headers: { "content-type": "text/plain; charset=utf-8" } });
}

function escapes(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

// 返回相对 assetsDir 的安全路径；null 表示路径非法。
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

export function createAssetsFetcher(assetsDir: string): {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
} {
  const root = resolve(assetsDir);
  return {
    async fetch(input, init) {
      const request = new Request(input, init);
      if (request.method !== "GET" && request.method !== "HEAD") {
        return new Response("Method Not Allowed", { status: 405, headers: { allow: "GET, HEAD" } });
      }
      const rel = safeRelativePath(new URL(request.url).pathname);
      if (rel === null) {
        return notFound();
      }
      const target = resolve(root, rel);
      if (escapes(root, target)) {
        return notFound();
      }
      let bytes: Uint8Array;
      try {
        const [realRootDir, realTarget] = await Promise.all([realpath(root), realpath(target)]);
        if (escapes(realRootDir, realTarget) || !(await stat(realTarget)).isFile()) {
          return notFound();
        }
        bytes = await readFile(realTarget);
      } catch {
        return notFound();
      }
      const headers = new Headers({
        "content-type": mimeOf(target),
        "content-length": String(bytes.byteLength),
        "x-content-type-options": "nosniff",
      });
      return new Response(request.method === "HEAD" ? null : bytes, { status: 200, headers });
    },
  };
}
