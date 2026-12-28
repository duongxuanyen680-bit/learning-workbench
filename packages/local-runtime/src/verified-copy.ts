import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, readFile, rename, rm, statfs } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { hasCode } from "./workspace-files";

const CHUNK_BYTES = 1024 * 1024;
const SPACE_MARGIN_BYTES = 32 * 1024 * 1024;
const STAGING_MARKER = "staging.json";
const STAGING_FORMAT = "learning-workbench-staging";

export interface FileDigest {
  size: number;
  sha256: string;
}

/** 测试可替换剩余空间并在单个文件完成后注入故障，生产环境不传。 */
export interface CopyIo {
  freeBytes?: (dir: string) => Promise<number>;
  afterFile?: (path: string) => void | Promise<void>;
}

/** 源文件读取失败，与目标盘写入失败分开处理。 */
export class SourceReadError extends Error {
  override name = "SourceReadError";
}

export function codedError(code: string, message: string, cause?: unknown): Error & { code: string } {
  return Object.assign(new Error(message, { cause }), { code });
}

export async function hashFile(path: string, signal?: AbortSignal): Promise<FileDigest> {
  const file = await open(path, "r");
  try {
    const hash = createHash("sha256");
    const buffer = new Uint8Array(CHUNK_BYTES);
    let size = 0;
    for (;;) {
      signal?.throwIfAborted();
      const { bytesRead } = await file.read(buffer, 0, buffer.length, size);
      if (bytesRead === 0) return { size, sha256: hash.digest("hex") };
      hash.update(buffer.subarray(0, bytesRead));
      size += bytesRead;
    }
  } finally {
    await file.close();
  }
}

/** 逐块复制，落盘后重新读取目标并比对摘要。目标必须不存在。 */
export async function copyVerified(source: string, target: string, signal?: AbortSignal): Promise<FileDigest> {
  let input;
  try {
    input = await open(source, "r");
  } catch (error) {
    throw new SourceReadError("无法读取源文件", { cause: error });
  }
  const hash = createHash("sha256");
  let size = 0;
  try {
    await mkdir(dirname(target), { recursive: true });
    const output = await open(target, "wx", 0o600);
    try {
      const buffer = new Uint8Array(CHUNK_BYTES);
      for (;;) {
        signal?.throwIfAborted();
        const { bytesRead } = await input.read(buffer, 0, buffer.length, size).catch((error: unknown) => {
          throw new SourceReadError("读取源文件时出错", { cause: error });
        });
        if (bytesRead === 0) break;
        const chunk = buffer.subarray(0, bytesRead);
        hash.update(chunk);
        await output.writeFile(chunk);
        size += bytesRead;
      }
      await output.sync();
    } finally {
      await output.close();
    }
  } finally {
    await input.close();
  }
  const expected = { size, sha256: hash.digest("hex") };
  const written = await hashFile(target, signal);
  if (written.size !== expected.size || written.sha256 !== expected.sha256) {
    throw codedError("EIO", "写入后的文件与源文件不一致");
  }
  return expected;
}

export async function writeNewFile(path: string, text: string): Promise<void> {
  const file = await open(path, "wx", 0o600);
  try {
    await file.writeFile(new TextEncoder().encode(text));
    await file.sync();
  } finally {
    await file.close();
  }
}

export async function assertFreeSpace(dir: string, needed: number, io?: CopyIo): Promise<void> {
  let free: number;
  if (io?.freeBytes) {
    free = await io.freeBytes(dir);
  } else {
    const info = await statfs(dir);
    free = Number(info.bavail) * Number(info.bsize);
  }
  if (free < needed + SPACE_MARGIN_BYTES) {
    throw codedError("ENOSPC", "目标磁盘空间不足，至少需要 " +
      Math.ceil((needed + SPACE_MARGIN_BYTES) / 1024 / 1024) + " MB");
  }
}

/** 先登记暂存目录的归属再写入内容，异常退出后才能确认哪些目录可以清理。 */
export async function createStaging(parent: string, prefix: string, owner: string): Promise<string> {
  const dir = join(parent, prefix + randomUUID());
  await mkdir(dir);
  try {
    await writeNewFile(join(dir, STAGING_MARKER), JSON.stringify({ format: STAGING_FORMAT, owner }) + "\n");
  } catch (error) {
    await removeTree(dir).catch(() => undefined);
    throw error;
  }
  return dir;
}

export async function clearStagingMarker(dir: string): Promise<void> {
  await rm(join(dir, STAGING_MARKER), { force: true });
}

/** 只清理带有本程序登记且归属一致的遗留暂存目录。 */
export async function removeStaleStaging(parent: string, prefix: string, owner: string): Promise<void> {
  for (const name of await readdir(parent)) {
    if (!name.startsWith(prefix)) continue;
    const dir = join(parent, name);
    try {
      if (!(await lstat(dir)).isDirectory()) continue;
      const marker = JSON.parse(await readFile(join(dir, STAGING_MARKER), "utf8"));
      if (marker?.format === STAGING_FORMAT && marker.owner === owner) await removeTree(dir);
    } catch {
      // 归属不明的目录原样保留。
    }
  }
}

export function removeTree(path: string): Promise<void> {
  return rm(path, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}

/** Windows 上杀毒或索引程序可能短暂占用刚写完的目录。 */
export async function renameSettled(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (error) {
      if (attempt >= 8 || !hasCode(error, "EPERM", "EACCES", "EBUSY")) throw error;
      await delay(50 * (attempt + 1));
    }
  }
}