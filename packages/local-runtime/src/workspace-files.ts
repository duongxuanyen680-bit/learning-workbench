import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import process from "node:process";
import type { ObjectBody } from "@workbench/domain";
import { access, link, lstat, open, rename, unlink } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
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

// 先按调用顺序入队，再进行异步校验与目录创建。失败不能堵住后续写入。
export function keyedQueue() {
  const queues = new Map<string, Promise<void>>();
  return function enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const running = (queues.get(key) ?? Promise.resolve()).then(task);
    const clear = () => { if (queues.get(key) === tail) queues.delete(key); };
    const tail = running.then(clear, clear);
    queues.set(key, tail);
    return running;
  };
}

const files = keyedQueue();

export function serializeFile<T>(path: string, task: () => Promise<T>): Promise<T> {
  const absolute = resolve(path);
  return files(process.platform === "win32" ? absolute.toLowerCase() : absolute, task);
}

type PublishOptions = {
  linkFile?: typeof link;
  renameFile?: typeof rename;
  platform?: string;
};

// 总等待 880 毫秒。持续读取时每次替换约有一半机会遇到占用，间隔过长会偶尔用尽次数。
const BACKOFF_MS = [10, 20, ...Array<number>(17).fill(50)];

// Windows 的共享冲突也可能映射为 EPERM/EACCES。只对可写普通文件上的疑似占用退避。
// 不用带截断的打开方式探测。只读属性、目录、ACL 拒绝及离线磁盘立即返回。
async function possiblyBusy(error: unknown, target: string, platform: string): Promise<boolean> {
  if (hasCode(error, "EBUSY")) return true;
  if (platform !== "win32" || !hasCode(error, "EPERM", "EACCES")) return false;
  try {
    const info = await lstat(target);
    if (!info.isFile() || !(info.mode & 0o222)) return false;
    await access(dirname(target), constants.W_OK);
    await access(target, constants.W_OK);
    const probe = await open(target, "r+");
    await probe.close();
    return true;
  } catch (probeError) {
    return hasCode(probeError, "EBUSY");
  }
}

async function stage(handle: Awaited<ReturnType<typeof open>>, body: ObjectBody): Promise<void> {
  if (body instanceof Uint8Array) {
    await handle.writeFile(body);
  } else if (body instanceof ArrayBuffer) {
    await handle.writeFile(new Uint8Array(body));
  } else {
    const reader = body.getReader();
    try {
      for (;;) {
        const next = await reader.read();
        if (next.done) {
          break;
        }
        if (next.value && next.value.byteLength > 0) {
          await handle.writeFile(next.value);
        }
      }
    } finally {
      await reader.cancel().catch(() => undefined);
    }
  }
}

async function publishFile(
  target: string, bytes: ObjectBody, canReplace: (() => Promise<boolean>) | undefined,
  options: PublishOptions,
): Promise<boolean> {
  const temp = join(dirname(target), ".tmp-" + randomUUID());
  const file = await open(temp, "wx", 0o600);
  let moved = false;
  try {
    try {
      await stage(file, bytes);
      await file.sync();
    } finally {
      await file.close();
    }
    if (canReplace) {
      for (let attempt = 0; ; attempt++) {
        if (!(await canReplace())) return false;
        try {
          await (options.renameFile ?? rename)(temp, target);
          moved = true;
          break;
        } catch (error) {
          if (attempt >= BACKOFF_MS.length ||
              !(await possiblyBusy(error, target, options.platform ?? process.platform))) throw error;
          await delay(BACKOFF_MS[attempt]);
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
          const direct = await open(target, "wx", 0o600);
          created = true;
          try {
            await stage(direct, bytes);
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

// 镜像和工作区元数据默认只发布到空位。替换前须复核所有权。
export function writeAtomic(
  target: string, text: string, canReplace?: () => Promise<boolean>, options: PublishOptions = {},
): Promise<boolean> {
  return serializeFile(target, () => publishFile(target, new TextEncoder().encode(text), canReplace, options));
}

// 应用拥有的目标允许替换。流只消费一次，任何错误都不会重放业务操作。
export function replaceFile(
  target: string, content: string | ObjectBody,
  options: { prepare?: () => Promise<void>; check?: () => Promise<void> } = {},
): Promise<void> {
  return serializeFile(target, async () => {
    await options.prepare?.();
    const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
    await publishFile(target, bytes, async () => {
      await options.check?.();
      return true;
    }, {});
  });
}
