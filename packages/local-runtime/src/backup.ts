import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, readdir, readFile, realpath } from "node:fs/promises";
import { dirname, isAbsolute, join, relative } from "node:path";
import { backup as sqliteBackup, type DatabaseSync } from "node:sqlite";
import type { ObjectStore } from "@workbench/domain";
import { resolveInside } from "./fs-object-store";
import {
  inspectSnapshot, listMigrationFiles, measureWorkspace, SchemaVersionTooNewError, type AttachmentRow, type DatabaseFacts,
} from "./migrate";
import { hasCode, lstatIfPresent, replaceFile } from "./workspace-files";
import {
  assertFreeSpace, clearStagingMarker, codedError, copyVerified, createStaging, hashFile, removeStaleStaging,
  removeTree, renameSettled, SourceReadError, writeNewFile, type CopyIo, type FileDigest,
} from "./verified-copy";
import { acquireWorkspaceLock, normalizeCompareKey, type WorkspaceLockHandle } from "./workspace-lock";
import { inspectWorkspaceDirectory, WORKSPACE_META_FILE } from "./workspace-meta";

export const BACKUP_MANIFEST_FILE = "manifest.json";
export const RESTORE_RECORD_FILE = "workbench-restore.json";
export const RESTORE_REPORT_FILE = "restore-report.md";
export const DAILY_KEEP = 7;
export const WEEKLY_KEEP = 4;

const FORMAT = "learning-workbench-backup";
const VERSION = 1;
const DATABASE = "workbench.sqlite";
const DATA = "data";
const PARTIAL = ".partial-";
const RESTORE_STAGING = ".workbench-restore-";
const HTML_REGISTRY = "html-registry.json";
const KAOYAN_CONFIG = "kaoyan-config.json";
const KAOYAN_PENDING = "kaoyan-pending.json";
const CONFIG_FILES = [WORKSPACE_META_FILE, HTML_REGISTRY, KAOYAN_CONFIG, KAOYAN_PENDING, RESTORE_RECORD_FILE];

export type BackupKind = "manual" | "daily" | "upgrade";

export type CoverageStatus = "included" | "rebuild" | "reference" | "unsupported" | "failed";

export interface CoverageItem {
  status: CoverageStatus;
  label: string;
  detail: string;
  path?: string;
}

export interface AttachmentProblem {
  id: string;
  name: string;
  reason: "missing" | "size-mismatch" | "unreadable";
}

export interface BackupManifest {
  format: typeof FORMAT;
  version: typeof VERSION;
  id: string;
  kind: BackupKind;
  createdAt: string;
  durationMs: number;
  appVersion: string;
  workspaceId: string;
  database: DatabaseFacts;
  attachments: { ready: number; problems: AttachmentProblem[] };
  coverage: CoverageItem[];
  files: (FileDigest & { path: string })[];
}

export interface BackupSummary {
  id: string;
  path: string;
  state: "ok" | "damaged";
  kind?: BackupKind;
  createdAt?: string;
  workspaceId?: string;
  bytes?: number;
  attachments?: number;
  problems?: number;
  coverage?: CoverageItem[];
}

export interface BackupProgress {
  done: number;
  total: number;
}

export interface BackupOptions {
  root: string;
  kind: BackupKind;
  appVersion: string;
  signal?: AbortSignal;
  /** 内容与最近一份同类备份一致时不再生成新备份。 */
  skipUnchanged?: boolean;
  onProgress?: (progress: BackupProgress) => void;
  io?: CopyIo;
}

export type BackupResult = { status: "created" | "unchanged"; backup: BackupSummary };

export interface BackupSource {
  handle: DatabaseSync;
  dataDir: string;
  workspaceId: string;
  /** 在没有并发写入时执行快照。附件删除须从快照开始推迟到整份备份结束。 */
  quiesce<T>(snapshot: () => Promise<T>): Promise<T>;
}

export class BackupDamagedError extends Error {
  readonly code = "BACKUP_DAMAGED";
  override name = "BackupDamagedError";
}

export class UpgradeBackupError extends Error {
  readonly code: string;
  override name = "UpgradeBackupError";

  constructor(cause: unknown) {
    super("升级前备份失败，数据库未升级", { cause });
    this.code = cause && typeof cause === "object" && "code" in cause ? String(cause.code) : "WRITE_FAILED";
  }
}

export function isInside(parent: string, child: string): boolean {
  const rel = relative(normalizeCompareKey(parent), normalizeCompareKey(child));
  return rel === "" || (!/^\.\.(?:[/\\]|$)/.test(rel) && !isAbsolute(rel));
}

/** 备份期间推迟附件删除，已删除的键对读取方立即不可见。 */
export function holdableObjects(store: ObjectStore): { objects: ObjectStore; hold(): () => Promise<void> } {
  let holds = 0;
  const deferred = new Set<string>();
  return {
    objects: {
      async put(key, body) {
        await store.put(key, body);
        deferred.delete(key);
      },
      get: async (key) => deferred.has(key) ? null : store.get(key),
      async delete(key) {
        if (holds > 0) deferred.add(key);
        else await store.delete(key);
      },
    },
    hold() {
      holds++;
      return async () => {
        if (--holds > 0) return;
        const keys = [...deferred];
        deferred.clear();
        await Promise.allSettled(keys.map((key) => store.delete(key)));
      };
    },
  };
}

async function readJson(path: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(path, "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT")) return undefined;
    return null;
  }
}

function parseJson(value: string): unknown {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

async function readTextIfPresent(path: string): Promise<string | undefined> {
  return await lstatIfPresent(path) ? readFile(path, "utf8") : undefined;
}

/** 小配置文件的内容摘要。它们不经过数据库写入，每日备份需要单独判断是否变化。 */
export async function configFingerprint(dataDir: string): Promise<string> {
  const hash = createHash("sha256");
  for (const name of CONFIG_FILES) {
    hash.update(JSON.stringify([name, await readTextIfPresent(join(dataDir, name)) ?? null]));
  }
  return hash.digest("hex");
}

function mergeRegistries(current: string, unconfirmed: string): string {
  const active = parseJson(current) as { entries?: unknown } | null;
  const older = parseJson(unconfirmed) as { entries?: unknown } | null;
  if (!Array.isArray(active?.entries) || !Array.isArray(older?.entries)) return current;
  const key = (entry: { path?: unknown } | null) => normalizeCompareKey(text(entry?.path, ""));
  const ids = new Set(active.entries.map((entry) => entry?.id));
  const paths = new Set(active.entries.map(key));
  return JSON.stringify({
    ...active, entries: [...active.entries, ...older.entries.filter((entry) => !ids.has(entry?.id) && !paths.has(key(entry)))],
  });
}

interface ExternalOriginals {
  html?: string;
  kaoyan?: { config?: string; pending?: string };
  /** 当前已有考研配置，上次恢复留下的未确认配置不再生效。 */
  superseded: boolean;
}

/** 合并当前配置和上次恢复后仍未确认的外部登记，连续备份和恢复不会丢失后者。 */
async function readExternals(data: string): Promise<ExternalOriginals> {
  const [html, config, pending, record] = await Promise.all([
    readTextIfPresent(join(data, HTML_REGISTRY)), readTextIfPresent(join(data, KAOYAN_CONFIG)),
    readTextIfPresent(join(data, KAOYAN_PENDING)), readRestoreRecord(data),
  ]);
  const older = record?.pending ?? {};
  const active = config !== undefined || pending !== undefined;
  return {
    html: html !== undefined && older.html !== undefined ? mergeRegistries(html, older.html) : html ?? older.html,
    kaoyan: active ? { config, pending } : older.kaoyan,
    superseded: active && older.kaoyan !== undefined,
  };
}

function text(value: unknown, fallback: string): string {
  return typeof value === "string" && value.trim() ? value : fallback;
}

async function describeCoverage(data: string, ready: number, problems: AttachmentProblem[]): Promise<CoverageItem[]> {
  const items: CoverageItem[] = [
    {
      status: "included", label: "笔记数据库",
      detail: "页面、表格、视图、公式、关联、模板、历史快照、废纸篓、内置复习记录",
    },
    { status: "included", label: "原始附件", detail: `${ready - problems.length} 个，逐个核对大小和 SHA-256` },
    { status: "rebuild", label: "Markdown 镜像", detail: "未包含，恢复后可由数据库重新生成" },
  ];
  for (const problem of problems) {
    const reasons = { missing: "备份前原文件已缺失", "size-mismatch": "原文件大小与记录不符", unreadable: "原文件无法读取" };
    items.push({ status: "failed", label: "附件：" + problem.name, detail: reasons[problem.reason] });
  }

  const externals = await readExternals(data);
  if (externals.html !== undefined) {
    const registry = parseJson(externals.html);
    const entries = (registry as { entries?: unknown } | null)?.entries;
    if (!Array.isArray(entries)) {
      items.push({ status: "failed", label: "网页登记", detail: "登记文件损坏，仅保留原文件" });
    } else {
      items.push({ status: "included", label: "网页登记", detail: `${entries.length} 条，恢复后须确认才会启用` });
      for (const entry of entries) {
        const path = text(entry?.path, "");
        const present = path && await lstatIfPresent(path).catch(() => null);
        items.push({
          status: present ? "reference" : "failed",
          label: "网页：" + text(entry?.title, "未命名"),
          detail: present ? "只记录路径，网页和资源文件需另行备份" : "备份时原路径不可用",
          ...(path ? { path } : {}),
        });
      }
    }
  }
  items.push({ status: "unsupported", label: "网页保存的状态", detail: "网页自身的进度和输入保存在本机浏览器存储中，不随备份恢复" });

  if (externals.kaoyan?.config !== undefined) {
    const config = parseJson(externals.kaoyan.config);
    const path = text((config as { profilePath?: unknown } | null)?.profilePath, "");
    items.push(config === null
      ? { status: "failed", label: "考研配置", detail: "配置文件损坏，仅保留原文件" }
      : {
          status: "reference", label: "考研台账",
          detail: "只记录路径，台账由外部脚本写入，无法保证一致，需另行备份。恢复后须确认才会重新连接",
          ...(path ? { path } : {}),
        });
  }
  if (externals.kaoyan?.pending !== undefined) {
    items.push({ status: "included", label: "待核对的考研写回", detail: "随考研配置一起确认后启用" });
  }
  if (externals.superseded) {
    items.push({ status: "unsupported", label: "上次恢复后未确认的考研配置", detail: "当前已有考研配置，恢复时以当前配置为准" });
  }
  items.push({ status: "unsupported", label: "本机设置", detail: "数据目录位置、备份位置和窗口大小不随备份恢复" });
  return items;
}

function seal(manifest: BackupManifest): string {
  const digest = createHash("sha256").update(JSON.stringify(manifest)).digest("hex");
  return JSON.stringify({ digest, manifest }, null, 2) + "\n";
}

/** 只接受 data 目录内的正斜杠相对路径，避免清单把读写引到备份之外。 */
function safeBackupPath(path: unknown): path is string {
  return typeof path === "string" && path.startsWith(DATA + "/") && !/[\\:\0]/.test(path) &&
    path.split("/").every((part) => part !== "" && part !== "." && part !== "..");
}

export async function readBackupManifest(dir: string): Promise<BackupManifest> {
  let sealed: { digest?: unknown; manifest?: BackupManifest };
  try {
    sealed = JSON.parse(await readFile(join(dir, BACKUP_MANIFEST_FILE), "utf8"));
  } catch (error) {
    if (hasCode(error, "ENOENT", "ENOTDIR")) throw new BackupDamagedError("所选目录不是工作台备份，缺少 manifest.json", { cause: error });
    if (error instanceof SyntaxError) throw new BackupDamagedError("备份清单损坏", { cause: error });
    throw error;
  }
  const manifest = sealed?.manifest;
  if (!manifest || manifest.format !== FORMAT) throw new BackupDamagedError("备份清单损坏或来自其他程序");
  if (Number(manifest.version) > VERSION) throw codedError("VERSION_TOO_NEW", "备份由更新版本的程序生成，请先升级程序");
  if (sealed.digest !== createHash("sha256").update(JSON.stringify(manifest)).digest("hex") ||
      !Array.isArray(manifest.files) || !manifest.files.every((file) => safeBackupPath(file.path)) ||
      !manifest.files.some((file) => file.path === DATA + "/" + DATABASE)) {
    throw new BackupDamagedError("备份清单未通过校验");
  }
  return manifest;
}

function summarize(dir: string, manifest: BackupManifest): BackupSummary {
  return {
    id: manifest.id, path: dir, state: "ok", kind: manifest.kind, createdAt: manifest.createdAt,
    workspaceId: manifest.workspaceId, bytes: manifest.files.reduce((sum, file) => sum + file.size, 0),
    attachments: manifest.attachments.ready, problems: manifest.attachments.problems.length, coverage: manifest.coverage,
  };
}

/** 列表只检查清单和文件大小。完整摘要在恢复时逐个核对。 */
export async function listBackups(root: string): Promise<BackupSummary[]> {
  let names: string[];
  try {
    names = await readdir(root);
  } catch (error) {
    if (hasCode(error, "ENOENT")) return [];
    throw error;
  }
  const found: BackupSummary[] = [];
  for (const name of names) {
    if (!/^\d{8}-\d{6}-(?:manual|daily|upgrade)-[a-f0-9]{8}$/.test(name)) continue;
    const dir = join(root, name);
    try {
      const manifest = await readBackupManifest(dir);
      let intact = true;
      for (const file of manifest.files) {
        const info = await lstatIfPresent(join(dir, file.path));
        if (!info?.isFile() || info.size !== file.size) { intact = false; break; }
      }
      found.push({ ...summarize(dir, manifest), state: intact ? "ok" : "damaged" });
    } catch {
      found.push({ id: name, path: dir, state: "damaged" });
    }
  }
  return found.sort((a, b) => b.id.localeCompare(a.id));
}

function backupName(now: Date, kind: BackupKind): string {
  const two = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}${two(now.getMonth() + 1)}${two(now.getDate())}-` +
    `${two(now.getHours())}${two(now.getMinutes())}${two(now.getSeconds())}-${kind}-${randomUUID().slice(0, 8)}`;
}

function sameContent(files: BackupManifest["files"], previous: BackupManifest, problems: AttachmentProblem[]): boolean {
  if (JSON.stringify(problems) !== JSON.stringify(previous.attachments.problems)) return false;
  const known = new Map(previous.files.filter((file) => !file.path.startsWith(DATA + "/blobs/")).map((file) => [file.path, file.sha256]));
  return known.size === files.length && files.every((file) => known.get(file.path) === file.sha256);
}

async function attachmentProblem(blobs: string, row: AttachmentRow): Promise<AttachmentProblem["reason"] | null> {
  let info;
  try {
    info = await lstatIfPresent(resolveInside(blobs, row.key));
  } catch {
    return "unreadable";
  }
  if (!info?.isFile()) return "missing";
  return info.size === row.size ? null : "size-mismatch";
}

export async function createBackup(source: BackupSource, options: BackupOptions): Promise<BackupResult> {
  const started = Date.now();
  const { signal, io } = options;
  await mkdir(options.root, { recursive: true });
  const root = await realpath(options.root);
  await removeStaleStaging(root, PARTIAL, source.workspaceId);

  const { databaseBytes, attachmentBytes } = measureWorkspace(source.handle);
  await assertFreeSpace(root, databaseBytes, io);

  const staging = await createStaging(root, PARTIAL, source.workspaceId);
  try {
    const data = join(staging, DATA);
    await mkdir(data);
    const database = join(data, DATABASE);
    const files: BackupManifest["files"] = [];
    const record = async (path: string, digest: FileDigest) => {
      files.push({ path: DATA + "/" + path, ...digest });
      await io?.afterFile?.(path);
    };

    // 数据库和小配置文件在同一个停写窗口内取得，附件随后逐个复制。
    const snapshotAt = await source.quiesce(async () => {
      signal?.throwIfAborted();
      const at = new Date();
      await sqliteBackup(source.handle, database, { rate: 4096 }).catch((error: unknown) => {
        if (error && typeof error === "object" && "errcode" in error && error.errcode === 13) {
          throw codedError("ENOSPC", "目标磁盘空间不足", error);
        }
        throw error;
      });
      for (const name of CONFIG_FILES) {
        const path = join(source.dataDir, name);
        if ((await lstatIfPresent(path))?.isFile()) await record(name, await copyVerified(path, join(data, name), signal));
      }
      return at;
    });
    await record(DATABASE, await hashFile(database, signal));

    const { facts, attachments } = inspectSnapshot(database);
    const blobs = join(source.dataDir, "blobs");
    const problems: AttachmentProblem[] = [];
    for (const row of attachments) {
      const reason = await attachmentProblem(blobs, row);
      if (reason) problems.push({ id: row.id, name: row.name, reason });
    }

    if (options.skipUnchanged) {
      const latest = (await listBackups(root)).find((item) =>
        item.state === "ok" && item.workspaceId === source.workspaceId && (options.kind !== "upgrade" || item.kind === "upgrade"));
      if (latest && sameContent(files, await readBackupManifest(latest.path), problems)) {
        if (options.kind === "upgrade") await verifyBackup(latest.path, signal);
        await removeTree(staging);
        return { status: "unchanged", backup: latest };
      }
    }

    await assertFreeSpace(root, attachmentBytes, io);
    const progress = { done: 0, total: attachments.length };
    options.onProgress?.({ ...progress });
    for (const row of attachments) {
      signal?.throwIfAborted();
      const known = problems.find((problem) => problem.id === row.id);
      if (!known || known.reason === "size-mismatch") {
        const target = resolveInside(join(data, "blobs"), row.key);
        try {
          await record("blobs/" + row.key, await copyVerified(resolveInside(blobs, row.key), target, signal));
        } catch (error) {
          if (!(error instanceof SourceReadError)) throw error;
          await removeTree(target);
          if (!known) problems.push({ id: row.id, name: row.name, reason: "unreadable" });
        }
      }
      progress.done++;
      options.onProgress?.({ ...progress });
    }

    const manifest: BackupManifest = {
      format: FORMAT, version: VERSION, id: backupName(snapshotAt, options.kind), kind: options.kind,
      createdAt: snapshotAt.toISOString(), durationMs: Date.now() - started,
      appVersion: options.appVersion, workspaceId: source.workspaceId, database: facts,
      attachments: { ready: attachments.length, problems },
      coverage: await describeCoverage(data, attachments.length, problems), files,
    };
    await writeNewFile(join(staging, BACKUP_MANIFEST_FILE), seal(manifest));
    signal?.throwIfAborted();
    const final = join(root, manifest.id);
    await renameSettled(staging, final);
    await clearStagingMarker(final).catch(() => undefined);
    return { status: "created", backup: summarize(final, manifest) };
  } catch (error) {
    await removeTree(staging).catch(() => undefined);
    throw error;
  }
}

export async function verifyBackup(dir: string, signal?: AbortSignal): Promise<BackupManifest> {
  const manifest = await readBackupManifest(dir);
  for (const file of manifest.files) {
    const info = await lstatIfPresent(join(dir, file.path));
    if (!info?.isFile()) throw new BackupDamagedError("备份缺少文件：" + file.path);
    const digest = await hashFile(join(dir, file.path), signal);
    if (digest.size !== file.size || digest.sha256 !== file.sha256) {
      throw new BackupDamagedError("备份文件损坏：" + file.path);
    }
  }
  return manifest;
}

function localDay(date: Date): string {
  return backupName(date, "daily").slice(0, 8);
}

function weekStart(date: Date): string {
  const day = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  day.setDate(day.getDate() - (day.getDay() + 6) % 7);
  return localDay(day);
}

/** 每日备份保留最近 7 天，另保留最近 4 周中每周最新的一份。手动和升级前备份不在清理范围。 */
export function expiredDailyBackups(backups: BackupSummary[], workspaceId: string): BackupSummary[] {
  const daily = backups.filter((item) => item.state === "ok" && item.kind === "daily" && item.workspaceId === workspaceId)
    .sort((a, b) => b.createdAt!.localeCompare(a.createdAt!));
  const keep = new Set<string>();
  const newestPer = (key: (date: Date) => string, limit: number) => {
    const seen = new Set<string>();
    for (const item of daily) {
      const group = key(new Date(item.createdAt!));
      if (seen.has(group)) continue;
      if (seen.size === limit) break;
      seen.add(group);
      keep.add(item.id);
    }
  };
  newestPer(localDay, DAILY_KEEP);
  newestPer(weekStart, WEEKLY_KEEP);
  return daily.filter((item) => !keep.has(item.id));
}

export async function pruneDailyBackups(root: string, workspaceId: string): Promise<string[]> {
  const removed: string[] = [];
  for (const item of expiredDailyBackups(await listBackups(root), workspaceId)) {
    // 先改名再删除，中断后不会留下看似可用的残缺备份。
    const trash = await createStaging(root, PARTIAL, workspaceId);
    await renameSettled(item.path, join(trash, "expired"));
    await removeTree(trash);
    removed.push(item.id);
  }
  return removed;
}

export function hasDailyBackupOn(backups: BackupSummary[], workspaceId: string, now: Date): boolean {
  return backups.some((item) => item.state === "ok" && item.kind === "daily" && item.workspaceId === workspaceId &&
    localDay(new Date(item.createdAt!)) === localDay(now));
}

export interface RestoreReport {
  restoredAt: string;
  durationMs: number;
  targetDir: string;
  backup: { id: string; kind: BackupKind; createdAt: string; appVersion: string; workspaceId: string };
  files: number;
  bytes: number;
  tables: { name: string; rows: number }[];
  foreignKeyIssues: number;
  attachments: { checked: number; problems: AttachmentProblem[] };
  coverage: CoverageItem[];
  /** 恢复后的目录是否已由当前程序实际打开并读取。 */
  opened: boolean;
}

export type ExternalKind = "html" | "kaoyan";

/** 外部登记原文。确认前不写回原配置文件名，恢复后的库因此不会连接原资料。 */
export interface RestoreRecord {
  version: 1;
  report: RestoreReport;
  pending: { html?: string; kaoyan?: { config?: string; pending?: string } };
}

export interface RestoreOptions {
  backupDir: string;
  targetDir: string;
  migrationsDir: string;
  signal?: AbortSignal;
  onProgress?: (progress: BackupProgress) => void;
  io?: CopyIo;
}

export async function readRestoreRecord(dataDir: string): Promise<RestoreRecord | null> {
  const value = await readJson(join(dataDir, RESTORE_RECORD_FILE)) as RestoreRecord | null | undefined;
  return value?.version === 1 && value.report && value.pending ? value : null;
}

export async function writeRestoreRecord(dataDir: string, record: RestoreRecord): Promise<void> {
  await replaceFile(join(dataDir, RESTORE_RECORD_FILE), JSON.stringify(record, null, 2) + "\n");
  await replaceFile(join(dataDir, RESTORE_REPORT_FILE), renderReport(record.report));
}

const COVERAGE_LABELS: Record<CoverageStatus, string> = {
  included: "已包含", rebuild: "恢复后重建", reference: "仅记录路径", unsupported: "不支持", failed: "失败",
};

function cell(value: string): string {
  return value.replace(/[\r\n]+/g, " ").replaceAll("|", "\\|");
}

function renderReport(report: RestoreReport): string {
  return [
    "# 恢复报告", "",
    `- 备份编号：${report.backup.id}`,
    `- 恢复点：${report.backup.createdAt}`,
    `- 恢复时间：${report.restoredAt}`,
    `- 用时：${(report.durationMs / 1000).toFixed(1)} 秒`,
    `- 恢复目录：${report.targetDir}`,
    `- 逐个核对文件：${report.files} 个，${report.bytes} 字节，SHA-256 一致`,
    `- 数据库完整性：通过。外键异常 ${report.foreignKeyIssues} 条，与备份时一致`,
    `- 附件：核对 ${report.attachments.checked} 个，备份时已有问题 ${report.attachments.problems.length} 个`,
    `- 试打开：${report.opened ? "已由当前程序打开并读取" : "未完成"}`, "",
    "## 记录数", "", "每张表的行数和首尾抽样内容均与备份清单一致。", "",
    "| 表 | 行数 |", "| --- | ---: |",
    ...report.tables.map((table) => `| ${cell(table.name)} | ${table.rows} |`), "",
    "## 覆盖范围", "", "| 状态 | 内容 | 说明 | 路径 |", "| --- | --- | --- | --- |",
    ...report.coverage.map((item) =>
      `| ${COVERAGE_LABELS[item.status]} | ${cell(item.label)} | ${cell(item.detail)} | ${cell(item.path ?? "")} |`), "",
  ].join("\n");
}

/** 目标目录在恢复前必须为空，因此可以安全清除本次恢复放入的条目。 */
async function discardRestored(targetDir: string): Promise<void> {
  const { metadata } = await inspectWorkspaceDirectory(targetDir);
  const names = [DATABASE, DATABASE + "-wal", DATABASE + "-shm", "blobs", WORKSPACE_META_FILE,
    RESTORE_RECORD_FILE, RESTORE_REPORT_FILE, metadata?.mirrorDir ?? "mirror"];
  for (const name of names) await removeTree(join(targetDir, name));
}

async function assertAbsent(path: string): Promise<void> {
  if (await lstatIfPresent(path)) throw codedError("EEXIST", "目标目录在恢复期间出现了其他文件");
}

/** 文件就位、试打开和失败回滚共用同一把目标锁，其他实例不能在中途打开目标目录。 */
export async function restoreBackup(
  options: RestoreOptions, tryOpen: (lock: WorkspaceLockHandle) => Promise<RestoreRecord>,
): Promise<RestoreRecord> {
  const started = Date.now();
  const { signal, io } = options;
  const backupDir = await realpath(options.backupDir);
  const manifest = await readBackupManifest(backupDir);
  const known = listMigrationFiles(options.migrationsDir);
  const unknown = manifest.database.migrations.filter((name) => !known.includes(name));
  if (unknown.length) throw new SchemaVersionTooNewError("备份包含当前程序不识别的数据库版本", unknown);

  const targetDir = await realpath(options.targetDir);
  if (isInside(backupDir, targetDir)) throw codedError("INVALID_TARGET", "不能恢复到备份目录内部");
  const lock = await acquireWorkspaceLock(targetDir);
  if (!lock.ok) throw codedError("LOCKED", "目标目录正在被另一实例使用");
  let staging: string | undefined;
  const placed: string[] = [];
  let complete = false;
  try {
    await removeStaleStaging(targetDir, RESTORE_STAGING, "restore");
    if ((await inspectWorkspaceDirectory(targetDir)).existingEntries.length) {
      throw codedError("INVALID_TARGET", "请选择空目录，恢复不会覆盖已有文件");
    }
    const bytes = manifest.files.reduce((sum, file) => sum + file.size, 0);
    await assertFreeSpace(targetDir, bytes, io);
    staging = await createStaging(targetDir, RESTORE_STAGING, "restore");

    const progress = { done: 0, total: manifest.files.length };
    options.onProgress?.({ ...progress });
    for (const file of manifest.files) {
      signal?.throwIfAborted();
      const digest = await copyVerified(join(backupDir, file.path), join(staging, file.path), signal).catch((error: unknown) => {
        if (error instanceof SourceReadError) throw new BackupDamagedError("备份文件缺失或无法读取：" + file.path, { cause: error });
        throw error;
      });
      if (digest.size !== file.size || digest.sha256 !== file.sha256) {
        throw new BackupDamagedError("备份文件损坏：" + file.path);
      }
      await io?.afterFile?.(file.path);
      progress.done++;
      options.onProgress?.({ ...progress });
    }

    const data = join(staging, DATA);
    const { facts, attachments } = inspectSnapshot(join(data, DATABASE));
    if (JSON.stringify(facts) !== JSON.stringify(manifest.database)) {
      throw new BackupDamagedError("恢复后的记录与备份清单不一致");
    }
    const problems = manifest.attachments.problems;
    let checked = 0;
    for (const row of attachments) {
      if (problems.some((problem) => problem.id === row.id)) continue;
      if (await attachmentProblem(join(data, "blobs"), row)) throw new BackupDamagedError("恢复后缺少附件：" + row.name);
      checked++;
    }

    const { html, kaoyan } = await readExternals(data);
    const record: RestoreRecord = {
      version: 1,
      report: {
        restoredAt: new Date().toISOString(), durationMs: Date.now() - started, targetDir,
        backup: {
          id: manifest.id, kind: manifest.kind, createdAt: manifest.createdAt,
          appVersion: manifest.appVersion, workspaceId: manifest.workspaceId,
        },
        files: manifest.files.length, bytes,
        tables: Object.entries(facts.counts).map(([name, rows]) => ({ name, rows })),
        foreignKeyIssues: facts.foreignKeyIssues,
        attachments: { checked, problems }, coverage: manifest.coverage, opened: false,
      },
      pending: {
        ...(html === undefined ? {} : { html }),
        ...(kaoyan === undefined ? {} : { kaoyan }),
      },
    };

    // 恢复出的副本使用新的工作区编号，后续自动备份和保留策略不会与原库混在一起。
    const metadata = (await inspectWorkspaceDirectory(data)).metadata;
    const place = async (name: string, from: string) => {
      const target = join(targetDir, name);
      await assertAbsent(target);
      await renameSettled(from, target);
      placed.push(target);
    };
    const ready = join(staging, "ready");
    await mkdir(ready);
    await writeRestoreRecord(ready, record);
    await replaceFile(join(ready, WORKSPACE_META_FILE), JSON.stringify({
      version: 1, appName: "learning-workbench", createdAt: metadata?.createdAt ?? new Date().toISOString(),
      ...metadata, workspaceId: randomUUID(),
    }, null, 2) + "\n");
    if (await lstatIfPresent(join(data, "blobs"))) await place("blobs", join(data, "blobs"));
    for (const name of [RESTORE_RECORD_FILE, RESTORE_REPORT_FILE, WORKSPACE_META_FILE]) await place(name, join(ready, name));
    signal?.throwIfAborted();
    // 数据库最后就位，中断时目标目录不会被当成可用工作区。
    await place(DATABASE, join(data, DATABASE));
    await removeTree(staging);
    complete = true;
    return await tryOpen(lock.handle);
  } catch (error) {
    if (complete) await discardRestored(targetDir).catch(() => undefined);
    else for (const path of placed.reverse()) await removeTree(path).catch(() => undefined);
    if (staging) await removeTree(staging).catch(() => undefined);
    throw error;
  } finally {
    await lock.handle.release();
  }
}

/** 备份的 data 目录可供旧程序手动复制，直接打开会改动备份，因此当前程序拒绝。 */
export async function isBackupData(dir: string): Promise<boolean> {
  const sealed = await readJson(join(dirname(dir), BACKUP_MANIFEST_FILE)) as { manifest?: { format?: unknown } } | null | undefined;
  return sealed?.manifest?.format === FORMAT;
}

export async function sameVolume(left: string, right: string): Promise<boolean | null> {
  try {
    const [a, b] = await Promise.all([lstat(await realpath(left)), lstat(await realpath(right))]);
    return a.dev === b.dev;
  } catch {
    return null;
  }
}
