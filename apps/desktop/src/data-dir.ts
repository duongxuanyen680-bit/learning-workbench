import { constants } from "node:fs";
import { access, cp, lstat, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";

export const DESKTOP_SETTINGS_FILE = "desktop-settings.json";

export interface DataDirState {
  dataDir: string;
  configured: boolean;
}

export type DataDirInspection =
  | { status: "first-launch"; dataDir: string; configured: false; configuredPath: null }
  | { status: "ready"; dataDir: string; configured: true; configuredPath: string }
  | { status: "corrupt-settings"; dataDir: null; configured: false; configuredPath: null; message: string }
  | { status: "missing-offline"; dataDir: null; configured: true; configuredPath: string; message: string }
  | { status: "permission-denied"; dataDir: null; configured: true; configuredPath: string; message: string };

export type MigrateDataDirResult =
  | { ok: true; copied: string[] }
  | { ok: false; message: string };

const MIGRATE_FILES = [
  "workbench-workspace.json",
  "workbench.sqlite",
  "workbench.sqlite-wal",
  "workbench.sqlite-shm",
  "html-registry.json",
  "kaoyan-config.json",
  "kaoyan-pending.json",
] as const;

const MIGRATE_DIRS = ["blobs"] as const;

export function settingsFilePath(userDataDir: string): string {
  return resolve(userDataDir, DESKTOP_SETTINGS_FILE);
}

async function inspectDirectory(configuredPath: string): Promise<Extract<DataDirInspection, { configured: true }>> {
  const unavailable = { dataDir: null, configured: true, configuredPath } as const;
  try {
    const real = await realpath(configuredPath);
    const info = await stat(real);
    if (!info.isDirectory()) {
      return { ...unavailable, status: "missing-offline", message: "配置的指针不是一个目录" };
    }
    await access(real, constants.R_OK | constants.W_OK | constants.X_OK);
    return { status: "ready", dataDir: real, configured: true, configuredPath };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM" || code === "EROFS") {
      return { ...unavailable, status: "permission-denied", message: "没有该数据目录的读写权限" };
    }
    const missing = code === "ENOENT" || code === "ENOTDIR" || code === "ENODEV";
    return { ...unavailable, status: "missing-offline", message: missing ? "数据目录不存在或所在磁盘离线" : "无法访问该数据目录" };
  }
}

async function usableDirectory(candidate: string): Promise<string | null> {
  return (await inspectDirectory(candidate)).dataDir;
}

/** 边界校验：必须是非空绝对路径，且指向当前可读写的已存在目录。通过时返回 realpath。 */
export async function validateDataDir(candidate: unknown): Promise<string | null> {
  if (typeof candidate !== "string" || candidate.trim() === "" || !isAbsolute(candidate)) {
    return null;
  }
  return usableDirectory(resolve(candidate));
}

function parseSettings(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null || !("dataDir" in parsed)) {
      return undefined;
    }
    return parsed.dataDir;
  } catch {
    return undefined;
  }
}

/** 只读检查指针。仅在没有设置文件时使用默认目录。 */
export async function inspectDataDir(userDataDir: string): Promise<DataDirInspection> {
  const corrupt = { status: "corrupt-settings", dataDir: null, configured: false, configuredPath: null } as const;
  let text: string;
  try {
    text = await readFile(settingsFilePath(userDataDir), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { status: "first-launch", dataDir: resolve(userDataDir), configured: false, configuredPath: null };
    }
    return { ...corrupt, message: "无法读取数据目录设置" };
  }
  const rawDataDir = parseSettings(text);
  if (typeof rawDataDir !== "string" || rawDataDir.trim() === "" || !isAbsolute(rawDataDir)) {
    return { ...corrupt, message: "数据目录设置损坏或路径无效" };
  }
  return inspectDirectory(resolve(rawDataDir));
}

/** 兼容旧调用方。启动流程必须直接检查指针状态。 */
export async function readDataDir(userDataDir: string): Promise<DataDirState> {
  const { dataDir, configured } = await inspectDataDir(userDataDir);
  return dataDir === null ? { dataDir: resolve(userDataDir), configured: false } : { dataDir, configured };
}

/** 原子写入指针：同目录临时文件写完并 fsync 后 rename 覆盖。 */
export async function writeDataDir(userDataDir: string, dataDir: string): Promise<void> {
  await mkdir(userDataDir, { recursive: true });
  const target = settingsFilePath(userDataDir);
  const temp = `${target}.${process.pid}.tmp`;
  try {
    await writeFile(temp, `${JSON.stringify({ dataDir }, null, 2)}\n`, { encoding: "utf8", flush: true });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function normalizeForCompare(target: string): string {
  return process.platform === "win32" ? target.toLowerCase() : target;
}

function isNestedPath(parentDir: string, childDir: string): boolean {
  const rel = relative(normalizeForCompare(parentDir), normalizeForCompare(childDir));
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

async function pathExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch {
    return false;
  }
}

/**
 * 将当前数据目录的持久化文件非破坏性复制到新目录（调用前应先关闭 SQLite）。
 * 若目标与源相同、互为父子目录，或目标已存在 workbench.sqlite，则直接拒绝以免覆盖或递归复制。
 */
export async function migrateDataDir(fromDir: string, toDir: string): Promise<MigrateDataDirResult> {
  const fromReal = await usableDirectory(fromDir);
  const toReal = await usableDirectory(toDir);
  if (fromReal === null || toReal === null) {
    return { ok: false, message: "所选位置不是可用的目录" };
  }
  if (normalizeForCompare(fromReal) === normalizeForCompare(toReal)) {
    return { ok: false, message: "目标目录与当前数据目录相同" };
  }
  if (isNestedPath(fromReal, toReal)) {
    return { ok: false, message: "不能迁移到当前数据目录的子目录" };
  }
  if (isNestedPath(toReal, fromReal)) {
    return { ok: false, message: "不能迁移到当前数据目录的上级目录" };
  }
  if (await pathExists(join(toReal, "workbench.sqlite"))) {
    return { ok: false, message: "目标目录已存在工作台数据（workbench.sqlite），请选择空目录或仅切换目录" };
  }

  const created: string[] = [];
  const copied: string[] = [];
  try {
    for (const name of MIGRATE_FILES) {
      const src = join(fromReal, name);
      if (!(await pathExists(src))) {
        continue;
      }
      const dst = join(toReal, name);
      if (await pathExists(dst)) {
        throw new Error(`目标目录已存在 ${name}`);
      }
      await cp(src, dst, { force: false, errorOnExist: true });
      created.push(dst);
      copied.push(name);
    }
    for (const name of MIGRATE_DIRS) {
      const src = join(fromReal, name);
      if (!(await pathExists(src))) {
        continue;
      }
      const dst = join(toReal, name);
      if (await pathExists(dst)) {
        throw new Error(`目标目录已存在 ${name}`);
      }
      await cp(src, dst, { recursive: true, force: false, errorOnExist: true });
      created.push(dst);
      copied.push(name);
    }
    return { ok: true, copied };
  } catch (error) {
    for (const item of created.reverse()) {
      await rm(item, { recursive: true, force: true }).catch(() => undefined);
    }
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `迁移数据失败：${reason}` };
  }
}
