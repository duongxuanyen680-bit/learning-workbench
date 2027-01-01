import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadSource, MIGRATIONS_DIR, root } from "./repo.mjs";

const defaultAssetsDir = path.join(root, "apps", "web", "dist");

/** 设了这个变量就用指定的 Rust 服务程序，没设就用 TypeScript 实现。两边跑同一套接口测试。 */
const rustServer = process.env.WORKBENCH_RUST_SERVER;

const open = rustServer ? openRust : await openTypeScript();

async function openTypeScript() {
  const { openLocalRuntime, startHttpServer } = await loadSource("@workbench/local-runtime");
  const { createTestHandler } = await loadSource("@workbench/local-runtime/testing");
  return async ({ dataDir, assetsDir, migrationsDir }) => {
    const runtime = await openLocalRuntime({ dataDir, assetsDir, migrationsDir, testHandler: createTestHandler });
    try {
      const http = await startHttpServer({ fetch: runtime.fetch, host: "127.0.0.1", port: 0 });
      return {
        origin: http.origin,
        async close() {
          await http.close();
          await runtime.close();
        },
      };
    } catch (error) {
      await runtime.close();
      throw error;
    }
  };
}

async function openRust({ dataDir, assetsDir, migrationsDir }) {
  const child = spawn(rustServer, [dataDir, assetsDir, migrationsDir, "--testing"], { stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("exit", resolve);
  });
  const origin = await Promise.race([
    new Promise((resolve) => child.stdout.once("data", (chunk) => resolve(String(chunk).trim()))),
    exited.then((code) => { throw new Error(`Rust server exited with ${code}`); }),
  ]);
  return {
    origin,
    async close() {
      child.stdin.end();
      await exited;
    },
  };
}

export async function startLocalWorker(options = {}) {
  const ownedDir = !options.persistDir;
  const persistDir = options.persistDir ?? await mkdtemp(path.join(tmpdir(), "workbench-local-"));
  const assetsDir = options.assetsDir ?? defaultAssetsDir;
  const migrationsDir = options.migrationsDir ?? MIGRATIONS_DIR;

  let active = null;

  async function launch() {
    active = await open({ dataDir: persistDir, assetsDir, migrationsDir });
  }

  async function closeActive() {
    const closing = active;
    active = null;
    await closing?.close();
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
    origin: active.origin,
    persistDir,
    async pause() {
      await closeActive();
    },
    async resume() {
      await closeActive();
      await launch();
      server.origin = active.origin;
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
