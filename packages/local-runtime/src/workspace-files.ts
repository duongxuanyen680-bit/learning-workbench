import { randomUUID } from "node:crypto";
import { link, lstat, open, rename, unlink } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

export const MIRROR_MANIFEST_FILE = ".workbench-manifest.json";

export function hasCode(error: unknown, ...codes: string[]): boolean {
  return error instanceof Error && "code" in error && codes.includes(String(error.code));
}

export async function lstatIfPresent(path: string) {
  try {
    return await lstat(path);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

// 默认只发布到空位。替换已有文件时，在临时文件落盘后再核对所有权。
export async function writeAtomic(
  target: string,
  text: string,
  canReplace?: () => Promise<boolean>,
): Promise<boolean> {
  const temp = join(dirname(target), ".tmp-" + randomUUID());
  const file = await open(temp, "wx");
  let moved = false;
  try {
    try {
      await file.writeFile(new TextEncoder().encode(text));
      await file.sync();
    } finally {
      await file.close();
    }
    if (canReplace) {
      // Windows 上读者或杀毒扫描短暂持有文件时可能拒绝替换；每次重试都重新核对磁盘所有权。
      for (let attempt = 0; ; attempt++) {
        if (!(await canReplace())) return false;
        try {
          await rename(temp, target);
          moved = true;
          break;
        } catch (error) {
          if (attempt >= 30 || !hasCode(error, "EPERM", "EACCES", "EBUSY")) throw error;
          await delay(Math.min(100, 10 * (attempt + 1)));
        }
      }
    } else {
      try {
        await link(temp, target);
      } catch (error) {
        if (hasCode(error, "EEXIST")) return false;
        throw error;
      }
    }
    return true;
  } finally {
    if (!moved) await unlink(temp).catch(() => undefined);
  }
}
