import { randomUUID } from "node:crypto";
import { mkdir, open, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { resolve } from "node:path";

export const RECOVERY_LOG_FILE = "workbench-recovery.log";
const MAX_BYTES = 64 * 1024;
let pendingWrite = Promise.resolve();

export function recoveryLogPath(userDataDir: string): string {
  return resolve(userDataDir, RECOVERY_LOG_FILE);
}

export function sanitizeLogMessage(message: string): string {
  const home = homedir();
  if (home) {
    const escaped = home.replace(/[.*+?^$()|[\]\\]/g, "\\$&");
    const pattern = process.platform === "win32"
      ? new RegExp(escaped.replaceAll("\\\\", "[\\\\/]"), "gi")
      : new RegExp(escaped, "g");
    message = message.replace(pattern, "<HOME>");
  }
  return message.split(/[\r\n\u2028\u2029]+/).map((line) => line.trim()).filter(Boolean).join(" ").slice(0, 300);
}

async function readLines(path: string): Promise<string[]> {
  const file = await open(path, "r");
  try {
    const { size } = await file.stat();
    const bytes = Buffer.alloc(Math.min(size, MAX_BYTES));
    const { bytesRead } = await file.read(bytes, 0, bytes.length, size - bytes.length);
    const lines = bytes.toString("utf8", 0, bytesRead).split(/\r?\n/);
    if (size > MAX_BYTES) lines.shift();
    return lines.filter((line) => line.trim() !== "");
  } finally {
    await file.close();
  }
}

// 调用方只传固定的诊断说明，避免把异常中的用户内容写入日志。
export function appendRecoveryLog(
  userDataDir: string,
  entry: { phase: string; status: string; code?: string; message: string },
): Promise<void> {
  pendingWrite = pendingWrite.then(async () => {
    await mkdir(userDataDir, { recursive: true });
    const path = recoveryLogPath(userDataDir);
    const lines = await readLines(path).catch((error): string[] => {
      if (error.code === "ENOENT") return [];
      throw error;
    });
    lines.push(JSON.stringify({
      at: new Date().toISOString(),
      phase: sanitizeLogMessage(entry.phase),
      status: sanitizeLogMessage(entry.status),
      code: entry.code ? sanitizeLogMessage(entry.code) : undefined,
      message: sanitizeLogMessage(entry.message),
    }));
    let total = 0;
    let start = lines.length;
    while (start > 0) {
      total += Buffer.byteLength(lines[start - 1]) + 1;
      if (total > MAX_BYTES) break;
      start--;
    }
    const temp = path + "." + randomUUID() + ".tmp";
    try {
      await writeFile(temp, lines.slice(start).join("\n") + "\n", { flag: "wx", mode: 0o600 });
      await rename(temp, path);
    } catch (error) {
      await rm(temp, { force: true }).catch(() => undefined);
      throw error;
    }
  }).catch(() => undefined);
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
