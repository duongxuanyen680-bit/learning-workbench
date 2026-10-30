import { spawn } from "node:child_process";
import { createRequire } from "node:module";
import { createWriteStream } from "node:fs";
import { appendFileSync, mkdirSync, readFileSync, readlinkSync, readdirSync, writeFileSync } from "node:fs";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";

const require = createRequire(import.meta.url);
require("./patch-dev-stop.cjs");

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const protectPids = new Set([923390]);

function argsOf(argv) {
  const out = {
    stopCheck: false,
    probe: false,
    selfCheck: false,
    runs: 8,
    pairRuns: 3,
    proxyRuns: 4,
    proxyPairRuns: 2,
    out: "",
  };
  for (let i = 2; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--stop-check") out.stopCheck = true;
    else if (arg === "--probe") out.probe = true;
    else if (arg === "--self-check") out.selfCheck = true;
    else if (arg === "--runs") out.runs = Number(argv[++i]);
    else if (arg === "--pair-runs") out.pairRuns = Number(argv[++i]);
    else if (arg === "--proxy-runs") out.proxyRuns = Number(argv[++i]);
    else if (arg === "--proxy-pair-runs") out.proxyPairRuns = Number(argv[++i]);
    else if (arg === "--out") out.out = argv[++i];
    else throw new Error(`unknown arg ${arg}`);
  }
  return out;
}

function say(line) {
  process.stdout.write(`${line}\n`);
}

function workerdProcs() {
  const found = [];
  let names = [];
  try {
    names = readdirSync("/proc");
  } catch {
    return found;
  }
  for (const name of names) {
    if (!/^\d+$/.test(name)) continue;
    const pid = Number(name);
    let exe = "";
    try {
      exe = readlinkSync(`/proc/${pid}/exe`);
    } catch {
      continue;
    }
    if (!exe.includes("/workerd")) continue;
    let ppid = 0;
    let cwd = "";
    let cmd = "";
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
      const match = stat.match(/\)\s+\S+\s+(\d+)/);
      ppid = match ? Number(match[1]) : 0;
      cwd = readlinkSync(`/proc/${pid}/cwd`);
      cmd = readFileSync(`/proc/${pid}/cmdline`, "utf8").replaceAll("\0", " ").trim();
    } catch {
      // The process can exit between the exe check and these reads.
    }
    found.push({ pid, ppid, exe, cwd, cmd });
  }
  return found;
}

function parentAlive(ppid) {
  if (!ppid || ppid === 1) return false;
  try {
    process.kill(ppid, 0);
    return true;
  } catch {
    return false;
  }
}

function ours(proc) {
  const text = `${proc.cwd} ${proc.cmd}`;
  return text.includes("/workspace/workbench") || text.includes("workbench-d1") || text.includes("miniflare-");
}

function clearOrphans() {
  const removed = [];
  for (const proc of workerdProcs()) {
    if (protectPids.has(proc.pid)) continue;
    if (!ours(proc) || parentAlive(proc.ppid)) continue;
    try {
      process.kill(proc.pid, "SIGKILL");
      removed.push(proc);
    } catch {
      // Already gone.
    }
  }
  return removed;
}

function freePort() {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

function startLog(outDir) {
  mkdirSync(outDir, { recursive: true });
  const file = path.join(outDir, "worker.jsonl");
  const inflight = new Map();
  const snaps = new Set();
  let label = "";
  let inspectorPort = 0;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      let record = { raw };
      try {
        record = JSON.parse(raw);
      } catch {
        record = { raw };
      }
      record.label = label;
      record.recv = Date.now();
      appendFileSync(file, `${JSON.stringify(record)}\n`);
      if (record.ev === "in" && typeof record.id === "string") {
        inflight.set(record.id, record);
      }
      if ((record.ev === "out" || record.ev === "err") && typeof record.id === "string") {
        inflight.delete(record.id);
      }
      res.writeHead(204);
      res.end();
    });
  });
  const timer = setInterval(() => {
    const now = Date.now();
    for (const [id, record] of inflight) {
      if (snaps.has(id)) continue;
      if (now - Number(record.recv) < 5000) continue;
      snaps.add(id);
      void snapshot(outDir, inspectorPort, id, [...inflight.values()]);
    }
  }, 1000);
  timer.unref();
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      resolve({
        url: `http://127.0.0.1:${port}/log`,
        file,
        setLabel(next) {
          label = next;
        },
        setInspector(next) {
          inspectorPort = next;
        },
        async close() {
          clearInterval(timer);
          await new Promise((done) => server.close(() => done()));
        },
      });
    });
  });
}

function procNote(pid) {
  const note = { pid };
  for (const name of ["stack", "wchan", "syscall"]) {
    try {
      note[name] = readFileSync(`/proc/${pid}/${name}`, "utf8").trim();
    } catch (error) {
      note[name] = String(error && error.message ? error.message : error);
    }
  }
  return note;
}

async function inspectorNote(port) {
  const note = { port, http: [], cdp: null };
  if (!port) return note;
  for (const pathname of ["/json/version", "/json/list", "/json"]) {
    try {
      const response = await fetch(`http://127.0.0.1:${port}${pathname}`, { signal: AbortSignal.timeout(1000) });
      note.http.push({ pathname, status: response.status, body: (await response.text()).slice(0, 4000) });
    } catch (error) {
      note.http.push({ pathname, error: String(error && error.message ? error.message : error) });
    }
  }
  note.cdp = await cdpStacks(port);
  return note;
}

function cdpStacks(port) {
  const WebSocket = require("ws");
  return new Promise((resolve) => {
    const messages = [];
    let settled = false;
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, {
      headers: { Origin: "http://127.0.0.1", Host: `127.0.0.1:${port}` },
    });
    const finish = (extra) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try {
        ws.close();
      } catch {
        // Already closed.
      }
      resolve({ messages, ...extra });
    };
    const timer = setTimeout(() => finish({ error: "timeout" }), 8000);
    ws.on("unexpected-response", (_req, res) => {
      const chunks = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => {
        finish({ error: `http ${res.statusCode} ${Buffer.concat(chunks).toString("utf8").slice(0, 300)}` });
      });
    });
    ws.on("error", (error) => finish({ error: String(error && error.message ? error.message : error) }));
    ws.on("open", () => {
      ws.send(JSON.stringify({ id: 1, method: "Debugger.enable" }));
      ws.send(JSON.stringify({ id: 2, method: "Debugger.pause" }));
      ws.send(JSON.stringify({
        id: 3,
        method: "Runtime.evaluate",
        params: { expression: "new Error('hang-sample').stack", returnByValue: true },
      }));
    });
    ws.on("message", (data) => {
      let parsed;
      try {
        parsed = JSON.parse(String(data));
      } catch {
        return;
      }
      if (parsed.method === "Debugger.scriptParsed") return;
      messages.push(String(data).slice(0, 8000));
      if (parsed.method === "Debugger.paused" || parsed.id === 3) finish({});
    });
  });
}

async function snapshot(outDir, inspectorPort, id, inflight) {
  const procs = workerdProcs();
  const body = {
    id,
    at: new Date().toISOString(),
    inflight,
    procs,
    native: procs.filter((proc) => !protectPids.has(proc.pid)).map((proc) => procNote(proc.pid)),
    inspector: await inspectorNote(inspectorPort),
  };
  writeFileSync(path.join(outDir, `snap-${id}.json`), JSON.stringify(body, null, 2));
  say(`SNAP ${id} inflight=${inflight.length} workerd=${procs.length}`);
}

function slowestMs(records) {
  let max = 0;
  for (const record of records) {
    const ms = Number(record.ms);
    if (Number.isFinite(ms) && ms > max) max = ms;
  }
  return max;
}

function readJsonl(file) {
  try {
    return readFileSync(file, "utf8").split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

function writeProxyKit(dir) {
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "hooks.mjs"), `const wrap = new URL("./wrap.mjs", import.meta.url).href;
export async function resolve(specifier, context, next) {
  if (specifier === "wrangler" && context.parentURL !== wrap) return { url: wrap, shortCircuit: true };
  return next(specifier, context);
}
`);
  writeFileSync(path.join(dir, "wrap.mjs"), `import { createRequire } from "node:module";
import http from "node:http";
import fs from "node:fs";
import { performance } from "node:perf_hooks";

const wr = createRequire(import.meta.url)(process.env.WORKBENCH_WRANGLER);
const logPath = process.env.WORKBENCH_PROXY_LOG;
const write = (record) => fs.appendFileSync(logPath, JSON.stringify({ t: Date.now(), ...record }) + "\\n");

export async function unstable_dev(...args) {
  const worker = await wr.unstable_dev(...args);
  const agent = new http.Agent({ keepAlive: true });
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      const started = performance.now();
      write({ ev: "proxy-in", method: req.method, path: req.url });
      const up = http.request({
        host: worker.address,
        port: worker.port,
        method: req.method,
        path: req.url,
        headers: req.headers,
        agent,
      }, (upRes) => {
        const parts = [];
        upRes.on("data", (chunk) => parts.push(chunk));
        upRes.on("end", () => {
          const payload = Buffer.concat(parts);
          res.writeHead(upRes.statusCode, upRes.headers);
          res.end(payload);
          write({ ev: "proxy-out", method: req.method, path: req.url, status: upRes.statusCode, ms: Math.round(performance.now() - started) });
        });
      });
      up.on("error", (error) => {
        write({ ev: "proxy-err", method: req.method, path: req.url, message: error.message });
        res.destroy(error);
      });
      up.end(body);
    });
  });
  await new Promise((resolve) => srv.listen(0, "127.0.0.1", resolve));
  const port = srv.address().port;
  return new Proxy(worker, {
    get(target, key) {
      if (key === "address") return "127.0.0.1";
      if (key === "port") return port;
      if (key === "stop") {
        return async () => {
          srv.closeAllConnections?.();
          srv.close();
          agent.destroy();
          return target.stop();
        };
      }
      const value = target[key];
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
export default wr;
`);
  writeFileSync(path.join(dir, "preload.cjs"), `const path = require("node:path");
const { pathToFileURL } = require("node:url");
const file = process.argv[1] || "";
if (process.env.WORKBENCH_PROXY_DIR && /\\/test\\/[^/]+\\.test\\.mjs$/.test(file)) {
  const root = path.resolve(path.dirname(file), "..");
  process.env.WORKBENCH_WRANGLER = require.resolve("wrangler", { paths: [root] });
  require("node:module").register(pathToFileURL(path.join(process.env.WORKBENCH_PROXY_DIR, "hooks.mjs")).href);
}
`);
}

function runTests(label, files, env, outDir) {
  return new Promise((resolve) => {
    const tap = path.join(outDir, `${label}.tap`);
    const out = createWriteStream(tap);
    const err = createWriteStream(path.join(outDir, `${label}.err`));
    const started = Date.now();
    const child = spawn(process.execPath, [
      "--require",
      "./scripts/patch-dev-stop.cjs",
      "--test",
      "--test-concurrency=1",
      "--test-reporter=tap",
      ...files,
    ], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    child.stdout.pipe(out);
    child.stderr.pipe(err);
    const timer = setTimeout(() => child.kill("SIGTERM"), 15 * 60 * 1000);
    child.on("close", (code) => {
      clearTimeout(timer);
      out.end();
      err.end();
      resolve({ label, code, ms: Date.now() - started, tap });
    });
  });
}

function tapSummary(tap) {
  let text = "";
  try {
    text = readFileSync(tap, "utf8");
  } catch {
    return { tests: 0, fail: 0, maxTestMs: 0 };
  }
  const tests = Number(text.match(/^# tests (\d+)/m)?.[1] ?? 0);
  const fail = Number(text.match(/^# fail (\d+)/m)?.[1] ?? 0);
  let maxTestMs = 0;
  for (const match of text.matchAll(/duration_ms: ([0-9.]+)/g)) {
    maxTestMs = Math.max(maxTestMs, Number(match[1]));
  }
  return { tests, fail, maxTestMs: Math.round(maxTestMs) };
}

async function oneRun(log, outDir, inspectorPort, label, files, proxyDir) {
  log.setLabel(label);
  const before = workerdProcs();
  const env = {
    ...process.env,
    CI: "1",
    WRANGLER_SEND_METRICS: "false",
    WORKBENCH_REQLOG: log.url,
    WORKBENCH_INSPECTOR_PORT: String(inspectorPort),
  };
  if (proxyDir) {
    env.WORKBENCH_PROXY_DIR = proxyDir;
    env.WORKBENCH_PROXY_LOG = path.join(outDir, `${label}.proxy.jsonl`);
    env.NODE_OPTIONS = `--require ${path.join(proxyDir, "preload.cjs")}`;
  }
  say(`START ${label} proxy=${proxyDir ? "yes" : "no"} workerd=${before.length}`);
  const result = await runTests(label, files, env, outDir);
  const after = workerdProcs();
  const summary = {
    ...result,
    ...tapSummary(result.tap),
    workerdBefore: before.length,
    workerdAfter: after.length,
    after,
  };
  say(`END ${label} code=${summary.code} tests=${summary.tests} fail=${summary.fail} wall=${summary.ms} maxTestMs=${summary.maxTestMs} workerd=${summary.workerdAfter}`);
  return summary;
}

async function stopCheck() {
  const { startLocalWorker } = await import("./local-worker.mjs");
  say(`stop-check before ${JSON.stringify(workerdProcs())}`);
  const server = await startLocalWorker();
  say(`stop-check during ${JSON.stringify(workerdProcs())}`);
  await server.stop();
  say(`stop-check after ${JSON.stringify(workerdProcs())}`);
}

async function probe(outDir) {
  const { startLocalWorker } = await import("./local-worker.mjs");
  const log = await startLog(outDir);
  const inspectorPort = await freePort();
  log.setInspector(inspectorPort);
  process.env.WORKBENCH_REQLOG = log.url;
  process.env.WORKBENCH_INSPECTOR_PORT = String(inspectorPort);
  const server = await startLocalWorker();
  try {
    const me = await fetch(`${server.origin}/api/me`);
    say(`probe /api/me ${me.status} ${(await me.text()).slice(0, 120)}`);
    const home = await fetch(`${server.origin}/`);
    say(`probe / ${home.status}`);
    say(`probe inspector ${JSON.stringify(await inspectorNote(inspectorPort)).slice(0, 500)}`);
  } finally {
    await server.stop();
    delete process.env.WORKBENCH_REQLOG;
    await log.close();
  }
  const records = readJsonl(log.file);
  say(`probe records ${records.length} slowest ${slowestMs(records)}`);
  say(records.map((record) => JSON.stringify(record)).join("\n"));
}

async function main() {
  const args = argsOf(process.argv);
  if (args.selfCheck) {
    const max = slowestMs([{ ms: 8 }, { ms: 43510 }, { ms: "no" }]);
    if (max !== 43510) throw new Error(`slowestMs ${max}`);
    say("self-check ok");
    return;
  }
  if (args.stopCheck) {
    await stopCheck();
    return;
  }
  const outDir = args.out || path.join("/workspace/workbench-plan/runs/fix-workerd-hang", `diag-${Date.now()}`);
  mkdirSync(outDir, { recursive: true });
  if (args.probe) {
    await probe(outDir);
    return;
  }
  const removed = clearOrphans();
  writeFileSync(path.join(outDir, "orphans.json"), JSON.stringify(removed, null, 2));
  const log = await startLog(outDir);
  const inspectorPort = await freePort();
  log.setInspector(inspectorPort);
  const proxyDir = path.join(outDir, "proxy");
  writeProxyKit(proxyDir);
  const views = ["test/database-views.test.mjs"];
  const pair = ["test/database-table.test.mjs", "test/database-views.test.mjs"];
  const runs = [];
  for (let i = 1; i <= args.runs; i += 1) {
    runs.push(await oneRun(log, outDir, inspectorPort, `plain-views-${i}`, views, null));
  }
  for (let i = 1; i <= args.pairRuns; i += 1) {
    runs.push(await oneRun(log, outDir, inspectorPort, `plain-pair-${i}`, pair, null));
  }
  for (let i = 1; i <= args.proxyRuns; i += 1) {
    runs.push(await oneRun(log, outDir, inspectorPort, `proxy-views-${i}`, views, proxyDir));
  }
  for (let i = 1; i <= args.proxyPairRuns; i += 1) {
    runs.push(await oneRun(log, outDir, inspectorPort, `proxy-pair-${i}`, pair, proxyDir));
  }
  const records = readJsonl(log.file);
  const outs = records.filter((record) => record.ev === "out");
  const summary = {
    outDir,
    slowestWorkerMs: slowestMs(outs),
    over1s: outs.filter((record) => Number(record.ms) >= 1000).length,
    over10s: outs.filter((record) => Number(record.ms) >= 10000).length,
    runs,
    workerd: workerdProcs(),
  };
  writeFileSync(path.join(outDir, "summary.json"), JSON.stringify(summary, null, 2));
  say(`SUMMARY slowestWorkerMs=${summary.slowestWorkerMs} over1s=${summary.over1s} over10s=${summary.over10s}`);
  await log.close();
}

main().catch((error) => {
  process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
  process.exitCode = 1;
});
