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
  options?: { linkFile?: typeof link },
): Promise<boolean> {
  const bytes = new TextEncoder().encode(text);
  const temp = join(dirname(target), ".tmp-" + randomUUID());
  const file = await open(temp, "wx");
  let moved = false;
  try {
    try {
      await file.writeFile(bytes);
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
        await (options?.linkFile ?? link)(temp, target);
      } catch (error) {
        if (hasCode(error, "EEXIST")) return false;
        if (!hasCode(error, "ENOTSUP", "EOPNOTSUPP", "ENOSYS", "EXDEV", "EINVAL", "EPERM", "EMLINK")) {
          throw error;
        }
        // 不支持硬链接时独占创建，失败时只清理由本次调用创建的文件。
        let created = false;
        try {
          const direct = await open(target, "wx");
          created = true;
          try {
            await direct.writeFile(bytes);
            await direct.sync();
          } finally {
            await direct.close();
          }
          return true;
        } catch (fallbackError) {
          if (!created && hasCode(fallbackError, "EEXIST")) return false;
          if (created) await unlink(target).catch(() => undefined);
          throw fallbackError;
        }
      }
    }
    return true;
  } finally {
    if (!moved) await unlink(temp).catch(() => undefined);
  }
}
