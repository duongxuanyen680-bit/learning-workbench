import { mkdtemp, rm } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
await register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")).href, import.meta.url);
const { openLocalRuntime, startHttpServer } = await import("@workbench/local-runtime");
const { createTestHandler } = await import("@workbench/local-runtime/testing");

const defaultAssetsDir = path.join(root, "apps", "web", "dist");
const defaultMigrationsDir = path.join(root, "worker", "migrations");

export async function startLocalWorker(options = {}) {
  const ownedDir = !options.persistDir;
  const persistDir = options.persistDir ?? await mkdtemp(path.join(tmpdir(), "workbench-local-"));
  const assetsDir = options.assetsDir ?? defaultAssetsDir;
  const migrationsDir = options.migrationsDir ?? defaultMigrationsDir;

  let runtime = null;
  let httpServer = null;

  async function launch() {
    const nextRuntime = await openLocalRuntime({
      dataDir: persistDir,
      assetsDir,
      migrationsDir,
      testHandler: createTestHandler,
    });
    try {
      const nextHttp = await startHttpServer({
        fetch: nextRuntime.fetch,
        host: "127.0.0.1",
        port: 0,
      });
      runtime = nextRuntime;
      httpServer = nextHttp;
    } catch (error) {
      await nextRuntime.close();
      throw error;
    }
  }

  async function closeActive() {
    const activeHttp = httpServer;
    const activeRuntime = runtime;
    httpServer = null;
    runtime = null;
    if (activeHttp) {
      await activeHttp.close();
    }
    if (activeRuntime) {
      await activeRuntime.close();
    }
  }

  try {
    await launch();
  } catch (error) {
    if (ownedDir) {
      await rm(persistDir, { recursive: true, force: true });
    }
    throw error;
  }

  const server = {
    origin: httpServer.origin,
    persistDir,
    async pause() {
      await closeActive();
    },
    async resume() {
      await closeActive();
      await launch();
      server.origin = httpServer.origin;
    },
    async stop() {
      await closeActive();
      if (ownedDir) {
        await rm(persistDir, { recursive: true, force: true });
      }
    },
  };
  return server;
}
