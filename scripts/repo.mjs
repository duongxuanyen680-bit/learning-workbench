import { register } from "node:module";
import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

/** 仓库根目录。 */
export const root = path.resolve(import.meta.dirname, "..");

export const MIGRATIONS_DIR = path.join(root, "worker", "migrations");

let ready = false;

/** 不经过构建，直接加载包里的 TypeScript 源码。source 是包名，或相对仓库根的文件路径。 */
export function loadSource(source) {
  if (!ready) {
    register("./load-ts.mjs", import.meta.url);
    ready = true;
  }
  return import(source.startsWith("@") ? source : pathToFileURL(path.join(root, source)).href);
}

/** 打开网页就载入的全部样式，先后与 main.tsx 里一致。 */
export function webStyles() {
  const src = path.join(root, "apps/web/src");
  return Array.from(readFileSync(path.join(src, "main.tsx"), "utf8").matchAll(/^import "(.+\.css)";$/gm), ([, file]) => readFileSync(path.join(src, file), "utf8")).join("\n");
}
