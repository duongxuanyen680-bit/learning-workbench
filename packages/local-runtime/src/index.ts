import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createAssetsFetcher } from "./assets";
import { forUser } from "@workbench/dal";
import { DEFAULT_USER_ID } from "@workbench/domain";
import { keyedQueue } from "./workspace-files";
import { createFsObjectStore } from "./fs-object-store";
import { startHttpServer, type FetchHandler, type LocalHttpServer, type StartHttpServerOptions } from "./http-node";
import { codedError } from "./verified-copy";
import { applyMigrations, inspectSqliteBeforeOpen, pendingUpgradeCount } from "./migrate";
import {
  createBackup, discardRestored, holdableObjects, readRestoreRecord, restoreBackup, UpgradeBackupError, writeRestoreRecord,
  type BackupOptions, type BackupResult, type BackupSource, type RestoreOptions, type RestoreRecord,
} from "./backup";
import { createMirrorWriter, type MirrorStatus } from "./mirror";
import { acquireWorkspaceLock, canonicalDataDir, normalizeCompareKey, type WorkspaceLockHandle } from "./workspace-lock";
import {
  ensureWorkspaceMetadata, inspectWorkspaceDirectory, isValidMirrorDirName, setWorkspaceMirrorDir,
  WorkspaceVersionTooNewError, type DirectoryOwnership, type WorkspaceInspection,
} from "./workspace-meta";
import { createProdHandler, type ProdHandler } from "./prod-handler";
import { openSqliteD1, querySqlite, sqliteHandle, type SqliteD1 } from "./sqlite-d1";
import { createTestHandler, type LocalHandlerDeps } from "./test-handler";

export { openSqliteD1, querySqlite, type SqliteD1 };
export { applyMigrations, DatabaseCorruptError, SchemaVersionTooNewError, inspectSqliteBeforeOpen } from "./migrate";
export {
  BACKUP_MANIFEST_FILE, BackupDamagedError, configFingerprint, DAILY_KEEP, expiredDailyBackups, hasDailyBackupOn, isBackupData, isInside,
  listBackups, pruneDailyBackups, readRestoreRecord, RESTORE_RECORD_FILE, RESTORE_REPORT_FILE, restoreBackup, sameVolume,
  UpgradeBackupError, verifyBackup, WEEKLY_KEEP, writeRestoreRecord,
  type BackupKind, type BackupManifest, type BackupOptions, type BackupProgress, type BackupResult, type BackupSummary,
  type CoverageItem, type ExternalKind, type RestoreOptions, type RestoreRecord, type RestoreReport,
} from "./backup";
export * from "./workspace-lock";
export * from "./workspace-meta";
export { createFsObjectStore };
export { createAssetsFetcher };
export { startHttpServer, type FetchHandler, type LocalHttpServer, type StartHttpServerOptions };
export { createTestHandler, type LocalHandlerDeps };
export { createProdHandler, type ProdHandler };

export {
  createMirrorWriter, MIRROR_MANIFEST_FILE, MIRROR_MANIFEST_VERSION, type MirrorWriter, type MirrorWriterOptions,
  type MirrorConflictReason, type MirrorConflict, type MirrorLegacyPreviewItem, type MirrorStatus,
} from "./mirror";

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export interface LocalRuntimeOptions {
  dataDir: string;
  assetsDir: string;
  migrationsDir: string;
  mode: "test" | "prod";
  sqliteFileName?: string;
  lock?: WorkspaceLockHandle;
  onMirrorStatus?: (status: MirrorStatus) => void;
  /** 已有数据库需要升级时，先在此位置生成完整备份。备份失败则不升级。 */
  upgradeBackup?: Pick<BackupOptions, "root" | "appVersion" | "io">;
}

export interface LocalRuntime {
  fetch(request: Request): Promise<Response>;
  runScheduled(now?: number): Promise<void>;
  close(): Promise<void>;
  sqlitePath: string;
  readonly workspaceId: string;
  readonly directoryOwnership: DirectoryOwnership;
  readonly mirrorDirName: string;
  getMirrorStatus(): MirrorStatus | null;
  rebuildMirror(): Promise<MirrorStatus | null>;
  switchMirrorDir(mirrorDirName: string): Promise<MirrorStatus | null>;
  /** 本次打开后成功的写入次数，用于判断是否需要再做每日备份。 */
  readonly writeCount: number;
  /** snapshot 在停写窗口结束时完成，之后可以继续写入。关闭运行时会取消未完成的备份。 */
  createBackup(options: Omit<BackupOptions, "signal">): { snapshot: Promise<void>; done: Promise<BackupResult> };
}

export async function openLocalRuntime(options: LocalRuntimeOptions): Promise<LocalRuntime> {
  const inspection = await inspectWorkspaceDirectory(options.dataDir);
  if (inspection.versionTooNew) throw new WorkspaceVersionTooNewError(inspection.foundVersion!);
  await mkdir(options.dataDir, { recursive: true });
  let lock: WorkspaceLockHandle;
  let ownsLock = false;
  if (options.lock !== undefined) {
    const compareKey = normalizeCompareKey(await canonicalDataDir(options.dataDir));
    if (compareKey !== options.lock.compareKey) {
      throw new Error("传入的工作区锁与目标数据目录不匹配");
    }
    lock = options.lock;
  } else {
    const acquired = await acquireWorkspaceLock(options.dataDir);
    if (!acquired.ok) {
      throw Object.assign(new Error("工作区已被其他实例占用"), { code: "WORKSPACE_LOCKED", holder: acquired.holder });
    }
    lock = acquired.handle;
    ownsLock = true;
  }
  try {
    // 检查和获得锁之间，上一实例可能已保存了新的镜像目录或升级了工作区。
    const current = await inspectWorkspaceDirectory(lock.canonicalDir);
    if (current.versionTooNew) throw new WorkspaceVersionTooNewError(current.foundVersion!);
    return await openLockedRuntime(options, current, lock, ownsLock);
  } catch (error) {
    if (ownsLock) {
      await lock.release();
    }
    throw error;
  }
}

async function openLockedRuntime(
  options: LocalRuntimeOptions, inspection: WorkspaceInspection, lock: WorkspaceLockHandle, ownsLock: boolean,
): Promise<LocalRuntime> {
  const dataDir = lock.canonicalDir;
  const sqlitePath = join(dataDir, options.sqliteFileName ?? "main.sqlite");
  inspectSqliteBeforeOpen(sqlitePath, options.migrationsDir);

  const metadata = inspection.metadata ?? (inspection.corruptMeta ? null : (await ensureWorkspaceMetadata(dataDir)).metadata);
  const workspaceId = metadata?.workspaceId ?? randomUUID().toLowerCase();
  let mirrorDirName = metadata?.mirrorDir ?? "mirror";
  const blobsDir = join(dataDir, "blobs");
  await mkdir(blobsDir, { recursive: true });
  const db = openSqliteD1(sqlitePath);
  try {
    if (options.upgradeBackup && pendingUpgradeCount(db, options.migrationsDir) > 0) {
      const source = { handle: sqliteHandle(db), dataDir, workspaceId, quiesce: <T>(task: () => Promise<T>) => task() };
      await createBackup(source, { ...options.upgradeBackup, kind: "upgrade", skipUnchanged: true })
        .catch((error: unknown) => { throw new UpgradeBackupError(error); });
    }
    applyMigrations(db, options.migrationsDir);
  } catch (error) {
    db.close();
    throw error;
  }
  const held = holdableObjects(createFsObjectStore(blobsDir));
  const deps: LocalHandlerDeps = {
    db,
    objects: held.objects,
    assets: createAssetsFetcher(options.assetsDir),
  };
  const newMirror = () => createMirrorWriter({
    dataDir, data: forUser(db, DEFAULT_USER_ID, deps.objects), workspaceId, mirrorDirName,
    onStatus: options.onMirrorStatus,
  });
  let mirror = options.mode === "prod" ? newMirror() : null;
  const prod = options.mode === "prod" ? createProdHandler(deps) : null;
  const handler = prod !== null ? prod.fetch : createTestHandler(deps);
  // 关闭数据库或释放工作区锁前，等待已进入运行时的写入和定时任务。
  const uploads = keyedQueue();
  const pending = new Set<Promise<unknown>>();
  function track<T>(operation: Promise<T>): Promise<T> {
    pending.add(operation);
    return operation.finally(() => pending.delete(operation));
  }
  // 备份取快照时，新写入在此等候，已进入的写入先完成。
  const writes = new Set<Promise<unknown>>();
  let paused: Promise<void> | undefined;
  let writeCount = 0;
  async function admitWrite<T>(operation: () => Promise<T>): Promise<T> {
    while (paused) await paused;
    const running = operation();
    writes.add(running);
    try {
      return await running;
    } finally {
      writes.delete(running);
    }
  }
  const quiesce: BackupSource["quiesce"] = async (snapshot) => {
    while (paused) await paused;
    let resume!: () => void;
    paused = new Promise((resolve) => { resume = resolve; });
    try {
      await Promise.allSettled(writes);
      return await snapshot();
    } finally {
      paused = undefined;
      resume();
    }
  };
  const stopBackups = new AbortController();
  const dispatch = async (request: Request): Promise<Response> => {
    const isWrite = WRITE_METHODS.has(request.method.toUpperCase());
    const response = isWrite ? await admitWrite(() => handler(request)) : await handler(request);
    if (isWrite && response.ok) writeCount++;
    if (mirror !== null && response.ok && isWrite) {
      mirror.schedule(/^\/api\/pages\/[^/]+\/blocks$/.test(new URL(request.url).pathname));
    }
    return response;
  };

  let closing: Promise<void> | undefined;
  let switching = Promise.resolve();
  const close = async () => {
    stopBackups.abort(codedError("CANCELLED", "工作区已关闭，备份已取消"));
    await switching;
    await Promise.allSettled(pending);
    try {
      await mirror?.close();
    } finally {
      try {
        db.close();
      } finally {
        if (ownsLock) {
          await lock.release();
        }
      }
    }
  };

  return {
    async fetch(request) {
      if (closing) return new Response("Workspace closing", { status: 503 });
      // 文件槽的检查、发布、失败清理和 ready 标记必须一起排队，避免后一请求删掉前一笔。
      const match = request.method === "PUT" && /^\/api\/files\/([^/]+)\/content$/.exec(new URL(request.url).pathname);
      if (match) {
        let id: string;
        try { id = decodeURIComponent(match[1]); } catch { return track(dispatch(request)); }
        return track(uploads(id, () => dispatch(request)));
      }
      return track(dispatch(request));
    },
    sqlitePath,
    workspaceId,
    directoryOwnership: inspection.ownership,
    get mirrorDirName() { return mirrorDirName; },
    getMirrorStatus: () => mirror?.getStatus() ?? null,
    async rebuildMirror() {
      if (closing) throw new Error("工作区已关闭");
      await switching;
      return mirror?.rebuild() ?? null;
    },
    async switchMirrorDir(nextName) {
      if (closing) throw new Error("工作区已关闭");
      if (!mirror) throw new Error("仅生产模式可以切换镜像目录");
      if (inspection.corruptMeta) throw new Error("工作区元数据损坏，无法切换镜像目录");
      if (!isValidMirrorDirName(nextName)) throw new Error("镜像目录名无效");
      const result = switching.then(async () => {
        await setWorkspaceMirrorDir(dataDir, nextName);
        await mirror!.close();
        mirrorDirName = nextName;
        mirror = newMirror();
        await mirror.flush();
        return mirror.getStatus();
      });
      switching = result.then(() => undefined, () => undefined);
      return result;
    },
    async runScheduled(now?: number) {
      if (closing || prod === null) return;
      await track(admitWrite(() => prod.runScheduled(now)));
    },
    get writeCount() { return writeCount; },
    createBackup(backupOptions) {
      if (closing) throw new Error("工作区已关闭");
      let snapshotted!: () => void;
      const taken = new Promise<void>((resolve) => { snapshotted = resolve; });
      const release = held.hold();
      const done = track(createBackup({
        handle: sqliteHandle(db), dataDir, workspaceId,
        quiesce: (snapshot) => quiesce(snapshot).finally(snapshotted),
      }, { ...backupOptions, signal: stopBackups.signal }).finally(release));
      return { snapshot: Promise.race([taken, done.then(() => undefined, () => undefined)]), done };
    },
    close: () => closing ??= close(),
  };
}

/** 恢复到空目录，再用当前程序实际打开并读取一次。失败时清除本次放入目标的内容。 */
export async function restoreWorkspace(options: RestoreOptions & { assetsDir: string }): Promise<RestoreRecord> {
  const started = Date.now();
  await restoreBackup(options);
  const { targetDir } = options;
  try {
    const opened = await openLocalRuntime({
      dataDir: targetDir, assetsDir: options.assetsDir, migrationsDir: options.migrationsDir,
      mode: "prod", sqliteFileName: "workbench.sqlite",
    });
    try {
      const response = await opened.fetch(new Request("http://127.0.0.1/api/pages"));
      await response.arrayBuffer();
      if (!response.ok) throw new Error("恢复后的工作区无法读取");
    } finally {
      await opened.close();
    }
    const record = (await readRestoreRecord(targetDir))!;
    record.report.opened = true;
    record.report.durationMs = Date.now() - started;
    await writeRestoreRecord(targetDir, record);
    return record;
  } catch (error) {
    await discardRestored(targetDir).catch(() => undefined);
    throw error;
  }
}
