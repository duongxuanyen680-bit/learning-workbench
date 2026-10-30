// g2b variant: logs ALL requests (static too) with mono enter/connect/headers/end, plus Playwright page request tracking.
// Acceptance 10.2b variant of r5 (logs every /api request start+end). Acceptance r5 only (not part of the repo). Loaded via NODE_OPTIONS into each
// node --test child. Tees the child's stdout/stderr to a per-test-file log and
// puts a transparent logging proxy in front of every unstable_dev worker so
// POST/GET /api/pages lines (templateId present, status, created.id, duration)
// land in that log. Test code is not changed.
const file = process.argv[1] || "";
const dir = process.env.R5_WORKER_LOG_DIR;
if (dir && /\/test\/[^/]+\.test\.mjs$/.test(file)) {
  const fs = require("node:fs");
  const path = require("node:path");
  const http = require("node:http");
  const { performance } = require("node:perf_hooks");
  fs.mkdirSync(dir, { recursive: true });
  const out = fs.openSync(path.join(dir, path.basename(file) + ".log"), "a");
  const w = (s) => { try { fs.writeSync(out, s); } catch {} };
  const stamp = () => `${new Date().toISOString()} mono=${performance.now().toFixed(1)}`;
  w(`${stamp()} BEGIN pid=${process.pid} ${file}\n`);
  // stdout of a node --test child is the runner's binary protocol; tee stderr only.
  {
    const orig = process.stderr.write.bind(process.stderr);
    process.stderr.write = (chunk, ...rest) => { w(`[stderr] ${chunk}`); return orig(chunk, ...rest); };
  }
  try {
    const root = path.resolve(path.dirname(file), "..");
    const resolved = require.resolve("wrangler", { paths: [root] });
    globalThis.__r5_wrangler = resolved;
    globalThis.__r5_wrap = (origDev) => async (...args) => {
      const worker = await origDev(...args);
      const agent = new http.Agent({ keepAlive: true });
      let seq = 0;
      const srv = http.createServer((req, res) => {
        const id = ++seq;
        const t0 = performance.now();
        const ms = () => (performance.now() - t0).toFixed(1);
        w(`${stamp()} [req>] #${id} ${req.method} ${req.url}\n`);
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
          const reqBody = Buffer.concat(chunks);
          let tConn = "", tHead = "";
          const up = http.request({ host: worker.address, port: worker.port, method: req.method, path: req.url, headers: req.headers, agent }, (ur) => {
            tHead = ms();
            w(`${stamp()} [req-head] #${id} ${ur.statusCode} enc=${ur.headers["content-encoding"] || "-"} +${tHead}ms\n`);
            const rc = [];
            ur.on("data", (c) => rc.push(c));
            ur.on("end", () => {
              const body = Buffer.concat(rc);
              res.writeHead(ur.statusCode, ur.headers);
              res.end(body);
              const p = req.url.split("?")[0];
              let extra = "";
              if (req.method === "POST" && p === "/api/pages") {
                let tid = "parse-fail", cid = "";
                try { tid = "templateId" in JSON.parse(reqBody.toString() || "{}") ? "yes" : "no"; } catch {}
                try {
                  const enc = String(ur.headers["content-encoding"] || "");
                  const zlib = require("node:zlib");
                  const raw = enc.includes("br") ? zlib.brotliDecompressSync(body) : enc.includes("gzip") ? zlib.gunzipSync(body) : enc.includes("deflate") ? zlib.inflateSync(body) : body;
                  const j = JSON.parse(raw.toString()); cid = j?.id ?? j?.page?.id ?? `?keys=${Object.keys(j || {}).join(",")}`;
                } catch (e) { cid = `parse-fail:${e.message}`; }
                extra = ` templateId=${tid} idemKey=${req.headers["idempotency-key"] ? "yes" : "no"} created.id=${cid}`;
              }
              w(`${stamp()} [req] #${id} ${req.method} ${req.url} ${ur.statusCode} bytes=${body.length} conn=+${tConn || "reused"} head=+${tHead} end=+${ms()}ms${extra}\n`);
            });
          });
          up.on("socket", (sock) => { if (sock.connecting) sock.once("connect", () => { tConn = ms(); }); });
          up.on("error", (e) => { w(`${stamp()} [req] #${id} ${req.method} ${req.url} PROXY-ERR ${e.message} +${ms()}ms\n`); res.destroy(e); });
          up.end(reqBody);
        });
        res.on("close", () => { if (!res.writableFinished) w(`${stamp()} [req-abort] #${id} ${req.method} ${req.url} client closed +${ms()}ms\n`); });
      });
      await new Promise((r) => srv.listen(0, "127.0.0.1", r));
      const port = srv.address().port;
      w(`${stamp()} worker up ${worker.address}:${worker.port} proxy 127.0.0.1:${port}\n`);
      return new Proxy(worker, {
        get(t, k) {
          if (k === "address") return "127.0.0.1";
          if (k === "port") return port;
          if (k === "stop") return async () => { srv.closeAllConnections?.(); srv.close(); agent.destroy(); w(`${stamp()} worker stop\n`); return t.stop(); };
          if (k === "fetch") return async (input, init = {}) => {
            const t0 = performance.now();
            const u = String(input && input.url ? input.url : input);
            const m = (init.method || (input && input.method) || "GET").toUpperCase();
            const r = await t.fetch(input, init);
            const p = new URL(u, "http://x").pathname;
            if (p.startsWith("/api")) {
              let extra = "";
              if (m === "POST" && p === "/api/pages") {
                let tid = "?";
                try { tid = "templateId" in JSON.parse(typeof init.body === "string" ? init.body : "{}") ? "yes" : "no"; } catch {}
                let cid = "";
                try { const j = await r.clone().json(); cid = j?.id ?? j?.page?.id ?? ""; } catch {}
                extra = ` templateId=${tid} created.id=${cid}`;
              }
              w(`${stamp()} [api:fetch] ${m} ${p} ${r.status} ${(performance.now() - t0).toFixed(1)}ms${extra}\n`);
            }
            return r;
          };
          const v = t[k];
          return typeof v === "function" ? v.bind(t) : v;
        },
      });
    };
    try {
      const pw = require(require.resolve("playwright", { paths: [root] }));
      const attach = (page) => {
        const pend = new Map();
        page.on("request", (r) => pend.set(r, performance.now()));
        page.on("requestfinished", (r) => pend.delete(r));
        page.on("requestfailed", (r) => { w(`${stamp()} [pw-failed] ${r.resourceType()} ${r.url()} ${r.failure()?.errorText} after ${(performance.now() - (pend.get(r) ?? performance.now())).toFixed(1)}ms\n`); pend.delete(r); });
        page.on("close", () => { const now = performance.now(); for (const [r, t] of pend) w(`${stamp()} [pw-pending-at-close] ${r.resourceType()} ${r.url()} waited ${(now - t).toFixed(1)}ms\n`); });
      };
      const wrapCtx = (ctx) => { try { ctx.on("page", attach); } catch {} return ctx; };
      const origLaunch = pw.chromium.launch.bind(pw.chromium);
      pw.chromium.launch = async (...a) => {
        const b = await origLaunch(...a);
        const nc = b.newContext.bind(b);
        b.newContext = async (...x) => wrapCtx(await nc(...x));
        const np = b.newPage.bind(b);
        b.newPage = async (...x) => { const p = await np(...x); attach(p); return p; };
        w(`${stamp()} pw launch hooked\n`);
        return b;
      };
    } catch (e) { w(`${stamp()} PW-HOOK-ERR ${e && e.message}\n`); }
    require("node:module").register(require("node:url").pathToFileURL(path.join(__dirname, "r5-hooks.mjs")).href);
  } catch (e) {
    w(`${stamp()} PRELOAD-ERR ${e && e.stack}\n`);
  }
}
