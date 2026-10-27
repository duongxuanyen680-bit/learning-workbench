import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { unstable_dev } from "wrangler";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export async function startLocalWorker() {
  const workerDir = path.join(root, "worker");
  const wranglerBin = path.join(root, "node_modules", ".bin", "wrangler");
  const env = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };
  const persistDir = await mkdtemp(path.join(tmpdir(), "workbench-d1-"));
  execFileSync(
    wranglerBin,
    ["d1", "migrations", "apply", "workbench", "--local", "--persist-to", persistDir, "-c", "wrangler.jsonc"],
    { cwd: workerDir, env, stdio: "pipe" },
  );
  const previous = process.cwd();
  let worker = null;

  async function launch() {
    process.chdir(workerDir);
    try {
      return await unstable_dev("src/test-main.ts", {
        config: "wrangler.jsonc",
        local: true,
        persistTo: persistDir,
        ip: "127.0.0.1",
        port: 0,
        inspectorPort: 0,
        logLevel: "error",
        experimental: {
          disableExperimentalWarning: true,
          testMode: true,
          disableDevRegistry: true,
        },
      });
    } finally {
      process.chdir(previous);
    }
  }

  worker = await launch();
  const server = {
    origin: `http://${worker.address}:${worker.port}`,
    persistDir,
    async pause() {
      if (!worker) {
        return;
      }
      await worker.stop();
      worker = null;
    },
    async resume() {
      if (worker) {
        await worker.stop();
      }
      worker = await launch();
      server.origin = `http://${worker.address}:${worker.port}`;
    },
    async stop() {
      if (worker) {
        await worker.stop();
        worker = null;
      }
      await rm(persistDir, { recursive: true, force: true });
    },
  };
  return server;
}
