import process from "node:process";
import { isAbsolute, relative } from "node:path";

/** 用于比较的路径：去掉 Windows 长路径前缀，并在 Windows 上忽略大小写。先用 realpath 取得真实路径。 */
export function normalizeCompareKey(canonicalPath: string): string {
  const path = canonicalPath.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  return process.platform === "win32" ? path.toLowerCase() : path;
}

/** child 是 parent 本身或位于其中。只比较文字，涉及符号链接时调用方先取真实路径。 */
export function isInside(parent: string, child: string): boolean {
  const rel = relative(normalizeCompareKey(parent), normalizeCompareKey(child));
  return rel === "" || (!/^\.\.(?:[/\\]|$)/.test(rel) && !isAbsolute(rel));
}

/**
 * 把 URL 路径换成相对根目录的文件路径，根路径对应 index.html。
 * 编码无效、含空字节、反斜杠、冒号（Windows 盘符和备用数据流）、空段、"." 或 ".." 时返回 null。
 */
export function relativePathFromUrl(pathname: string): string | null {
  let decoded: string;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded === "/") {
    return "index.html";
  }
  if (/[\0\\]/.test(pathname) || /[\0\\:]/.test(decoded)) {
    return null;
  }
  const segments = decoded.slice(1).split("/");
  return segments.some((segment) => segment === "" || segment === "." || segment === "..") ? null : segments.join("/");
}
