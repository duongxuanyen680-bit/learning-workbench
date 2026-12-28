import {
  assertFreeSpace, copyVerified, createStaging, removeStaleStaging, removeTree, renameSettled, type CopyIo,
} from "@workbench/local-runtime/verified-copy";
import { replaceFile } from "@workbench/local-runtime/workspace-files";
import { constants } from "node:fs";
import { access, lstat, mkdir, readdir, readFile, realpath, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";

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

const MIGRATE_DATABASE = "workbench.sqlite";
const MIGRATE_FILES = [
  "workbench-workspace.json",
  "html-registry.json",
  "kaoyan-config.json",
  "kaoyan-pending.json",
  "workbench-restore.json",
  "restore-report.md",
];
const MIGRATE_STAGING = ".workbench-migrate-";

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
  const target = settingsFilePath(userDataDir);
  await replaceFile(target, JSON.stringify({ dataDir }, null, 2) + "\n", {
    prepare: async () => { await mkdir(userDataDir, { recursive: true }); },
  });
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

/** 列出附件的相对路径和大小。未写完的临时文件不属于资料，不复制。 */
async function listAttachments(root: string, prefix: string): Promise<{ path: string; size: number }[]> {
  const found: { path: string; size: number }[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const path = join(prefix, entry.name);
    if (entry.isDirectory()) found.push(...await listAttachments(root, path));
    else if (!entry.isFile()) throw new Error("附件目录包含链接或特殊文件，无法安全复制");
    else if (!entry.name.startsWith(".tmp-")) found.push({ path, size: (await stat(join(root, path))).size });
  }
  return found;
}

/**
 * 将当前数据目录的持久化文件非破坏性复制到新目录（调用前应先关闭 SQLite）。
 * 若目标与源相同、互为父子目录，或目标已存在 workbench.sqlite，则直接拒绝以免覆盖或递归复制。
 * 文件先进入登记过的暂存目录并核对摘要，全部通过后才就位，数据库最后就位。
 */
export async function migrateDataDir(fromDir: string, toDir: string, io?: CopyIo): Promise<MigrateDataDirResult> {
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

  let staging: string | undefined;
  const placed: string[] = [];
  try {
    const log = await stat(join(fromReal, MIGRATE_DATABASE + "-wal")).catch((error: NodeJS.ErrnoException) => {
      if (error.code === "ENOENT") return null;
      throw error;
    });
    if (log && log.size > 0) {
      throw new Error("数据库还有未合并的日志，请重新打开工作台后再试");
    }
    const files: { path: string; size: number }[] = [];
    const tops: string[] = [];
    for (const name of MIGRATE_FILES) {
      if (!(await pathExists(join(fromReal, name)))) continue;
      files.push({ path: name, size: (await stat(join(fromReal, name))).size });
      tops.push(name);
    }
    if (await pathExists(join(fromReal, "blobs"))) {
      files.push(...await listAttachments(fromReal, "blobs"));
      tops.push("blobs");
    }
    if (await pathExists(join(fromReal, MIGRATE_DATABASE))) {
      files.push({ path: MIGRATE_DATABASE, size: (await stat(join(fromReal, MIGRATE_DATABASE))).size });
      tops.push(MIGRATE_DATABASE);
    }
    for (const name of tops) {
      if (await pathExists(join(toReal, name))) throw new Error(`目标目录已存在 ${name}`);
    }
    await removeStaleStaging(toReal, MIGRATE_STAGING, "migrate");
    await assertFreeSpace(toReal, files.reduce((sum, file) => sum + file.size, 0), io);
    staging = await createStaging(toReal, MIGRATE_STAGING, "migrate");
    const data = join(staging, "data");
    await mkdir(data);
    if (tops.includes("blobs")) await mkdir(join(data, "blobs"));
    for (const file of files) {
      await mkdir(dirname(join(data, file.path)), { recursive: true });
      await copyVerified(join(fromReal, file.path), join(data, file.path));
      await io?.afterFile?.(file.path);
    }
    for (const name of tops) {
      const target = join(toReal, name);
      if (await pathExists(target)) throw new Error(`目标目录已存在 ${name}`);
      await renameSettled(join(data, name), target);
      placed.push(target);
    }
    await removeTree(staging).catch(() => undefined);
    return { ok: true, copied: tops };
  } catch (error) {
    for (const item of placed.reverse()) await removeTree(item).catch(() => undefined);
    if (staging) await removeTree(staging).catch(() => undefined);
    const reason = error instanceof Error ? error.message : String(error);
    return { ok: false, message: `迁移数据失败：${reason}` };
  }
}
