import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createAssetsFetcher } from "./assets";
import { forUser } from "@workbench/dal";
import { DEFAULT_USER_ID } from "@workbench/domain";
import { createFsObjectStore } from "./fs-object-store";
import { startHttpServer, type FetchHandler, type LocalHttpServer, type StartHttpServerOptions } from "./http-node";
import { applyMigrations } from "./migrate";
import { createMirrorWriter } from "./mirror";
import { createProdHandler, type ProdHandler } from "./prod-handler";
import { openSqliteD1, querySqlite, type SqliteD1 } from "./sqlite-d1";
import { createTestHandler, type LocalHandlerDeps } from "./test-handler";

export { openSqliteD1, querySqlite, type SqliteD1 };
export { applyMigrations };
export { createFsObjectStore };
export { createAssetsFetcher };
export { startHttpServer, type FetchHandler, type LocalHttpServer, type StartHttpServerOptions };
export { createTestHandler, type LocalHandlerDeps };
export { createProdHandler, type ProdHandler };

export { createMirrorWriter, type MirrorWriter, type MirrorWriterOptions } from "./mirror";

const WRITE_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

export interface LocalRuntimeOptions {
  dataDir: string;
  assetsDir: string;
  migrationsDir: string;
  mode: "test" | "prod";
  sqliteFileName?: string;
}

export interface LocalRuntime {
  fetch(request: Request): Promise<Response>;
  runScheduled(now?: number): Promise<void>;
  close(): Promise<void>;
  sqlitePath: string;
}

export async function openLocalRuntime(options: LocalRuntimeOptions): Promise<LocalRuntime> {
  const blobsDir = join(options.dataDir, "blobs");
  await mkdir(blobsDir, { recursive: true });
  const sqlitePath = join(options.dataDir, options.sqliteFileName ?? "main.sqlite");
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
  const mirror = options.mode === "prod"
    ? createMirrorWriter({
        dataDir: options.dataDir,
        data: forUser(db, DEFAULT_USER_ID, deps.objects),
      })
    : null;
  const prod = options.mode === "prod" ? createProdHandler(deps) : null;
  const handler = prod !== null ? prod.fetch : createTestHandler(deps);
  const fetch = async (request: Request): Promise<Response> => {
    const response = await handler(request);
    if (mirror !== null && response.ok && WRITE_METHODS.has(request.method.toUpperCase())) {
      mirror.schedule();
    }
    return response;
  };

  let closed = false;
  return {
    fetch,
    sqlitePath,
    async runScheduled(now?: number) {
      if (closed || prod === null) {
        return;
      }
      await prod.runScheduled(now);
    },
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      if (mirror !== null) {
        await mirror.close();
      }
      db.close();
    },
  };
}
