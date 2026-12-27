import { randomUUID } from "node:crypto";
import { readFileSync, unlinkSync } from "node:fs";
import { open, readFile, realpath, rename, rm, unlink } from "node:fs/promises";
import { hostname } from "node:os";
import { join, resolve } from "node:path";
import process from "node:process";
import { clearInterval, setInterval } from "node:timers";
import { setTimeout as delay } from "node:timers/promises";
import { hasCode, lstatIfPresent, writeAtomic } from "./workspace-files";

export const WORKSPACE_LOCK_FILE = ".workbench.lock";

export interface WorkspaceLockInfo {
  version: 1;
  pid: number;
  instanceId: string;
  hostname: string;
  startedAt: string;
  heartbeatAt: string;
  userDataDir?: string;
}

export interface WorkspaceLockHandle {
  canonicalDir: string;
  compareKey: string;
  lockPath: string;
  info: WorkspaceLockInfo;
  release(): Promise<void>;
}

export type AcquireWorkspaceLockResult =
  | { ok: true; handle: WorkspaceLockHandle }
  | { ok: false; reason: "locked"; holder: WorkspaceLockInfo | null; canonicalDir: string };

const activeLocks = new Map<string, WorkspaceLockHandle>();

export function normalizeCompareKey(canonicalPath: string): string {
  const path = canonicalPath.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  return process.platform === "win32" ? path.toLowerCase() : path;
}

export function canonicalDataDir(dir: string): Promise<string> {
  return realpath(resolve(dir));
}

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return hasCode(error, "EPERM");
  }
}

function parseLock(text: string): WorkspaceLockInfo | null {
  try {
    const value = JSON.parse(text);
    if (value?.version === 1 && Number.isInteger(value.pid) && value.pid > 0 &&
        typeof value.instanceId === "string" && value.instanceId &&
        typeof value.hostname === "string" && value.hostname &&
        typeof value.startedAt === "string" && typeof value.heartbeatAt === "string" &&
        (value.userDataDir === undefined || typeof value.userDataDir === "string")) {
      return value;
    }
  } catch {
    // 排他创建与首次写入之间，读者可能看到不完整的 JSON。
  }
  return null;
}

async function readLock(path: string): Promise<WorkspaceLockInfo | null> {
  try {
    return parseLock(await readFile(path, "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return null;
    throw error;
  }
}

async function inspectLock(path: string) {
  for (let retry = 0; ; retry++) {
    const stat = await lstatIfPresent(path);
    if (!stat) return null;
    if (!stat.isFile()) return { holder: null, alive: true };
    const holder = await readLock(path);
    if (holder) {
      const heartbeat = Date.parse(holder.heartbeatAt);
      const alive = holder.hostname === hostname()
        ? isPidAlive(holder.pid)
        : Date.now() - (Number.isFinite(heartbeat) ? heartbeat : stat.mtimeMs) < 45_000;
      return { holder, alive };
    }
    if (retry === 3) return { holder: null, alive: Date.now() - stat.mtimeMs < 15_000 };
    await delay(50);
  }
}

// 串行复查和移走旧锁，避免两个回收者先后把新持有者的锁也移走。
async function breakStaleLock(path: string): Promise<void> {
  const guard = path + ".stale.guard";
  let file;
  try {
    file = await open(guard, "wx");
  } catch (error) {
    if (!hasCode(error, "EEXIST")) throw error;
    const stat = await lstatIfPresent(guard);
    if (stat?.isFile() && Date.now() - stat.mtimeMs >= 15_000) {
      await rm(guard, { force: true });
    } else {
      await delay(50);
    }
    return;
  }
  try {
    const current = await inspectLock(path);
    if (!current || current.alive) return;
    const stale = path + ".stale." + randomUUID();
    try {
      await rename(path, stale);
    } catch (error) {
      if (hasCode(error, "ENOENT")) return;
      throw error;
    }
    await rm(stale, { force: true }).catch(() => undefined);
  } finally {
    await file.close();
    await rm(guard, { force: true });
  }
}

function maintainLock(
  canonicalDir: string, compareKey: string, lockPath: string, info: WorkspaceLockInfo, heartbeatMs: number,
): WorkspaceLockHandle {
  const instanceId = info.instanceId;
  let releasing: Promise<void> | undefined;
  let heartbeat: Promise<void> | undefined;
  const ownsLock = async () => (await readLock(lockPath))?.instanceId === instanceId;
  const refresh = async () => {
    const heartbeatAt = new Date().toISOString();
    const written = await writeAtomic(lockPath, JSON.stringify({ ...info, heartbeatAt }),
      async () => (await ownsLock()) && !releasing);
    if (written) info.heartbeatAt = heartbeatAt;
    else clearInterval(timer);
  };
  const timer = setInterval(() => {
    if (releasing || heartbeat) return;
    heartbeat = refresh()
      .catch((error) => console.error("[workspace] 更新工作区锁失败", error))
      .finally(() => { heartbeat = undefined; });
  }, heartbeatMs);
  timer.unref();

  const onExit = () => {
    try {
      if (parseLock(readFileSync(lockPath, "utf8"))?.instanceId === instanceId) unlinkSync(lockPath);
    } catch {
      // 退出时无法确认所有权，留给下次启动按 PID 检查。
    }
  };
  process.once("exit", onExit);
  const release = async () => {
    clearInterval(timer);
    await heartbeat;
    process.off("exit", onExit);
    try {
      if (await ownsLock()) await unlink(lockPath);
    } catch (error) {
      if (!hasCode(error, "ENOENT")) throw error;
    } finally {
      activeLocks.delete(compareKey);
    }
  };
  return { canonicalDir, compareKey, lockPath, info, release: () => releasing ??= release() };
}

export async function acquireWorkspaceLock(
  dataDir: string, options: { userDataDir?: string; heartbeatMs?: number } = {},
): Promise<AcquireWorkspaceLockResult> {
  const canonicalDir = await canonicalDataDir(dataDir);
  const compareKey = normalizeCompareKey(canonicalDir);
  const lockPath = join(canonicalDir, WORKSPACE_LOCK_FILE);
  const locked = (holder: WorkspaceLockInfo | null): AcquireWorkspaceLockResult =>
    ({ ok: false, reason: "locked", holder, canonicalDir });

  for (let attempt = 0; attempt < 4; attempt++) {
    const active = activeLocks.get(compareKey);
    if (active) return locked(active.info);
    let file;
    try {
      file = await open(lockPath, "wx");
    } catch (error) {
      if (!hasCode(error, "EEXIST")) throw error;
      const current = await inspectLock(lockPath);
      if (current?.alive) return locked(current.holder);
      if (current) await breakStaleLock(lockPath);
      continue;
    }
    const now = new Date().toISOString();
    const info: WorkspaceLockInfo = {
      version: 1, pid: process.pid, instanceId: randomUUID(), hostname: hostname(),
      startedAt: now, heartbeatAt: now,
      ...(options.userDataDir === undefined ? {} : { userDataDir: options.userDataDir }),
    };
    try {
      try {
        await file.writeFile(new TextEncoder().encode(JSON.stringify(info)));
        await file.sync();
      } finally {
        await file.close();
      }
    } catch (error) {
      await rm(lockPath, { force: true }).catch(() => undefined);
      throw error;
    }
    const handle = maintainLock(canonicalDir, compareKey, lockPath, info, options.heartbeatMs ?? 10_000);
    activeLocks.set(compareKey, handle);
    return { ok: true, handle };
  }
  return locked((await inspectLock(lockPath))?.holder ?? null);
}
