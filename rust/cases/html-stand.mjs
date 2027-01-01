// 用 TypeScript 实现生成 desktop/src/html/stand_cases.json：展台协议的放行与拒绝、清单读写和接口回应。
// 用法：node rust/cases/html-stand.mjs（需要能建符号链接）
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadSource, root } from "../../scripts/repo.mjs";
import { seeded } from "./table-cases.mjs";

const { HtmlRegistryStore, readHtmlRegistry, writeHtmlRegistry } = await loadSource("apps/desktop/src/html-registry.ts");
const protocol = await loadSource("apps/desktop/src/local-html-protocol.ts");
const { HtmlBlockedTracker, handleLocalHtmlRequest, extractLocalHtmlEntryId, isAllowedSubframeNavigationUrl } = protocol;
const { createDesktopApiHandler } = await loadSource("apps/desktop/src/desktop-api.ts");

// 目录里的网页按界面语言排序。固定用中文界面的次序，使样本不随生成机器变化。
const compare = String.prototype.localeCompare;
String.prototype.localeCompare = function (other) {
  return compare.call(this, other, "zh-CN");
};

const { random, pick } = seeded(41);
const base = await realpath(await mkdtemp(path.join(tmpdir(), "stand-cases-")));

// ---- 文件树 ----

const files = {
  "a/dashboard.html": "<p>dash</p>", "a/stamp.js": "stamp", "a/data.json": "{}", "a/list.csv": "a,b", "a/sibling.pdf": "pdf",
  "a/notes.txt": "notes", "a/.env": "SECRET", "a/.hidden.html": "hidden", "a/README": "readme", "a/UPPER.CSS": "upper",
  "a/中.css": "han", "a/space name.css": "space", "a/q?.css": "question", "a/#.css": "hash", "a/%41.css": "percent",
  "a/clip.mp4": "0123456789ABCDEF", "a/empty.mp4": "", "a/dir.css/inner.css": "inner",
  "a/sub/index.html": "index", "a/sub/deep.css": "deep", "a/sub/.cache/x.html": "cache", "a/sub/Page.HTM": "htm",
  "a/assets/helper.js": "helper", "a/assets/data.json": "[]", "a/assets/inner/x.js": "x", "a/第二章.html": "2", "a/第一章.html": "1",
  "outside/escape.css": "OUTSIDE", "outside/escape.html": "OUTSIDE", "outside-secret.txt": "OUTSIDE", "other/out.js": "other",
};
const links = {
  "a/escape.txt": "outside-secret.txt", "a/escape.css": "outside/escape.css", "a/link-dir": "outside", "a/link-in.css": "a/sub/deep.css",
  "a/alias.css": "a/data.json", "a/alias.png": "a/notes.txt", "a/alias.js": "a/.env", "a/alias.html": "a/sub/deep.css",
  "a/loop": "a", "a/link.html": "a/dashboard.html", "a/assets/out.css": "outside/escape.css", "a/self.html": "a/self.html",
  dirlink: "a", assetlink: "a/assets",
};
for (const [name, content] of Object.entries(files)) {
  await mkdir(path.dirname(path.join(base, name)), { recursive: true });
  await writeFile(path.join(base, name), content);
}
for (const [name, target] of Object.entries(links)) await symlink(path.join(base, target), path.join(base, name));

const anonymous = (text) => text.split(base).join("$ROOT");

// ---- 协议 ----

function entry(id, kind, target, more = {}) {
  return {
    id, kind, path: `$ROOT/${target}`, title: id, group: "", favorite: false,
    authMode: kind === "directory" ? "directory" : more.allowedFiles?.length || more.assetsDir ? "companion-assets" : "file-only",
    allowedFiles: [], assetsDir: null, allowDataAssets: false, allowForms: false, legacyAuthPending: false, ...more,
  };
}
const granted = (...names) => names.map((name) => `$ROOT/${name}`);
const standEntries = [
  entry("file", "file", "a/dashboard.html"),
  entry("grant", "file", "a/dashboard.html", {
    allowedFiles: granted("a/stamp.js", "a/data.json", "a/sub/deep.css", "other/out.js", "a/link-in.css", "a/missing.js", "a/notes.txt", "a/./UPPER.CSS"),
    assetsDir: "$ROOT/a/assets",
  }),
  entry("grantdata", "file", "a/dashboard.html", { assetsDir: "$ROOT/a/assets", allowDataAssets: true }),
  entry("dir", "directory", "a"),
  entry("dirdata", "directory", "a", { allowDataAssets: true }),
  entry("gone", "file", "a/gone.html"),
  entry("filelink", "file", "a/link.html"),
  entry("dirlink", "directory", "dirlink"),
  entry("assetlink", "file", "a/dashboard.html", { assetsDir: "$ROOT/assetlink" }),
  entry("index", "file", "a/sub/index.html"),
  entry("nested", "file", "a/sub/index.html", { assetsDir: "$ROOT/a" }),
];
const serveDir = path.join(base, "serve-data");
await mkdir(serveDir);
const registryText = JSON.stringify({ version: 2, entries: standEntries });
await writeFile(path.join(serveDir, "html-registry.json"), registryText.split("$ROOT").join(base));
const standStore = new HtmlRegistryStore();
await standStore.load(serveDir);
assert.equal((await standStore.listViews()).error, null);

const common = { "cache-control": "no-store", "x-content-type-options": "nosniff" };
const headerSets = [];
const headerIndex = (headers) => {
  const text = JSON.stringify(headers);
  let index = headerSets.findIndex((item) => JSON.stringify(item) === text);
  if (index < 0) index = headerSets.push(headers) - 1;
  return index;
};
let csp = null;

async function serveRow(url, method = "GET", range = null) {
  const events = [];
  const tracker = new HtmlBlockedTracker();
  const response = await handleLocalHtmlRequest(
    new Request(url, { method, headers: range === null ? {} : { range } }),
    (id) => standStore.get(id),
    (id, event) => { tracker.record(id, event); events.push([id, event.reason, event.status, tracker.getSummary(id).recent[0].target]); },
  );
  const headers = Object.fromEntries(response.headers);
  csp ??= headers["content-security-policy"];
  assert.equal(headers["content-security-policy"], csp);
  delete headers["content-security-policy"];
  for (const [name, value] of Object.entries(common)) {
    assert.equal(headers[name], value);
    delete headers[name];
  }
  const blocked = events[0] ?? null;
  if (blocked) assert.equal(blocked[2], response.status);
  return [url, method, range, response.status, headerIndex(headers), await response.text(), blocked && [blocked[0], blocked[1], blocked[3]]];
}

const paths = [
  "", "/", "/index.html", "/dashboard.html", "/DASHBOARD.html", "/%64ashboard.html", "/dashboard.html?x=1#y", "/stamp.js", "/sibling.pdf",
  "/data.json", "/list.csv", "/notes.txt", "/.env", "/.hidden.html", "/README", "/UPPER.CSS", "/%E4%B8%AD.css", "/中.css", "/space%20name.css",
  "/space name.css", "/q%3F.css", "/%23.css", "/%2541.css", "/sub/index.html", "/sub/deep.css", "/sub/Page.HTM", "/sub//deep.css",
  "//dashboard.html", "/sub/./deep.css", "/sub/%2e/deep.css", "/sub/../dashboard.html", "/sub%2fdeep.css", "/sub%5cdeep.css",
  "/sub\\deep.css", "/sub%2f..%2fdashboard.html", "/sub%2f%2e%2e%2fdashboard.html", "/%2e%2e%2foutside-secret.txt",
  "/%2e%2e%2foutside%2fescape.css", "/..%2foutside%2fescape.css", "/../outside/escape.css", "/%2E%2E/outside/escape.css",
  "/.%2e/outside/escape.css", "/%252e%252e/outside/escape.css", "/%2f$ROOT", "/%2fetc%2fpasswd.css", "/dashboard.html%00.css",
  "/dashboard.html::$DATA", "/dashboard.html%3a%3a$DATA", "/c%3a/x.css", "/a:b.css", "/%ff.css", "/%.css", "/%c0%af.css", "/%ed%a0%80.css",
  "/CON", "/nul.css", "/stamp.js.", "/stamp.js%20", "/stamp.js/", "/dir.css", "/dir.css/inner.css", "/escape.txt", "/escape.css",
  "/link-dir/escape.css", "/link-dir/escape.html", "/link-in.css", "/alias.css", "/alias.png", "/alias.js", "/alias.html", "/self.html",
  "/loop/loop/dashboard.html", "/link.html", "/_assets/helper.js", "/_assets/inner/x.js", "/_assets/data.json", "/_assets/stamp.js",
  "/_assets/out.css", "/_assets/out.js", "/_assets/deep.css", "/_assets/escape.css", "/_assets/", "/_assets", "/_assets//helper.js",
  "/assets/helper.js", "/assets/data.json", "/assets/out.css", "/other/out.js", "/missing.css", "/missing.exe", "/clip.mp4", "/a/dashboard.html",
];

const serve = [];
for (const item of standEntries) {
  for (const rel of paths) {
    // 大部分条目只走一部分路径，让样本保持小。
    if (!["grant", "dir", "file"].includes(item.id) && random(3) !== 0 && !["/", "/dashboard.html", "/index.html", "/_assets/helper.js"].includes(rel)) continue;
    serve.push(await serveRow(`local-html://${item.id}${rel}`));
  }
}
const pieces = ["..", ".", "%2e", "%2E%2e", "", "sub", "assets", "_assets", "link-dir", "loop", "outside", "a", "deep.css", "helper.js", "dashboard.html", "data.json", "escape.css", "x%2f..", "%5c", "%00", "%3a", "中.css", "UPPER.css"];
const joins = ["/", "/", "/", "%2f", "\\", "%5C"];
for (let i = 0; i < 220; i++) {
  let rel = "";
  for (let part = 1 + random(4); part > 0; part--) rel += (rel === "" ? "/" : pick(joins)) + pick(pieces);
  serve.push(await serveRow(`local-html://${pick(["grant", "dir", "grantdata", "nested", "dirdata"])}${rel}`));
}
for (const url of [
  "local-html://FILE/dashboard.html", "LOCAL-HTML://file/dashboard.html", "local-html://unknown/dashboard.html", "local-html://file:80/dashboard.html",
  "local-html:///dashboard.html", "local-html:file/dashboard.html", "https://file/dashboard.html", "file:///etc/passwd", "local-html://file.evil/dashboard.html",
  "local-html://%66ile/dashboard.html", "local-html://grant/",
]) serve.push(await serveRow(url));
for (const method of ["HEAD", "POST", "PUT", "DELETE", "OPTIONS", "PATCH", "post", "get", "head"]) {
  for (const url of ["local-html://file/dashboard.html", "local-html://file/stamp.js", "local-html://file/%2e%2e%2fx", "local-html://unknown/x"]) {
    serve.push(await serveRow(url, method));
  }
}
for (const range of [
  "bytes=0-", "bytes=2-6", "BYTES=2-6", "bytes=-4", "bytes=-0", "bytes=-99", "bytes=15-15", "bytes=16-", "bytes=6-2", "bytes=99-120", "bytes=3-999",
  "bytes=-", "bytes=", "bytes= 2-6", " bytes=2-6 ", "bytes=2-6,8-9", "bytes=a-b", "bytes=+1-2", "bytes=2--3", "items=2-6", "bytes=00002-000006",
  "bytes=99999999999999999999-", "bytes=0-99999999999999999999", "bytes=-99999999999999999999", "byte=1-2", "", "中",
].filter((range) => /^[\x00-\xff]*$/.test(range))) {
  serve.push(await serveRow("local-html://dir/clip.mp4", "GET", range));
  serve.push(await serveRow("local-html://dir/clip.mp4", "HEAD", range));
}
for (const range of ["bytes=0-", "bytes=-1"]) serve.push(await serveRow("local-html://dir/empty.mp4", "GET", range));
serve.push(await serveRow("local-html://dir/empty.mp4"));

// ---- 字符串判断 ----

const rawUrls = [
  "local-html://ABC/x?y#z", "LOCAL-HTML://abc", "local-html://abc:80/", "local-html://user:pw@Host/p", "local-html:abc", "local-html:///p",
  "local-html://", "  local-html://a\t/b\n ", "local-html://%41b/", "local-html://中/", "local-html://a b/", "local-html://a\\b/", "local-html://[::1]/",
  "https://Evil.example:443/a b?q", "http://user:pw@host:8080/x/../y#f", "ws://a/b?token=1", "wss://A/", "data:text/plain,hi?x", "about:blank",
  "about:srcdoc", "not a url?x#y", "https://exa mple.com/?k=v", "", "//x/y", "https://a/" + "长".repeat(100), "x".repeat(300) + "?q",
  "blob:local-html://abc/uuid", "javascript:alert(1)", "workbench://app/", "local-html://def/page.html", "http://%/",
];
const urls = rawUrls.map((raw) => {
  const tracker = new HtmlBlockedTracker();
  tracker.record("x", { target: raw, reason: "external-network" });
  return [raw, extractLocalHtmlEntryId(raw), tracker.getSummary("x").recent[0].target];
});
const frames = [];
const hasEntry = (id) => id === "abc" || id === "def";
for (const target of ["about:blank", "about:srcdoc", "local-html://abc/x", "local-html://DEF/x", "local-html://zzz/x", "https://abc/", "workbench://app/", ""]) {
  for (const current of [null, "", "about:blank", "local-html://abc/y", "local-html://def/y", "local-html://zzz/", "https://def/"]) {
    frames.push([target, current, isAllowedSubframeNavigationUrl(target, hasEntry, current ?? undefined)]);
  }
}

// ---- 清单 ----

const good = entry("one", "file", "x/a.html");
const plain = (text) => text.split("$ROOT").join("/data");
const v2 = (...entries) => plain(JSON.stringify({ version: 2, entries }));
const without = (key) => Object.fromEntries(Object.entries(good).filter(([name]) => name !== key));
const registryTexts = [
  "", "{ bad", "[]", "1", "null", "\"x\"", "{}", "{\"version\":2}", "{\"version\":\"2\",\"entries\":[]}", "{\"version\":3,\"entries\":[]}",
  "{\"version\":2,\"entries\":{}}", "\uFEFF{\"version\":2,\"entries\":[]}", "{\"version\":2.0,\"entries\":[],\"extra\":1}", "{\"version\":1,\"entries\":[]}",
  v2(), v2(good), v2(good, good), v2(good, { ...good, id: " ONE " }), v2(good, { ...good, id: "two" }), v2(null), v2([]), v2("x"),
  plain(JSON.stringify({ version: 1, entries: [{ id: " Legacy-1 ", kind: "file", path: "$ROOT/x/../a.html", title: "  旧 \u3000", group: " 组 ", favorite: true, extra: 1 }] })),
  plain(JSON.stringify({ version: 1, entries: [{ id: "d", kind: "directory", path: "$ROOT/x/", title: "t", group: "", favorite: false }] })),
  ...Object.keys(good).map((key) => v2(without(key))),
  ...[
    { id: "" }, { id: "a_b" }, { id: "中" }, { id: 1 }, { id: "\u212A" }, { kind: "link" }, { path: "relative/a.html" }, { path: "" }, { path: "   " }, { path: 1 },
    { kind: "directory", path: "/", authMode: "directory" }, { kind: "directory", path: "/x/..", authMode: "directory" }, { kind: "directory", authMode: "directory" },
    { title: "   " }, { title: 1 }, { title: "\u00a0t\u00a0" }, { group: null }, { favorite: 0 }, { authMode: "directory" }, { authMode: "companion-assets" },
    { allowedFiles: ["/data/s.js"] }, { allowedFiles: ["/data/s.js", "/data/s.js", "/data/./t/"], authMode: "companion-assets" },
    { allowedFiles: ["s.js"], authMode: "companion-assets" }, { allowedFiles: [1] }, { allowedFiles: null },
    { assetsDir: "/data/assets/", authMode: "companion-assets" }, { assetsDir: "/", authMode: "companion-assets" }, { assetsDir: "assets" }, { assetsDir: false },
    { allowDataAssets: 1 }, { allowForms: "no" }, { legacyAuthPending: null }, { legacyAuthPending: true }, { legacyAuthPending: true, allowForms: true },
    { legacyAuthPending: true, allowDataAssets: true }, { legacyAuthPending: true, assetsDir: "/data/assets", authMode: "companion-assets" },
    { allowForms: true, allowDataAssets: true }, { kind: "directory", authMode: "directory", legacyAuthPending: true },
    { kind: "directory", authMode: "directory", allowedFiles: ["/data/s.js"] }, { kind: "directory", authMode: "file-only" },
    { title: "引号\"反斜杠\\换行\n控制\u0001 😀 \u2028", group: "</script>" },
  ].map((change) => v2({ ...good, ...change })),
];
const parseDir = path.join(base, "parse");
await mkdir(parseDir);
const registries = [];
for (const text of registryTexts) {
  await writeFile(path.join(parseDir, "html-registry.json"), text);
  const { entries, error } = await readHtmlRegistry(parseDir);
  let written = null;
  if (error === null) {
    await writeHtmlRegistry(parseDir, entries);
    written = await readFile(path.join(parseDir, "html-registry.json"), "utf8");
  }
  registries.push([text, error, written]);
}

// ---- 接口 ----

const apiDir = path.join(base, "api-data");
await mkdir(apiDir);
const store = new HtmlRegistryStore();
await store.load(apiDir);
const tracker = new HtmlBlockedTracker();
let workspaceMode = "none";
const status = { dataDir: "/data", configured: true, workspaceId: "ws", directoryOwnership: "workbench", mirror: null };
const mirrorAction = async () => {
  if (workspaceMode === "fail") throw new Error("disk");
  return null;
};
const handle = createDesktopApiHandler(store, {
  getStatus: () => (workspaceMode === "none" ? null : status),
  rebuildMirror: mirrorAction,
  switchMirrorDir: mirrorAction,
}, tracker);

const ids = [];
const stable = (text) => anonymous(text)
  .replace(/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[0-9a-f]{4}-[0-9a-f]{12}/g, (id) => {
    if (!ids.includes(id)) ids.push(id);
    return `$ID${ids.indexOf(id)};`;
  })
  .replace(/\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z/g, "$$AT");
const real = (text) => text.split("$ROOT").join(base).replace(/\$ID(\d+);/g, (_, index) => ids[Number(index)]);

const api = [];
async function call(method, target, body = null) {
  const response = await handle(new Request(`workbench://app${real(target)}`, { method, body: body === null ? undefined : real(body) }));
  assert.equal(response.headers.get("content-type"), "application/json");
  api.push([method, target, body, response.status, stable(await response.text())]);
}
const send = (method, target, value) => call(method, target, JSON.stringify(value));
const registry = "/api/desktop/html-registry";
const entriesPath = `${registry}/entries`;
const one = (index, action = "") => `${entriesPath}/$ID${index};${action && `/${action}`}`;
const snapshot = async () => api.push(["FILE", stable(await readFile(path.join(apiDir, "html-registry.json"), "utf8"))]);
const blockedRequest = async (url) => {
  await handleLocalHtmlRequest(new Request(real(url)), (id) => store.get(id), (id, event) => tracker.record(id, event));
  api.push(["SERVE", url]);
};

for (const mode of ["none", "ready", "fail"]) {
  workspaceMode = mode;
  api.push(["MODE", mode]);
  await call("GET", "/api/desktop/workspace/status");
  await call("POST", "/api/desktop/workspace/status");
  await call("GET", "/api/desktop/workspace/mirror/rebuild");
  await call("POST", "/api/desktop/workspace/mirror/rebuild");
  await call("GET", "/api/desktop/workspace/mirror/alternate");
  for (const body of [null, "x", "[]", "{}", "{\"mirrorDirName\":\" \"}", "{\"mirrorDirName\":1}", "{\"mirrorDirName\":\"m2\"}"]) {
    await call("POST", "/api/desktop/workspace/mirror/alternate", body);
  }
}
await call("GET", registry);
await call("POST", registry);
await call("GET", entriesPath);
for (const target of ["/api/desktop", "/api/desktop/workspace", `${registry}/`, `${entriesPath}/`, `${entriesPath}/x/`, `${entriesPath}/x/unknown`, `${entriesPath}/x/blocked/other`]) {
  await call("GET", target);
}
await call("POST", entriesPath, null);
await call("POST", entriesPath, "nope");
const dashboard = "$ROOT/a/dashboard.html";
for (const value of [
  [], {}, { path: "" }, { path: " " }, { path: 1 }, { path: dashboard, kind: null }, { path: dashboard, kind: "x" }, { path: dashboard, title: null },
  { path: dashboard, group: 1 }, { path: dashboard, favorite: "yes" }, { path: 1, kind: "x" }, { path: dashboard, kind: "x", title: 1 },
  { path: "a/dashboard.html" }, { path: "$ROOT/a/missing.html" }, { path: "$ROOT/a/notes.txt" }, { path: dashboard, kind: "directory" },
  { path: "$ROOT/a", kind: "file" }, { path: "/" }, { path: "$ROOT/a/alias.css" },
]) await send("POST", entriesPath, value);
await send("POST", entriesPath, { path: dashboard, title: "  驾驶舱 ", group: " 考研 ", favorite: true }); // 0
await send("POST", entriesPath, { path: "$ROOT/a", kind: "directory", title: "  " }); // 1
await send("POST", entriesPath, { path: "$ROOT/a/link.html" }); // 2：链接按真实路径登记
await send("POST", entriesPath, { path: "$ROOT/dirlink/sub/../sub/Page.HTM" }); // 3
await snapshot();
await call("GET", registry);

await blockedRequest("local-html://$ID0;/stamp.js?secret=1");
await blockedRequest("local-html://$ID0;/x.exe");
await blockedRequest("local-html://$ID0;/%2e%2e%2fx.css");
await call("GET", one(0, "blocked"));
await call("GET", registry);
await call("POST", one(0, "blocked"));
await call("GET", one(0, "blocked/clear"));
await call("GET", `${entriesPath}/missing/blocked`);
await call("POST", `${entriesPath}/missing/blocked`);
await call("GET", `${entriesPath}/%/blocked`);
await call("PATCH", `${entriesPath}/%zz`);
await call("POST", one(0, "blocked/clear"));

for (const target of [one(0), one(0, "authorization"), one(0, "relocate"), `${entriesPath}/missing`]) {
  await call("GET", target);
  await call("PUT", target);
}
for (const value of [null, [], {}, { other: 1 }, { mode: "directory" }, { allowedFiles: "x" }, { allowedFiles: [1] }, { assetsDir: 1 }, { allowForms: 1 }, { confirmLegacy: "y" }]) {
  await send("PATCH", one(0, "authorization"), value);
}
await send("PATCH", `${entriesPath}/missing/authorization`, {});
await send("PATCH", one(0, "authorization"), { mode: "companion-assets", allowedFiles: ["stamp.js"] });
await send("PATCH", one(0, "authorization"), { mode: "companion-assets", allowedFiles: ["$ROOT/a/none.js"] });
await send("PATCH", one(0, "authorization"), { allowedFiles: ["$ROOT/a/sub"] });
await send("PATCH", one(0, "authorization"), { mode: "file-only", allowedFiles: ["$ROOT/a/stamp.js"] });
await send("PATCH", one(0, "authorization"), { mode: "file-only", assetsDir: "$ROOT/a" });
await send("PATCH", one(0, "authorization"), { assetsDir: "$ROOT/a/stamp.js" });
await send("PATCH", one(0, "authorization"), { assetsDir: "/" });
await send("PATCH", one(0, "authorization"), { assetsDir: "assets" });
await send("PATCH", one(0, "authorization"), { allowedFiles: ["$ROOT/a/none.js"], assetsDir: "bad" });
await blockedRequest("local-html://$ID0;/stamp.js");
await send("PATCH", one(0, "authorization"), {
  mode: "companion-assets", assetsDir: "$ROOT/a/assets", allowDataAssets: true, allowForms: true,
  allowedFiles: ["$ROOT/a/stamp.js", "$ROOT/a/link-in.css", "$ROOT/a/sub/deep.css", "$ROOT/a/data.json", "$ROOT/a/stamp.js"],
});
await snapshot();
await send("PATCH", one(0, "authorization"), { assetsDir: null });
await send("PATCH", one(0, "authorization"), { mode: "file-only", allowedFiles: [], assetsDir: null });
await send("PATCH", one(0, "authorization"), { mode: "companion-assets" });
for (const value of [{ mode: "file-only" }, { mode: "companion-assets" }, { allowedFiles: [] }, { allowedFiles: ["x"] }, { assetsDir: null }]) {
  await send("PATCH", one(1, "authorization"), value);
}
await send("PATCH", one(1, "authorization"), { allowDataAssets: true });
await snapshot();

for (const value of [null, {}, { path: "x" }, { trustConfirmed: true }, { path: " ", trustConfirmed: true }, { path: "x", trustConfirmed: 1 }]) {
  await send("POST", one(0, "relocate"), value);
}
await send("POST", one(0, "relocate"), { path: "$ROOT/nowhere", trustConfirmed: false });
await send("POST", one(0, "relocate"), { path: "$ROOT/nowhere", trustConfirmed: true });
await send("POST", one(0, "relocate"), { path: "$ROOT/a", trustConfirmed: true });
await send("POST", one(1, "relocate"), { path: dashboard, trustConfirmed: true });
await send("PATCH", one(0, "authorization"), { allowForms: true, assetsDir: "$ROOT/a/assets" });
await send("POST", one(0, "relocate"), { path: "$ROOT/a/sub/index.html", trustConfirmed: true });
await snapshot();

for (const value of [null, [], { title: "" }, { title: " " }, { title: 1 }, { group: 1 }, { favorite: 1 }, { title: "", group: 1 }]) {
  await send("PATCH", one(1), value);
}
await send("PATCH", `${entriesPath}/missing`, {});
await send("PATCH", `${entriesPath}/missing`, { title: "" });
await send("PATCH", one(1), { title: " 新名 ", group: " g ", favorite: true, path: "/ignored" });
await send("PATCH", one(1), {});
await call("DELETE", `${entriesPath}/missing`);
await call("DELETE", one(2));
await call("DELETE", one(2));
await call("GET", one(2, "blocked"));
await rm(path.join(base, "a/sub/index.html"));
api.push(["RM", "$ROOT/a/sub/index.html"]);
await call("GET", registry);
await snapshot();

const names = [
  "b.html", "a/z.html", "a-b.html", "A.html", "_x.html", "10.html", "2.html", "中.html", "啊.html", "第一章.html", "第二章.html", "第十章.html", "é.html",
  "e.html", "Z.html", "a b.html", "a.html", "a/b.htm", "ａ.html", "😀.html", "あ.html", "ア.html", "한.html", "1.html", "-1.html", "(1).html", "重庆.html",
  "长城.html", "a_1.html", "a1.html", "a.HTML", "ß.html", "ss.html", "e\u0301.html", "第1章.html", "附录.html",
];
const sorted = [...names].sort((a, b) => a.localeCompare(b));

const cases = {
  files, links, csp, common, registry: registryText, headerSets, serve, urls, frames, registries, api, names, sorted,
};
const body = Object.entries(cases)
  .map(([key, value]) => {
    const text = Array.isArray(value) ? `[\n${value.map((item) => JSON.stringify(item)).join(",\n")}\n]` : JSON.stringify(value);
    return `${JSON.stringify(key)}:${text}`;
  })
  .join(",\n");
const output = path.join(root, "rust/desktop/src/html/stand_cases.json");
await writeFile(output, anonymous(`{\n${body}\n}\n`));
await rm(base, { recursive: true, force: true });
console.log(`${serve.length} requests, ${registries.length} registries, ${api.length} api steps, ${(await readFile(output)).length} bytes`);
