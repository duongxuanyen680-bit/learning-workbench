import { randomUUID } from "node:crypto";
import { mkdir, open } from "node:fs/promises";
import { resolve } from "node:path";
import { replaceFile } from "@workbench/local-runtime/workspace-files";

export const RECOVERY_LOG_FILE = "workbench-recovery.log";
const MAX_BYTES = 64 * 1024;
let pendingWrite = Promise.resolve();

export function recoveryLogPath(userDataDir: string): string {
  return resolve(userDataDir, RECOVERY_LOG_FILE);
}

const phases = [
  "inspect", "lock", "open", "write-settings", "rollback", "startup", "window-state",
  "kaoyan-config", "html-registry", "mirror", "database", "renderer", "restart", "close", "purge", "backup", "restore",
] as const;
const statuses = ["failed", "pending", "waiting", "reloading", "recovered", "closing", "scheduled"] as const;
const codes = new Set([
  "ENOENT", "ENOTDIR", "EISDIR", "EEXIST", "ENODEV", "ENOSPC", "EIO", "EDQUOT", "EROFS", "EBUSY",
  "EACCES", "EPERM", "EMFILE", "ENFILE", "SQLITE_FULL", "SQLITE_BUSY", "SQLITE_IOERR",
  "MISSING_OFFLINE", "PERMISSION_DENIED", "LOCKED", "CORRUPT_DB", "VERSION_TOO_NEW", "CORRUPT_SETTINGS",
  "OPEN_FAILED", "CRASH", "UNRESPONSIVE", "LOAD_FAILED", "MIRROR_CONFLICT", "MIRROR_FAILED",
  "WRITE_FAILED", "BACKUP_DAMAGED", "INVALID_TARGET", "UNKNOWN",
]);
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;

type LogEntry = {
  version: string;
  operationId?: string;
  phase: typeof phases[number];
  status: typeof statuses[number];
  code?: string;
};

// 只保留已知字段。旧版自由文本、磁盘上的额外字段和任意异常消息均不进入预览。
function encode(entry: LogEntry, at: string): string | null {
  if (!phases.includes(entry.phase) || !statuses.includes(entry.status) ||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(at)) return null;
  return JSON.stringify({
    at,
    version: /^\d+\.\d+\.\d+$/.test(entry.version) ? entry.version : "unknown",
    operationId: entry.operationId && uuid.test(entry.operationId) ? entry.operationId : randomUUID(),
    phase: entry.phase, status: entry.status,
    code: entry.code ? (codes.has(entry.code) ? entry.code : "UNKNOWN") : undefined,
  });
}

async function readLines(path: string): Promise<string[]> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const bytes = Buffer.alloc(Math.min(size, MAX_BYTES));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, size - bytes.length);
    const lines = bytes.toString("utf8", 0, bytesRead).split(/\r?\n/);
    if (size > MAX_BYTES) lines.shift();
    const clean: string[] = [];
    for (const line of lines) {
      if (!line) continue;
      try {
        const entry = JSON.parse(line);
        const safe = encode(entry, entry.at);
        if (safe) clean.push(safe);
      } catch {
        // 丢弃不完整的诊断行。
      }
    }
    return clean;
  } finally {
    await file.close();
  }
}

export function appendRecoveryLog(userDataDir: string, entry: LogEntry): Promise<void> {
  const line = encode(entry, new Date().toISOString());
  if (!line) return pendingWrite;
  pendingWrite = pendingWrite.then(async () => {
    await mkdir(userDataDir, { recursive: true });
    const path = recoveryLogPath(userDataDir);
    const lines = await readLines(path).catch((error): string[] => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    lines.push(line);
    let total = 0;
    let start = lines.length;
    while (start > 0) {
      total += Buffer.byteLength(lines[start - 1]) + 1;
      if (total > MAX_BYTES) break;
      start--;
    }
    await replaceFile(path, lines.slice(start).join("\n") + "\n");
  }).catch(() => undefined); // 日志不可写不能阻止恢复或释放主库锁。
  return pendingWrite;
}

export function flushRecoveryLog(): Promise<void> {
  return pendingWrite;
}

export async function readRecentRecoveryLog(
  userDataDir: string,
  maxLines = 40,
): Promise<{ logPath: string; lines: string[] }> {
  const logPath = recoveryLogPath(userDataDir);
  await pendingWrite;
  const lines = await readLines(logPath).catch(() => []);
  return { logPath, lines: maxLines > 0 ? lines.slice(-maxLines) : [] };
}
