import { register } from "node:module";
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
