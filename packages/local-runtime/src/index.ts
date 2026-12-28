import { randomUUID } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createAssetsFetcher } from "./assets";
import { forUser } from "@workbench/dal";
import { DEFAULT_USER_ID } from "@workbench/domain";
import { keyedQueue } from "./workspace-files";
import { createFsObjectStore } from "./fs-object-store";
import { startHttpServer, type FetchHandler, type LocalHttpServer, type StartHttpServerOptions } from "./http-node";
import { applyMigrations, inspectSqliteBeforeOpen } from "./migrate";
import { createMirrorWriter, type MirrorStatus } from "./mirror";
import { acquireWorkspaceLock, canonicalDataDir, normalizeCompareKey, type WorkspaceLockHandle } from "./workspace-lock";
import {
  ensureWorkspaceMetadata, inspectWorkspaceDirectory, isValidMirrorDirName, setWorkspaceMirrorDir,
  WorkspaceVersionTooNewError, type DirectoryOwnership, type WorkspaceInspection,
} from "./workspace-meta";
import { createProdHandler, type ProdHandler } from "./prod-handler";
import { openSqliteD1, querySqlite, type SqliteD1 } from "./sqlite-d1";
import { createTestHandler, type LocalHandlerDeps } from "./test-handler";

export { openSqliteD1, querySqlite, type SqliteD1 };
export { applyMigrations, DatabaseCorruptError, SchemaVersionTooNewError, inspectSqliteBeforeOpen } from "./migrate";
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
    applyMigrations(db, options.migrationsDir);
  } catch (error) {
    db.close();
    throw error;
  }
  const deps: LocalHandlerDeps = {
    db,
    objects: createFsObjectStore(blobsDir),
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
  const dispatch = async (request: Request): Promise<Response> => {
    const response = await handler(request);
    if (mirror !== null && response.ok && WRITE_METHODS.has(request.method.toUpperCase())) {
      mirror.schedule(/^\/api\/pages\/[^/]+\/blocks$/.test(new URL(request.url).pathname));
    }
    return response;
  };

  let closing: Promise<void> | undefined;
  let switching = Promise.resolve();
  const close = async () => {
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
      await track(prod.runScheduled(now));
    },
    close: () => closing ??= close(),
  };
}
