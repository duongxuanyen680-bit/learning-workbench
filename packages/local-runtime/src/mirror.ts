import { createHash } from "node:crypto";
import { mkdir, readdir, readFile, rm, rmdir } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseQueryRow, LivePage, UserData } from "@workbench/domain";
import { hasCode, lstatIfPresent, MIRROR_MANIFEST_FILE, writeAtomic } from "./workspace-files";
import { isValidMirrorDirName } from "./workspace-meta";

export { MIRROR_MANIFEST_FILE };
export const MIRROR_MANIFEST_VERSION = 1;

export type MirrorConflictReason = "unmanaged-existing" | "externally-modified" | "path-type-conflict";

export interface MirrorConflict {
  relativePath: string;
  reason: MirrorConflictReason;
  action: "preserved";
  detail: string;
}

export interface MirrorLegacyPreviewItem {
  relativePath: string;
  status: "same" | "different" | "extra";
}

export interface MirrorStatus {
  mirrorDirName: string;
  rootPath: string;
  lastSyncedAt: string | null;
  lastError: string | null;
  errorCode: string | null;
  bodyPending: boolean;
  conflicts: MirrorConflict[];
  legacyDetected: boolean;
  legacyPreview: MirrorLegacyPreviewItem[];
  writtenCount: number;
  skippedCount: number;
  removedCount: number;
}

export interface MirrorWriter {
  schedule(bodySaved?: boolean): void;
  flush(): Promise<void>;
  rebuild(): Promise<MirrorStatus>;
  getStatus(): MirrorStatus;
  close(): Promise<void>;
}

export type MirrorDataSource = Pick<
  UserData,
  "listPageTree" | "pageMarkdown" | "listVisibleDatabases" | "databaseCsv" | "queryDatabase"
>;

export interface MirrorWriterOptions {
  dataDir: string;
  data: MirrorDataSource;
  debounceMs?: number;
  onStatus?: (status: MirrorStatus) => void;
  workspaceId?: string;
  mirrorDirName?: string;
}

export interface MirrorIndexPage {
  id: string;
  title: string;
  path: string;
}

export interface MirrorIndexDatabase {
  id: string;
  title: string;
  csv: string;
  rows: MirrorIndexPage[];
}

export interface MirrorIndex {
  pages: MirrorIndexPage[];
  databases: MirrorIndexDatabase[];
}

const PAGE_SIZE = 50;
const TEMP_PREFIX = ".tmp-";
const README_TEXT = [
  "# 工作台只读镜像",
  "",
  "此目录由本地工作台自动生成并维护，仅供外部工具只读检索，在此处编辑的文件会被保留并报告冲突，不会写回工作台。",
  "",
  "## 目录结构",
  "",
  "- `index.json`：页面、数据库及数据库行标题与相对路径映射，外部工具可按标题查找对应文件。",
  "- `pages/<pageId>.md`：普通笔记页面的 Markdown 正文（UTF-8，无 BOM）。",
  "- `databases/<databaseId>.csv`：数据库的表格快照（UTF-8，无 BOM）。",
  "- `databases/<databaseId>/rows/<rowId>.md`：数据库每一行对应页面的 Markdown 正文（UTF-8，无 BOM）。",
  "",
].join("\n");

interface FileMeta {
  sha256: string;
  size: number;
  kind: "page" | "database-csv" | "database-row" | "index" | "readme";
}

interface MirrorManifest {
  version: 1;
  workspaceId: string | null;
  updatedAt: string;
  files: Record<string, FileMeta>;
}

type DesiredFiles = Map<string, { text: string; meta: FileMeta }>;

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function matchesLayout(rel: string, kind: FileMeta["kind"]): boolean {
  const parts = rel.split("/");
  if (!parts.every(isValidMirrorDirName)) return false;
  switch (kind) {
    case "index": return rel === "index.json";
    case "readme": return rel === "README.md";
    case "page": return parts.length === 2 && parts[0] === "pages" && parts[1].endsWith(".md");
    case "database-csv": return parts.length === 2 && parts[0] === "databases" && parts[1].endsWith(".csv");
    case "database-row":
      return parts.length === 4 && parts[0] === "databases" && parts[2] === "rows" && parts[3].endsWith(".md");
    default: return false;
  }
}

async function listAllPages(data: MirrorDataSource): Promise<LivePage[]> {
  const items: LivePage[] = [];
  let cursor: string | null = null;
  do {
    const page = await data.listPageTree({ cursor, pageSize: PAGE_SIZE });
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return items;
}

async function listAllDatabases(data: MirrorDataSource): Promise<{ id: string; pageId: string; title: string }[]> {
  const items: { id: string; pageId: string; title: string }[] = [];
  let cursor: string | null = null;
  do {
    const page = await data.listVisibleDatabases({ cursor, pageSize: PAGE_SIZE });
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return items;
}

async function listAllDatabaseRows(data: MirrorDataSource, databaseId: string): Promise<DatabaseQueryRow[]> {
  const items: DatabaseQueryRow[] = [];
  let cursor: string | null = null;
  do {
    const page = await data.queryDatabase(databaseId, { unfiltered: true, pageSize: PAGE_SIZE, cursor });
    if (page === null) {
      return items;
    }
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return items;
}

/** 分页遍历本地 SQLite：不受 exportWorkspace 的 200 条云端上限限制，同时导出数据库行正文与索引。 */
async function collectMirrorSnapshot(data: MirrorDataSource): Promise<DesiredFiles> {
  const desired: DesiredFiles = new Map();
  const index: MirrorIndex = { pages: [], databases: [] };
  const add = (path: string, text: string, kind: FileMeta["kind"]) => {
    if (!matchesLayout(path, kind)) throw new Error("镜像文件路径无效：" + path);
    const bytes = new TextEncoder().encode(text);
    desired.set(path, { text, meta: { sha256: sha256(bytes), size: bytes.length, kind } });
  };

  for (const page of await listAllPages(data)) {
    const rendered = await data.pageMarkdown(page.id);
    if (rendered === null) continue;
    const path = "pages/" + page.id + ".md";
    add(path, rendered.markdown, "page");
    index.pages.push({ id: page.id, title: page.title, path });
  }

  for (const db of await listAllDatabases(data)) {
    const exported = await data.databaseCsv(db.id);
    if (exported === null) continue;
    const csv = "databases/" + db.id + ".csv";
    add(csv, exported.csv, "database-csv");
    const rows: MirrorIndexPage[] = [];
    for (const row of await listAllDatabaseRows(data, db.id)) {
      const rendered = await data.pageMarkdown(row.id);
      if (rendered === null) continue;
      const path = "databases/" + db.id + "/rows/" + row.id + ".md";
      add(path, rendered.markdown, "database-row");
      rows.push({ id: row.id, title: row.title, path });
    }
    index.databases.push({ id: db.id, title: db.title, csv, rows });
  }

  add("README.md", README_TEXT, "readme");
  add("index.json", JSON.stringify(index, null, 2) + "\n", "index");
  return desired;
}

function parseManifest(text: string): MirrorManifest {
  const value: MirrorManifest = JSON.parse(text);
  if (value?.version !== MIRROR_MANIFEST_VERSION ||
      !(value.workspaceId === null || typeof value.workspaceId === "string" && value.workspaceId.trim()) ||
      typeof value.updatedAt !== "string" || !Number.isFinite(Date.parse(value.updatedAt)) ||
      !value.files || typeof value.files !== "object" || Array.isArray(value.files)) {
    throw new Error("镜像清单格式无效");
  }
  for (const [rel, meta] of Object.entries(value.files)) {
    if (!meta || !matchesLayout(rel, meta.kind) || typeof meta.sha256 !== "string" ||
        !/^[a-f0-9]{64}$/.test(meta.sha256) || !Number.isSafeInteger(meta.size) || meta.size < 0) {
      throw new Error("镜像清单包含无效记录：" + rel);
    }
  }
  return value;
}

function conflict(status: MirrorStatus, relativePath: string, reason: MirrorConflictReason): void {
  const details = {
    "unmanaged-existing": "文件或目录不在镜像清单中",
    "externally-modified": "文件内容与上次导出记录不符",
    "path-type-conflict": "路径类型不符或包含链接",
  };
  status.conflicts.push({ relativePath, reason, action: "preserved", detail: details[reason] });
}

// 逐段检查，不能只对末级文件做 lstat，否则会沿父目录的符号链接或联接点写出镜像范围。
async function directoryState(root: string, rel: string, create = false): Promise<"ok" | "missing" | "blocked"> {
  let path = root;
  for (const part of ["", ...rel.split("/").filter(Boolean)]) {
    if (part) path = join(path, part);
    let entry = await lstatIfPresent(path);
    if (!entry && create) {
      await mkdir(path, { recursive: true });
      entry = await lstatIfPresent(path);
    }
    if (!entry) return "missing";
    if (!entry.isDirectory()) return "blocked";
  }
  return "ok";
}

function parentOf(rel: string): string {
  const slash = rel.lastIndexOf("/");
  return slash === -1 ? "" : rel.slice(0, slash);
}

type ManagedFiles = MirrorManifest["files"];

async function previewExisting(
  status: MirrorStatus, desired: DesiredFiles, legacy: boolean, known: ManagedFiles, dirs: Set<string>,
): Promise<void> {
  const queue = [""];
  let remaining = 200;
  for (const dir of queue) {
    let names: string[];
    try {
      names = await readdir(join(status.rootPath, dir));
    } catch (error) {
      if (!dir || dirs.has(dir)) throw error;
      // 未托管目录的内容只用于旧镜像预览，无权读取时仍保留该目录并导出其余文件。
      continue;
    }
    for (const name of names) {
      if ((!dir && name === MIRROR_MANIFEST_FILE) || name.startsWith(TEMP_PREFIX)) continue;
      if (legacy) status.legacyDetected = true;
      const rel = dir ? dir + "/" + name : name;
      const file = desired.get(rel);
      if (!legacy && (file || Object.hasOwn(known, rel))) continue;
      const path = join(status.rootPath, rel);
      const entry = await lstatIfPresent(path);
      if (!entry) continue;
      if (entry.isDirectory()) {
        if (!dirs.has(rel) && !file) conflict(status, rel, "unmanaged-existing");
        if (dirs.has(rel) || legacy) queue.push(rel);
      } else {
        if (!file) conflict(status, rel, "unmanaged-existing");
        if (legacy) {
          const same = file && entry.isFile() && sha256(await readFile(path)) === file.meta.sha256;
          status.legacyPreview.push({ relativePath: rel, status: !file ? "extra" : same ? "same" : "different" });
        }
      }
      if (legacy && --remaining === 0) return;
    }
  }
}

async function cleanDirectories(root: string, dirs: Set<string>, touchedRows: Set<string>): Promise<void> {
  for (const dir of dirs) {
    if (dir.startsWith("databases/") && dir.split("/").length !== 3) continue;
    if (await directoryState(root, dir) !== "ok") continue;
    for (const name of await readdir(join(root, dir))) {
      if (!name.startsWith(TEMP_PREFIX)) continue;
      const path = join(root, dir, name);
      if ((await lstatIfPresent(path))?.isFile()) await rm(path, { force: true });
    }
  }
  for (const rows of touchedRows) {
    for (const dir of [rows, parentOf(rows)]) {
      if (await directoryState(root, dir) !== "ok") continue;
      try {
        await rmdir(join(root, dir));
      } catch (error) {
        if (!hasCode(error, "ENOENT", "ENOTEMPTY", "EEXIST", "EBUSY")) throw error;
      }
    }
  }
}

function reportFailure(status: MirrorStatus, error: unknown, fallback: string): void {
  const code = error instanceof Error && "code" in error ? String(error.code) : "";
  const messages: Record<string, string> = {
    ENOSPC: "磁盘空间不足", EDQUOT: "磁盘配额不足", EROFS: "磁盘只读",
    EPERM: "文件被占用或无权替换", EBUSY: "文件正在使用中", EACCES: "没有写入权限或文件被占用",
    ENODEV: "磁盘已离线", ENOENT: "目录或文件已移走", EIO: "磁盘读写失败",
  };
  status.errorCode = Object.hasOwn(messages, code) ? code : "MIRROR_FAILED";
  status.lastError = Object.hasOwn(messages, code) ? messages[code] : fallback;
}

// unrecorded 保存已写出但清单未能更新的文件，使下一轮仍能认出它们。
async function exportMirror(
  data: MirrorDataSource, status: MirrorStatus, workspaceId: string | null, unrecorded: ManagedFiles,
): Promise<void> {
  const desired = await collectMirrorSnapshot(data);
  const root = status.rootPath;
  if (await directoryState(root, "", true) !== "ok") {
    conflict(status, ".", "path-type-conflict");
    throw new Error("镜像根路径不是普通目录");
  }
  const manifestPath = join(root, MIRROR_MANIFEST_FILE);
  let previous: MirrorManifest | null = null;
  let original: string | undefined;
  const manifestEntry = await lstatIfPresent(manifestPath);
  if (manifestEntry) {
    if (!manifestEntry.isFile()) {
      conflict(status, MIRROR_MANIFEST_FILE, "path-type-conflict");
      throw new Error("镜像清单不是普通文件");
    }
    try {
      original = await readFile(manifestPath, "utf8");
      previous = parseManifest(original);
    } catch (error) {
      reportFailure(status, error, "无法读取镜像清单，已停止同步");
    }
    if (previous?.workspaceId && workspaceId && previous.workspaceId !== workspaceId) {
      throw new Error("镜像清单属于其他工作区，已停止同步");
    }
  }

  const recorded = previous?.files ?? {};
  const prevFiles: ManagedFiles = { ...recorded, ...unrecorded };
  const legacy = !previous && Object.keys(unrecorded).length === 0;
  const nextFiles: ManagedFiles = { ...prevFiles };
  const paths = new Set([...desired.keys(), ...Object.keys(prevFiles)]);
  const dirs = new Set(["", "pages", "databases"]);
  for (const rel of paths) {
    const dir = parentOf(rel);
    dirs.add(dir);
    dirs.add(parentOf(dir));
  }
  await previewExisting(status, desired, legacy, prevFiles, dirs);
  if (status.lastError) return;

  const touchedRows = new Set<string>();
  const syncFile = async (rel: string) => {
    const file = desired.get(rel);
    const old = prevFiles[rel];
    const dir = parentOf(rel);
    const target = join(root, rel);
    const state = await directoryState(root, dir, !!file);
    if (state === "missing") {
      delete nextFiles[rel];
      return;
    }
    const entry = state === "ok" ? await lstatIfPresent(target) : null;
    if (state === "blocked" || (entry && !entry.isFile())) {
      conflict(status, rel, "path-type-conflict");
      return;
    }
    if (!entry) {
      if (!file) {
        delete nextFiles[rel];
        return;
      }
      if (await writeAtomic(target, file.text)) {
        nextFiles[rel] = unrecorded[rel] = file.meta;
        status.writtenCount++;
      } else {
        conflict(status, rel, "unmanaged-existing");
      }
      return;
    }
    if (!old) {
      conflict(status, rel, "unmanaged-existing");
      return;
    }
    const current = sha256(await readFile(target));
    if (file && current === file.meta.sha256) {
      // 上次可能在写出文件后、更新清单前中断。路径已受管且内容相同，补记即可。
      nextFiles[rel] = file.meta;
      status.skippedCount++;
      return;
    }

    const matchesPrevious = async () => sha256(await readFile(target)) === old.sha256;
    if (current !== old.sha256) {
      conflict(status, rel, "externally-modified");
    } else if (!file) {
      await rm(target, { force: true });
      delete nextFiles[rel];
      status.removedCount++;
      if (old.kind === "database-row") touchedRows.add(dir);
    } else if (await writeAtomic(target, file.text, async () =>
      await directoryState(root, dir) === "ok" && !!(await lstatIfPresent(target))?.isFile() && await matchesPrevious()
    )) {
      nextFiles[rel] = unrecorded[rel] = file.meta;
      status.writtenCount++;
    } else {
      conflict(status, rel, "externally-modified");
    }
  };

  // 后续文件被占用时仍要记录此前成功的写入，否则重试会将自己的文件误判为外部改动。
  try {
    for (const rel of paths) await syncFile(rel);
  } catch (error) {
    reportFailure(status, error, "文件写入失败，请检查镜像目录");
  }
  const unchanged = previous && previous.workspaceId === workspaceId &&
    Object.keys(nextFiles).length === Object.keys(recorded).length &&
    Object.entries(nextFiles).every(([rel, meta]) => {
      const old = recorded[rel];
      return old?.sha256 === meta.sha256 && old.size === meta.size && old.kind === meta.kind;
    });
  if (!unchanged) {
    const manifest: MirrorManifest = {
      version: MIRROR_MANIFEST_VERSION, workspaceId, updatedAt: new Date().toISOString(), files: nextFiles,
    };
    const canReplace = original === undefined ? undefined : async () =>
      !!(await lstatIfPresent(manifestPath))?.isFile() && await readFile(manifestPath, "utf8") === original;
    if (!(await writeAtomic(manifestPath, JSON.stringify(manifest, null, 2) + "\n", canReplace))) {
      throw new Error("同步期间镜像清单已变化，已保留现有清单");
    }
  }
  for (const rel of Object.keys(unrecorded)) delete unrecorded[rel];
  if (status.lastError) return;
  await cleanDirectories(root, dirs, touchedRows);
  status.lastSyncedAt = new Date().toISOString();
}

/**
 * 防抖只读镜像：schedule() 合并 debounceMs 内的写入；导出串行单飞，导出期间的新请求在本轮结束后补跑一轮。
 * close() 拒绝新的调度，取消定时器，把尚未导出的变更冲刷一次，并等正在进行的导出结束。
 */
export function createMirrorWriter(options: MirrorWriterOptions): MirrorWriter {
  const mirrorDirName = options.mirrorDirName ?? "mirror";
  if (!isValidMirrorDirName(mirrorDirName)) throw new Error("镜像目录名无效");
  const rootPath = join(options.dataDir, mirrorDirName);
  const emptyStatus = (): MirrorStatus => ({
    mirrorDirName, rootPath, lastSyncedAt: null, lastError: null, errorCode: null, bodyPending: false,
    conflicts: [], legacyDetected: false, legacyPreview: [],
    writtenCount: 0, skippedCount: 0, removedCount: 0,
  });
  const unrecorded: ManagedFiles = {};
  let status = emptyStatus();
  let initialLegacyDetected = false;
  let initialLegacyPreview: MirrorLegacyPreviewItem[] = [];
  const getStatus = (): MirrorStatus => ({
    ...status, conflicts: [...status.conflicts], legacyPreview: [...status.legacyPreview],
  });
  const debounceMs = options.debounceMs ?? 400;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let dirty = true;
  let bodySaved = false;
  let closed = false;

  const cancelTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const runPass = async (): Promise<void> => {
    const next = emptyStatus();
    const includesBody = bodySaved || status.bodyPending;
    bodySaved = false;
    next.lastSyncedAt = status.lastSyncedAt;
    try {
      await exportMirror(options.data, next, options.workspaceId ?? null, unrecorded);
    } catch (error) {
      reportFailure(next, error, "请检查镜像目录和清单是否可用");
    }
    if (next.legacyDetected) {
      initialLegacyDetected = true;
      initialLegacyPreview = next.legacyPreview;
    } else if (initialLegacyDetected) {
      next.legacyDetected = true;
      next.legacyPreview = initialLegacyPreview;
    }
    next.bodyPending = includesBody && !!(next.lastError || next.conflicts.length);
    status = next;
    options.onStatus?.(getStatus());
  };

  const start = (): Promise<void> => {
    if (running !== null) {
      return running;
    }
    running = (async () => {
      do {
        dirty = false;
        await runPass();
      } while (dirty && !closed);
      if (dirty && closed) {
        dirty = false;
        await runPass();
      }
    })().finally(() => {
      running = null;
      if (dirty && !closed) {
        void start();
      }
    });
    return running;
  };

  void start();

  const request = (): void => {
    cancelTimer();
    if (running !== null) {
      dirty = true;
      return;
    }
    void start();
  };

  const settle = async (): Promise<void> => {
    while (running !== null) {
      await running;
    }
  };

  return {
    getStatus,
    async rebuild() {
      if (closed) throw new Error("镜像已关闭");
      request();
      await settle();
      return getStatus();
    },
    schedule(saved = false) {
      if (closed) {
        return;
      }
      bodySaved ||= saved;
      cancelTimer();
      timer = setTimeout(() => {
        timer = null;
        if (!closed) {
          request();
        }
      }, debounceMs);
    },
    async flush() {
      if (!closed && (timer !== null || dirty)) {
        request();
      }
      await settle();
    },
    async close() {
      if (closed) {
        await settle();
        return;
      }
      const pending = timer !== null;
      closed = true;
      cancelTimer();
      if (pending) {
        dirty = true;
      }
      if (running === null && dirty) {
        void start();
      }
      await settle();
    },
  };
}
