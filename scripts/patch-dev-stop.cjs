/**
 * Wrangler 3.114.17 starts the dev esbuild service inside build(), then returns
 * a cleanup that calls stopWatching immediately. stop() can run while that
 * build is still in flight (a reload overlapping teardown), so stopWatching is
 * still empty, the context stays referenced, and the test process never exits.
 * Cleanup waits for that build, then disposes. A torn-down bundler does not
 * start another service after stop().
 *
 * A file-watch reload pauses the proxy. An in-flight POST or DELETE then
 * fails with 503 because the proxy no longer has the worker URL. Tests do
 * not edit source while a worker is serving, so the dev watchers stay off
 * unless WORKBENCH_DEV_WATCH=1.
 */
const fs = require("node:fs");
const path = require("node:path");

const MARKER = "WORKBENCH_DEV_STOP_PATCH";
const cliPath = path.join(
  __dirname,
  "..",
  "node_modules",
  "wrangler",
  "wrangler-dist",
  "cli.js",
);

function replaceOnce(source, from, to, label) {
  const at = source.indexOf(from);
  if (at < 0) {
    throw new Error(`patch-dev-stop: missing ${label} in ${cliPath}`);
  }
  if (source.indexOf(from, at + from.length) >= 0) {
    throw new Error(`patch-dev-stop: ${label} matched more than once`);
  }
  return source.slice(0, at) + to + source.slice(at + from.length);
}

function applyOnce(source, from, to, label) {
  if (source.includes(to)) {
    return source;
  }
  return replaceOnce(source, from, to, label);
}

function patchWatchers(source) {
  let next = applyOnce(
    source,
    `      jsxFactory,
      jsxFragment,
      watch: true,`,
    `      jsxFactory,
      jsxFragment,
      watch: process.env.WORKBENCH_DEV_WATCH !== "0",`,
    "bundle watch",
  );
  next = applyOnce(
    next,
    `    if (config.assets?.directory) {
      this.#assetsWatcher = watch(config.assets.directory, {`,
    `    if (config.assets?.directory && process.env.WORKBENCH_DEV_WATCH !== "0") {
      this.#assetsWatcher = watch(config.assets.directory, {`,
    "asset watch",
  );
  return applyOnce(
    next,
    `    if (configPath) {
      this.#configWatcher = watch(configPath, {`,
    `    if (configPath && process.env.WORKBENCH_DEV_WATCH !== "0") {
      this.#configWatcher = watch(configPath, {`,
    "config watch",
  );
}

function patchSource(source) {
  let next = source;
  if (!next.includes(MARKER)) {
    next = patchStop(next);
  }
  return patchWatchers(next);
}

function patchStop(source) {
  let next = replaceOnce(
    source,
    `  __name(build5, "build");
  build5().catch((err) => {
    onErr(err);
  });
  return () => stopWatching?.();
}`,
    `  __name(build5, "build");
  const buildDone = build5().catch((err) => {
    onErr(err);
  });
  let cleanupPromise;
  return () => {
    cleanupPromise ??= (async () => {
      await buildDone;
      await stopWatching?.();
    })();
    return cleanupPromise;
  };
}`,
    "runBuild cleanup",
  );
  next = replaceOnce(
    next,
    `  async #startBundle(config) {
    await this.#bundlerCleanup?.();
    this.#bundleBuildAborter.abort();`,
    `  async #startBundle(config) {
    if (this._bundleTornDown) return;
    await this.#bundlerCleanup?.();
    if (this._bundleTornDown) return;
    this.#bundleBuildAborter.abort();`,
    "startBundle guard",
  );
  next = replaceOnce(
    next,
    `            source: "BundlerController",
            data: void 0
          });
        }
      }
    );
  }
  #assetsWatcher;`,
    `            source: "BundlerController",
            data: void 0
          });
        }
      }
    );
    if (this._bundleTornDown) await this.#bundlerCleanup?.();
  }
  #assetsWatcher;`,
    "startBundle after assign",
  );
  next = replaceOnce(
    next,
    `  async teardown() {
    logger.debug("BundlerController teardown beginning...");
    this.#customBuildAborter?.abort();
    this.#tmpDir?.remove();
    await Promise.all([
      this.#bundlerCleanup?.(),
      this.#customBuildWatcher?.close(),
      this.#assetsWatcher?.close()
    ]);
    logger.debug("BundlerController teardown complete");
  }`,
    `  async teardown() {
    logger.debug("BundlerController teardown beginning...");
    this._bundleTornDown = true; // ${MARKER}
    this.#customBuildAborter?.abort();
    this.#bundleBuildAborter?.abort();
    this.#tmpDir?.remove();
    let seen;
    while (seen !== this.#bundlerCleanup) {
      seen = this.#bundlerCleanup;
      await seen?.();
    }
    await Promise.all([
      this.#customBuildWatcher?.close(),
      this.#assetsWatcher?.close()
    ]);
    logger.debug("BundlerController teardown complete");
  }`,
    "bundler teardown",
  );
  return next;
}

function patchDevStop() {
  process.env.WORKBENCH_DEV_WATCH ??= "0";
  const source = fs.readFileSync(cliPath, "utf8");
  const next = patchSource(source);
  if (next !== source) {
    fs.writeFileSync(cliPath, next);
  }
}

patchDevStop();

module.exports = { patchDevStop, patchSource };
