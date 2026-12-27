import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { hasCode, lstatIfPresent, MIRROR_MANIFEST_FILE, writeAtomic } from "./workspace-files";
import { WORKSPACE_LOCK_FILE } from "./workspace-lock";

export const WORKSPACE_META_FILE = "workbench-workspace.json";
export const WORKSPACE_META_VERSION = 1;

export class WorkspaceVersionTooNewError extends Error {
  readonly code = "VERSION_TOO_NEW";
  readonly foundVersion: number;

  constructor(foundVersion: number) {
    super("工作区格式版本高于当前程序支持的版本：" + foundVersion);
    this.name = "WorkspaceVersionTooNewError";
    this.foundVersion = foundVersion;
  }
}

export interface WorkspaceMetadata {
  version: 1;
  workspaceId: string;
  createdAt: string;
  appName: "learning-workbench";
  mirrorDir?: string;
}

export type DirectoryOwnership = "empty" | "workbench" | "stranger-non-empty";

export interface WorkspaceInspection {
  ownership: DirectoryOwnership;
  metadata: WorkspaceMetadata | null;
  versionTooNew: boolean;
  foundVersion?: number;
  corruptMeta?: boolean;
  existingEntries: string[];
  hasMirrorDir: boolean;
  hasMirrorManifest: boolean;
}

export function isValidMirrorDirName(name: string): boolean {
  return typeof name === "string" && name.length > 0 && name.trim() === name &&
    !name.startsWith(".") && !name.endsWith(".") && !name.includes("..") &&
    !/[\/\\<>:"|?*\x00-\x1f\x7f-\x9f]/.test(name) &&
    !/^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³]) *(?:\.|$)/i.test(name);
}

type MetadataInspection = Pick<WorkspaceInspection, "metadata" | "versionTooNew" | "foundVersion" | "corruptMeta">;

async function readMetadata(path: string): Promise<MetadataInspection> {
  const missing = { metadata: null, versionTooNew: false };
  const corrupt = { ...missing, corruptMeta: true };
  const entry = await lstatIfPresent(path);
  if (!entry) return missing;
  if (!entry.isFile()) return corrupt;

  let value: Partial<WorkspaceMetadata>;
  try {
    value = JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (error instanceof SyntaxError) return corrupt;
    if (hasCode(error, "ENOENT")) return missing;
    throw error;
  }
  if (!value || value.appName !== "learning-workbench") return corrupt;
  const { version, workspaceId, createdAt, mirrorDir } = value;
  if (typeof version === "number" && Number.isInteger(version) && version > WORKSPACE_META_VERSION) {
    return { metadata: null, versionTooNew: true, foundVersion: version };
  }
  if (version !== WORKSPACE_META_VERSION ||
      typeof workspaceId !== "string" || !workspaceId.trim() ||
      typeof createdAt !== "string" || !Number.isFinite(Date.parse(createdAt)) ||
      (mirrorDir !== undefined && !isValidMirrorDirName(mirrorDir))) {
    return corrupt;
  }
  return { metadata: value as WorkspaceMetadata, versionTooNew: false };
}

const ignored = new Set([".DS_Store", "Thumbs.db", "desktop.ini", WORKSPACE_LOCK_FILE]);

export async function inspectWorkspaceDirectory(dataDir: string): Promise<WorkspaceInspection> {
  const entries = await readdir(dataDir).catch((error: unknown) => {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  });
  const existingEntries = entries.filter((name) => !ignored.has(name) && !name.startsWith(WORKSPACE_LOCK_FILE + ".stale."));
  const meta = await readMetadata(join(dataDir, WORKSPACE_META_FILE));
  const root = join(dataDir, meta.metadata?.mirrorDir ?? "mirror");
  const hasMirrorDir = (await lstatIfPresent(root))?.isDirectory() ?? false;
  const hasMirrorManifest = hasMirrorDir && !!(await lstatIfPresent(join(root, MIRROR_MANIFEST_FILE)))?.isFile();
  const recognized = meta.metadata || meta.versionTooNew ||
    existingEntries.includes("workbench.sqlite") || existingEntries.includes("main.sqlite");
  return {
    ...meta, existingEntries, hasMirrorDir, hasMirrorManifest,
    ownership: recognized ? "workbench" : existingEntries.length === 0 ? "empty" : "stranger-non-empty",
  };
}

function checkedMetadata(inspection: MetadataInspection): WorkspaceMetadata | null {
  if (inspection.versionTooNew) throw new WorkspaceVersionTooNewError(inspection.foundVersion!);
  if (inspection.corruptMeta) throw new Error("工作区元数据损坏或来自其他应用，已保留原文件");
  return inspection.metadata;
}

export async function ensureWorkspaceMetadata(dataDir: string): Promise<{ metadata: WorkspaceMetadata; created: boolean }> {
  const existing = checkedMetadata(await inspectWorkspaceDirectory(dataDir));
  if (existing) return { metadata: existing, created: false };

  await mkdir(dataDir, { recursive: true });
  const path = join(dataDir, WORKSPACE_META_FILE);
  const metadata: WorkspaceMetadata = {
    version: WORKSPACE_META_VERSION,
    appName: "learning-workbench",
    workspaceId: randomUUID().toLowerCase(),
    createdAt: new Date().toISOString(),
  };
  if (await writeAtomic(path, JSON.stringify(metadata, null, 2) + "\n")) return { metadata, created: true };
  const winner = checkedMetadata(await readMetadata(path));
  if (!winner) throw new Error("工作区元数据在创建期间发生变化");
  return { metadata: winner, created: false };
}

export async function setWorkspaceMirrorDir(dataDir: string, mirrorDir: string): Promise<WorkspaceMetadata> {
  if (!isValidMirrorDirName(mirrorDir)) throw new Error("镜像目录名无效");
  const { metadata } = await ensureWorkspaceMetadata(dataDir);
  if (metadata.mirrorDir === mirrorDir) return metadata;
  const path = join(dataDir, WORKSPACE_META_FILE);
  const updated = { ...metadata, mirrorDir };
  const written = await writeAtomic(path, JSON.stringify(updated, null, 2) + "\n", async () => {
    const current = checkedMetadata(await readMetadata(path));
    return JSON.stringify(current) === JSON.stringify(metadata);
  });
  if (!written) throw new Error("工作区元数据已变更，请重试");
  return updated;
}
