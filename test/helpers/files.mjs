import { existsSync } from "node:fs";
import { readdir } from "node:fs/promises";
import path from "node:path";
import { sha256File } from "../../scripts/pack-info.mjs";

/** 目录里每个文件的 SHA-256，键用 / 分隔，不看子目录本身。目录不存在时为空。 */
export async function fileDigests(dir) {
  const all = existsSync(dir) ? await treeSha256(dir) : {};
  return Object.fromEntries(Object.entries(all).filter(([name]) => !name.endsWith("/")));
}

/** 同 fileDigests，另外记下子目录和符号链接。前后相等说明目录完全没有改动。 */
export async function treeSha256(dir) {
  const out = {};
  for (const entry of await readdir(dir, { recursive: true, withFileTypes: true })) {
    const full = path.join(entry.parentPath, entry.name);
    const rel = path.relative(dir, full).replaceAll("\\", "/");
    if (entry.isDirectory()) out[rel + "/"] = "dir";
    else out[rel] = entry.isSymbolicLink() ? "symlink" : sha256File(full);
  }
  return out;
}
