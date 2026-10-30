// Acceptance 10.2c-2v only (not part of the repo; test files unchanged). Preloaded via NODE_OPTIONS into
// each node --test child. Wraps node:test's `test` so every test logs START / FAIL (catch moment = the
// moment the wait threw) / END with wall + CLOCK_MONOTONIC seconds (same clock as python time.monotonic).
const file = process.argv[1] || "";
const dir = process.env.MONO_EVENTS_DIR;
if (dir && /\/test\/[^/]+\.test\.mjs$/.test(file)) {
  const fs = require("node:fs"), path = require("node:path"), nt = require("node:test"), mod = require("node:module");
  fs.mkdirSync(dir, { recursive: true });
  const out = fs.openSync(path.join(dir, path.basename(file) + ".events.jsonl"), "a");
  const rel = "test/" + path.basename(file);
  const ev = (o) => { try { fs.writeSync(out, JSON.stringify({ wall: Date.now() / 1000, mono: Number(process.hrtime.bigint()) / 1e9, file: rel, ...o }) + "\n"); } catch {} };
  const orig = nt.test;
  const wrapped = function (...args) {
    const i = args.findLastIndex((a) => typeof a === "function");
    const name = typeof args[0] === "string" ? args[0] : (args[i] && args[i].name) || "";
    if (i >= 0 && args[i].length < 2) {
      const fn = args[i];
      args[i] = async function (...a) {
        ev({ ev: "START", name });
        try { return await fn.apply(this, a); }
        catch (e) { ev({ ev: "FAIL", name, err: String((e && e.message) || e).split("\n")[0].slice(0, 300) }); throw e; }
        finally { ev({ ev: "END", name }); }
      };
    }
    return orig.apply(this, args);
  };
  Object.assign(wrapped, orig);
  for (const k of ["skip", "todo", "only"]) if (orig[k]) wrapped[k] = orig[k];
  nt.test = wrapped; nt.it = nt.it === orig ? wrapped : nt.it;
  mod.syncBuiltinESMExports();
}
