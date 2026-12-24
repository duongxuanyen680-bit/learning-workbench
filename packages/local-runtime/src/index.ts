import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createAssetsFetcher } from "./assets";
import { createFsObjectStore } from "./fs-object-store";
import { startHttpServer, type FetchHandler, type LocalHttpServer, type StartHttpServerOptions } from "./http-node";
import { applyMigrations } from "./migrate";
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

export interface LocalRuntimeOptions {
  dataDir: string;
  assetsDir: string;
  migrationsDir: string;
  mode: "test" | "prod";
  sqliteFileName?: string;
}

export interface LocalRuntime {
  fetch(request: Request): Promise<Response>;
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
  const fetch = options.mode === "test"
    ? createTestHandler(deps)
    : createProdHandler(deps).fetch;

  let closed = false;
  return {
    fetch,
    sqlitePath,
    async close() {
      if (closed) {
        return;
      }
      closed = true;
      db.close();
    },
  };
}
