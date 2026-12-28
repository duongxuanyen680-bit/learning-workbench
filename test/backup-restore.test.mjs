import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { cp, mkdir, mkdtemp, open, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { register } from "node:module";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { after, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { textPdf } from "../scripts/pdf-text-fixture.mjs";
import { realTmpdir } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")));
const {
  acquireWorkspaceLock, expiredDailyBackups, listBackups, openLocalRuntime, pruneDailyBackups, readRestoreRecord, restoreWorkspace, verifyBackup,
} = await import("@workbench/local-runtime");
const { migrateDataDir } = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "data-dir.ts")).href);

const { BackupService } = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "backup-service.ts")).href);

const migrationsDir = path.join(root, "worker", "migrations");
const base = await mkdtemp(path.join(realTmpdir(), "workbench-backup-"));
after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
const makeDir = (name) => mkdtemp(path.join(base, name + "-"));
const openAt = (dataDir, extra = {}) => openLocalRuntime({
  dataDir, assetsDir: path.join(base, "assets"), migrationsDir, mode: "prod", sqliteFileName: "workbench.sqlite", ...extra,
});
const restoreTo = (backupDir, targetDir, extra = {}) =>
  restoreWorkspace({ backupDir, targetDir, migrationsDir, assetsDir: path.join(base, "assets"), ...extra });
const backupOf = (runtime, dir, extra = {}) =>
  runtime.createBackup({ root: dir, kind: "manual", appVersion: "1.2.3", ...extra }).done;

async function call(runtime, method, pathname, body) {
  const raw = body instanceof Uint8Array;
  const response = await runtime.fetch(new Request("http://127.0.0.1" + pathname, {
    method, ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
  }));
  const text = await response.text();
  assert.ok(response.ok, `${method} ${pathname} ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

const makePage = (runtime, title) => call(runtime, "POST", "/api/pages", { title });
const block = (fields) => ({
  parentBlockId: null, sortKey: "a0", type: "paragraph", props: {}, content: "", baseVersion: null, ...fields,
});
const writeBlocks = (runtime, id, upserts) => call(runtime, "PUT", `/api/pages/${id}/blocks`, { upserts, deletes: [] });

async function upload(runtime, name, contentType, bytes) {
  const reserved = await call(runtime, "POST", "/api/files", { name, contentType, byteCount: bytes.byteLength });
  await call(runtime, "PUT", reserved.uploadPath, bytes);
  return reserved;
}

const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

async function download(runtime, file) {
  const response = await runtime.fetch(new Request(`http://127.0.0.1/api/files/${file.id}/content`));
  assert.equal(response.status, 200);
  return new Uint8Array(await response.arrayBuffer());
}

/** 逐行读出所有用户表，确认恢复没有丢行或改值。 */
function dump(dir) {
  const db = new DatabaseSync(path.join(dir, "workbench.sqlite"), { readOnly: true });
  try {
    const result = {};
    for (const { name } of db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all()) {
      result[name] = db.prepare(`SELECT * FROM "${name}"`).all().map((row) => JSON.stringify(Object.values(row).map((value) =>
        value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value))).sort();
    }
    return result;
  } finally {
    db.close();
  }
}

async function noLeftovers(dir) {
  return (await readdir(dir)).filter((name) => name.startsWith("."));
}

async function smallLibrary() {
  const dir = await makeDir("source");
  const runtime = await openAt(dir);
  const page = await makePage(runtime, "第一页");
  await writeBlocks(runtime, page.id, [block({ id: "b1", content: [{ type: "text", text: "原文", styles: {} }] })]);
  const file = await upload(runtime, "记录.txt", "text/plain", new TextEncoder().encode("附件内容"));
  return { dir, runtime, page, file };
}

test("混合资料库在原目录断开后可从备份恢复、核对、编辑并再次打开", async (t) => {
  const source = await makeDir("mixed");
  const outside = await makeDir("outside");
  await writeFile(path.join(outside, "book.html"), "<p>网页</p>");
  const htmlText = JSON.stringify({ version: 2, entries: [{ id: "h1", kind: "file", path: path.join(outside, "book.html"), title: "网页甲" }] });
  const kaoyanText = JSON.stringify({ profilePath: path.join(outside, "profile.json"), skillsRoot: outside });
  await writeFile(path.join(source, "html-registry.json"), htmlText);
  await writeFile(path.join(source, "kaoyan-config.json"), kaoyanText);

  let runtime = await openAt(source);
  for (let index = 0; index < 205; index++) await makePage(runtime, "页 " + index);
  const host = await makePage(runtime, "表格页");
  const table = await call(runtime, "POST", "/api/databases", { pageId: host.id, placement: "inline" });
  const other = await call(runtime, "POST", "/api/databases", { pageId: (await makePage(runtime, "关联页")).id, placement: "page" });
  await call(runtime, "POST", `/api/databases/${table.id}/properties`, { name: "两倍", type: "formula", formula: { source: "2 * 21" } });
  const link = await call(runtime, "POST", `/api/databases/${table.id}/properties`, {
    name: "关联", type: "relation", relation: { targetDatabaseId: other.id, twoWay: true },
  });
  const row = await call(runtime, "POST", `/api/databases/${table.id}/rows`, { title: "行甲" });
  const target = await call(runtime, "POST", `/api/databases/${other.id}/rows`, { title: "行乙" });
  await call(runtime, "PUT", `/api/databases/${table.id}/rows/${row.id}/cells`, { propertyId: link.id, value: [target.id] });
  await writeBlocks(runtime, row.id, [block({ id: "rowbody", content: [{ type: "text", text: "行正文", styles: {} }] })]);
  await writeBlocks(runtime, host.id, [block({ id: "inline", type: "databaseBlock", props: { databaseId: table.id }, content: null })]);
  await call(runtime, "POST", `/api/pages/${row.id}/snapshots`, { source: "manual" });
  const template = await call(runtime, "POST", "/api/templates", { kind: "page", title: "模板甲", databaseId: null });
  const trashed = await makePage(runtime, "已删除页");
  await call(runtime, "DELETE", "/api/pages/" + trashed.id);
  await call(runtime, "POST", "/api/review/library");
  const item = await call(runtime, "POST", "/api/review/items", { kind: "mistake", source: null, subjectId: null });
  const { sessionId } = await call(runtime, "POST", "/api/review/session");
  await call(runtime, "POST", `/api/review/items/${item.id}/answer`, { sessionId, result: "remember" });
  const pdfBytes = textPdf();
  const pdf = await upload(runtime, "讲义.pdf", "application/pdf", pdfBytes);
  const large = new Uint8Array(21 * 1024 * 1024);
  for (let index = 0; index < large.length; index += 4096) large[index] = index / 4096 % 251;
  large.set(pdfBytes);
  const big = await upload(runtime, "大附件.pdf", "application/pdf", large);

  const backups = await makeDir("backups");
  const { backup } = await backupOf(runtime, backups);
  const rowsBefore = await call(runtime, "GET", `/api/databases/${table.id}/rows`);
  await runtime.close();
  const before = dump(source);
  assert.ok(before.pages.length > 200);

  const offline = source + "-offline";
  await rename(source, offline);
  const restored = await makeDir("restored");
  const started = performance.now();
  const record = await restoreTo(backup.path, restored);
  t.diagnostic(`恢复用时 ${Math.round(performance.now() - started)} ms，${record.report.files} 个文件，${record.report.bytes} 字节`);

  assert.equal(record.report.opened, true);
  assert.equal(record.report.foreignKeyIssues, 0);
  assert.equal(record.report.attachments.checked, 2);
  assert.deepEqual(Object.fromEntries(record.report.tables.map((entry) => [entry.name, entry.rows])),
    Object.fromEntries(Object.entries(before).filter(([name]) => !name.startsWith("search_fts")).map(([name, rows]) => [name, rows.length])),
    "报告列出除全文索引内部表以外的全部表");
  assert.deepEqual(dump(restored), before);
  const states = Object.groupBy(record.report.coverage, (entry) => entry.status);
  assert.ok(states.reference.some((entry) => entry.label === "考研台账"));
  assert.ok(states.reference.some((entry) => entry.label === "网页：网页甲"));
  assert.ok(states.unsupported.some((entry) => entry.label === "网页保存的状态"));
  assert.match(await readFile(path.join(restored, "restore-report.md"), "utf8"), /仅记录路径 \| 考研台账/);
  // 确认前不得出现会让程序连接原资料的配置。
  assert.equal(existsSync(path.join(restored, "html-registry.json")), false);
  assert.equal(existsSync(path.join(restored, "kaoyan-config.json")), false);
  assert.deepEqual(record.pending, { html: htmlText, kaoyan: { config: kaoyanText } });
  const metaOf = async (dir) => JSON.parse(await readFile(path.join(dir, "workbench-workspace.json"), "utf8")).workspaceId;
  assert.notEqual(await metaOf(restored), await metaOf(offline));

  runtime = await openAt(restored);
  assert.equal(digest(await download(runtime, pdf)), digest(pdfBytes));
  assert.equal(digest(await download(runtime, big)), digest(large));
  assert.deepEqual(await call(runtime, "GET", `/api/databases/${table.id}/rows`), rowsBefore);
  assert.equal((await call(runtime, "GET", "/api/templates?kind=page")).templates.some((entry) => entry.id === template.id), true);
  assert.equal((await call(runtime, "GET", "/api/review/logs")).logs.length, 1);
  assert.equal((await call(runtime, "GET", `/api/pages/${row.id}/snapshots`)).snapshots.length, 1);
  assert.equal((await call(runtime, "GET", `/api/pages/${host.id}/blocks`)).blocks[0].props.databaseId, table.id);
  const added = await makePage(runtime, "恢复后新建");
  await runtime.close();
  runtime = await openAt(restored);
  assert.equal((await call(runtime, "GET", `/api/pages/${added.id}`)).title, "恢复后新建");
  await runtime.close();
  assert.deepEqual(dump(offline), before);
});

test("损坏、缺失和被改写的备份会被拒绝，目标目录保持为空", async () => {
  const { runtime } = await smallLibrary();
  const backups = await makeDir("backups");
  const { backup } = await backupOf(runtime, backups);
  await runtime.close();
  await verifyBackup(backup.path);
  const manifest = JSON.parse(await readFile(path.join(backup.path, "manifest.json"), "utf8"));
  const blob = manifest.manifest.files.find((file) => file.path.startsWith("data/blobs/")).path;

  const cases = {
    "附件同长度改写": (dir) => writeFile(path.join(dir, blob), "x".repeat(Buffer.byteLength("附件内容"))),
    "附件缺失": (dir) => rm(path.join(dir, blob)),
    "数据库改写": async (dir) => {
      const file = await open(path.join(dir, "data", "workbench.sqlite"), "r+");
      await file.write(Buffer.from("broken"), 0, 6, 5000);
      await file.close();
    },
    "清单截断": (dir) => writeFile(path.join(dir, "manifest.json"), "{\"manifest\":"),
    "清单缺失": (dir) => rm(path.join(dir, "manifest.json")),
    "清单越界": async (dir) => {
      const changed = structuredClone(manifest.manifest);
      changed.files[0].path = "data/../../escape";
      const sealed = { digest: digest(JSON.stringify(changed)), manifest: changed };
      await writeFile(path.join(dir, "manifest.json"), JSON.stringify(sealed));
    },
  };
  for (const [name, damage] of Object.entries(cases)) {
    const dir = path.join(await makeDir("damaged"), backup.id);
    await cp(backup.path, dir, { recursive: true });
    await damage(dir);
    const target = await makeDir("target");
    await assert.rejects(restoreTo(dir, target), { code: "BACKUP_DAMAGED" }, name);
    assert.deepEqual(await readdir(target), [], name);
  }
});

test("恢复拒绝非空目录、备份内部和更新版本的数据库，空间不足时不留文件", async () => {
  const { runtime } = await smallLibrary();
  const { backup } = await backupOf(runtime, await makeDir("backups"));
  await runtime.close();
  const occupied = await makeDir("occupied");
  await writeFile(path.join(occupied, "mine.txt"), "保留");
  await assert.rejects(restoreTo(backup.path, occupied), { code: "INVALID_TARGET" });
  assert.deepEqual(await readdir(occupied), ["mine.txt"]);
  await mkdir(path.join(backup.path, "inner"));
  await assert.rejects(restoreTo(backup.path, path.join(backup.path, "inner")), { code: "INVALID_TARGET" });

  const target = await makeDir("target");
  await assert.rejects(restoreTo(backup.path, target, { io: { freeBytes: async () => 1024 } }), { code: "ENOSPC" });
  await assert.rejects(restoreTo(backup.path, target, {
    io: { afterFile() { throw Object.assign(new Error("full"), { code: "ENOSPC" }); } },
  }), { code: "ENOSPC" });
  assert.deepEqual(await readdir(target), []);

  const older = await makeDir("older-migrations");
  const names = (await readdir(migrationsDir)).sort();
  for (const name of names.slice(0, -1)) await cp(path.join(migrationsDir, name), path.join(older, name));
  await assert.rejects(restoreTo(backup.path, target, { migrationsDir: older }), /不识别的数据库版本/);
  assert.deepEqual(await readdir(target), []);
});

test("备份期间的新写入会等待快照，删除的附件仍完整进入备份", async () => {
  const { runtime, dir, file, page } = await smallLibrary();
  const second = await upload(runtime, "第二个.txt", "text/plain", new TextEncoder().encode("第二份"));
  const backups = await makeDir("backups");
  let release;
  let reached;
  const gate = new Promise((resolve) => { release = resolve; });
  const copying = new Promise((resolve) => { reached = resolve; });
  const job = runtime.createBackup({
    root: backups, kind: "manual", appVersion: "1.2.3",
    io: { async afterFile(name) { if (name.startsWith("blobs/")) { reached(); await gate; } } },
  });
  const during = makePage(runtime, "备份期间新建");
  await job.snapshot;
  await copying;
  const extra = await during;
  await call(runtime, "DELETE", "/api/files/" + file.id);
  await call(runtime, "DELETE", "/api/files/" + second.id);
  await runtime.runScheduled(new Date(Date.now() + 90 * 24 * 60 * 60 * 1000));
  release();
  const { backup } = await job.done;
  assert.equal(backup.problems, 0);
  assert.equal(backup.attachments, 2);
  await verifyBackup(backup.path);
  const target = await makeDir("target");
  await restoreTo(backup.path, target);
  const restored = await openAt(target);
  assert.equal((await call(restored, "GET", `/api/pages/${page.id}`)).title, "第一页");
  assert.equal(Buffer.from(await download(restored, second)).toString(), "第二份");
  await restored.close();
  assert.equal((await call(runtime, "GET", `/api/pages/${extra.id}`)).title, "备份期间新建");
  await runtime.close();
  assert.ok(existsSync(dir));
});

test("关闭工作区会取消备份，磁盘写满也不留下半成品，原库可继续打开", async () => {
  const { runtime, dir, page } = await smallLibrary();
  const backups = await makeDir("backups");
  await assert.rejects(backupOf(runtime, backups, { io: { freeBytes: async () => 0 } }), { code: "ENOSPC" });
  await assert.rejects(backupOf(runtime, backups, {
    io: { afterFile() { throw Object.assign(new Error("full"), { code: "ENOSPC" }); } },
  }), { code: "ENOSPC" });
  assert.deepEqual(await readdir(backups), []);
  let reached;
  const copying = new Promise((resolve) => { reached = resolve; });
  const job = runtime.createBackup({
    root: backups, kind: "manual", appVersion: "1.2.3",
    io: { async afterFile(name) { if (name.startsWith("blobs/")) { reached(); await new Promise((resolve) => setTimeout(resolve, 50)); } } },
  });
  const cancelled = assert.rejects(job.done, { code: "CANCELLED" });
  await copying;
  await runtime.close();
  await cancelled;
  assert.deepEqual(await readdir(backups), []);
  const again = await openAt(dir);
  assert.equal((await call(again, "GET", `/api/pages/${page.id}`)).title, "第一页");
  await again.close();
});

test("恢复后未确认的外部登记会进入后续备份，并与新登记合并", async () => {
  const { dir, runtime } = await smallLibrary();
  const entry = (id) => ({ id, kind: "file", path: path.join(base, id + ".html"), title: id });
  const htmlText = JSON.stringify({ version: 2, entries: [entry("old")] });
  const config = JSON.stringify({ profilePath: path.join(base, "profile.json"), skillsRoot: base });
  const pending = JSON.stringify({ version: 1, items: [] });
  await writeFile(path.join(dir, "html-registry.json"), htmlText);
  await writeFile(path.join(dir, "kaoyan-config.json"), config);
  await writeFile(path.join(dir, "kaoyan-pending.json"), pending);
  const backups = await makeDir("backups");
  const first = await backupOf(runtime, backups);
  await runtime.close();
  const again = async (from) => {
    const opened = await openAt(from);
    const { backup } = await backupOf(opened, backups);
    await opened.close();
    const target = await makeDir("again");
    return { backup, target, record: await restoreTo(backup.path, target) };
  };

  const once = await makeDir("once");
  await restoreTo(first.backup.path, once);
  const second = await again(once);
  assert.deepEqual(second.record.pending, { html: htmlText, kaoyan: { config, pending } });
  const labels = (backup) => backup.coverage.map((item) => item.label);
  assert.deepEqual(labels(second.backup), labels(first.backup));
  assert.equal(existsSync(path.join(second.target, "html-registry.json")), false);
  assert.equal(existsSync(path.join(second.target, "kaoyan-config.json")), false);

  const newer = JSON.stringify({ profilePath: path.join(base, "new.json"), skillsRoot: base });
  await writeFile(path.join(second.target, "html-registry.json"), JSON.stringify({ version: 2, entries: [entry("new")] }));
  await writeFile(path.join(second.target, "kaoyan-config.json"), newer);
  const third = await again(second.target);
  assert.deepEqual(JSON.parse(third.record.pending.html).entries.map((item) => item.id), ["new", "old"]);
  assert.deepEqual(third.record.pending.kaoyan, { config: newer });
  assert.ok(labels(third.backup).includes("上次恢复后未确认的考研配置"));
});

async function dailyService(dir, runtime) {
  const userData = await makeDir("user");
  const failures = [];
  const service = new BackupService({
    userDataDir: () => userData, active: () => ({ runtime, dataDir: dir }), paths: () => ({ assetsDir: base, migrationsDir }),
    appVersion: "1.2.3", enqueue: (task) => task(), failure: (_phase, error) => { failures.push(error); return "失败"; },
    reloadHtml: async () => {}, reloadKaoyan: async () => {}, hasKaoyanConfig: () => false,
  });
  return {
    service, failures,
    // 测试中的备份都在同一天生成，保留策略只留最新一份，因此比较编号。
    newest: async () => (await listBackups(path.join(userData, "backups")))[0],
    later: (days) => new Date(Date.now() + days * 86_400_000),
  };
}
test("只改动网页登记或考研配置也会触发每日备份", async () => {
  const { dir, runtime } = await smallLibrary();
  const { service, newest, later, failures } = await dailyService(dir, runtime);
  await service.checkDaily();
  const first = await newest();
  assert.equal(first.kind, "daily");
  await service.checkDaily(later(1));
  assert.equal((await newest()).id, first.id, "没有变化时不重复备份");
  await writeFile(path.join(dir, "html-registry.json"), JSON.stringify({ version: 2, entries: [] }));
  await service.checkDaily(later(1));
  const second = await newest();
  assert.notEqual(second.id, first.id);
  assert.ok(existsSync(path.join(second.path, "data", "html-registry.json")));
  await writeFile(path.join(dir, "kaoyan-config.json"), JSON.stringify({ profilePath: "p", skillsRoot: "s" }));
  await service.checkDaily(later(2));
  const third = await newest();
  assert.notEqual(third.id, second.id);
  assert.ok(existsSync(path.join(third.path, "data", "kaoyan-config.json")));
  assert.deepEqual(failures, []);
  await runtime.close();
});

test("原附件缺失时仍能备份，并在报告中列为失败", async () => {
  const { runtime, dir } = await smallLibrary();
  await rm(path.join(dir, "blobs"), { recursive: true });
  const { backup } = await backupOf(runtime, await makeDir("backups"));
  await runtime.close();
  assert.equal(backup.problems, 1);
  assert.ok(backup.coverage.some((item) => item.status === "failed" && item.label === "附件：记录.txt"));
  const record = await restoreTo(backup.path, await makeDir("target"));
  assert.equal(record.report.attachments.problems[0].reason, "missing");
});

test("只清理本程序登记的遗留暂存目录，未变化时不重复生成每日备份", async () => {
  const { runtime } = await smallLibrary();
  const backups = await makeDir("backups");
  const mark = async (name, owner) => {
    await mkdir(path.join(backups, name));
    if (owner) await writeFile(path.join(backups, name, "staging.json"), JSON.stringify({ format: "learning-workbench-staging", owner }));
  };
  await mark(".partial-own", runtime.workspaceId);
  await mark(".partial-other", "another");
  await mark(".partial-unknown");
  const daily = { kind: "daily", skipUnchanged: true };
  assert.equal((await backupOf(runtime, backups, daily)).status, "created");
  assert.deepEqual((await noLeftovers(backups)).sort(), [".partial-other", ".partial-unknown"]);
  assert.equal((await backupOf(runtime, backups, daily)).status, "unchanged");
  await makePage(runtime, "有改动");
  assert.equal((await backupOf(runtime, backups, daily)).status, "created");
  assert.equal((await listBackups(backups)).length, 2);
  await runtime.close();
});

test("每日备份保留最近 7 天和最近 4 周，其他备份不受影响", async () => {
  const daily = Array.from({ length: 40 }, (_, index) => {
    const at = new Date(2026, 10, 30 - index, 12);
    return { id: "d" + index, path: "", state: "ok", kind: "daily", workspaceId: "w", createdAt: at.toISOString() };
  });
  const others = [
    { ...daily[39], id: "manual", kind: "manual" }, { ...daily[39], id: "upgrade", kind: "upgrade" },
    { ...daily[39], id: "elsewhere", workspaceId: "x" }, { id: "bad", path: "", state: "damaged" },
  ];
  const expired = new Set(expiredDailyBackups([...daily, ...others], "w").map((item) => item.id));
  const kept = [...daily, ...others].filter((item) => !expired.has(item.id)).map((item) => item.id);
  // 2026-11-30 是周一：最近 7 天为 d0 至 d6，另外三周的周日为 d1、d8、d15。
  assert.deepEqual(kept, ["d0", "d1", "d2", "d3", "d4", "d5", "d6", "d8", "d15", "manual", "upgrade", "elsewhere", "bad"]);

  const { runtime } = await smallLibrary();
  const backups = await makeDir("backups");
  await backupOf(runtime, backups, { kind: "daily" });
  await backupOf(runtime, backups, { kind: "daily" });
  assert.equal((await pruneDailyBackups(backups, runtime.workspaceId)).length, 1);
  assert.equal((await listBackups(backups)).length, 1);
  assert.deepEqual(await noLeftovers(backups), []);
  await runtime.close();
});

test("升级前先备份，备份失败不升级，升级中断后可回到旧版本", async () => {
  const older = await makeDir("older-migrations");
  const names = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
  for (const name of names) await cp(path.join(migrationsDir, name), path.join(older, name));
  const newer = await makeDir("newer-migrations");
  for (const name of names) await cp(path.join(migrationsDir, name), path.join(newer, name));
  await writeFile(path.join(newer, "9998_ok.sql"), "CREATE TABLE upgrade_probe (id TEXT PRIMARY KEY);\n");
  const dir = await makeDir("source");
  let runtime = await openAt(dir, { migrationsDir: older });
  const page = await makePage(runtime, "升级前");
  await runtime.close();
  const before = dump(dir);

  const backups = await makeDir("backups");
  const upgradeBackup = { root: backups, appVersion: "2.0.0" };
  await assert.rejects(openAt(dir, { migrationsDir: newer, upgradeBackup: { ...upgradeBackup, io: { freeBytes: async () => 0 } } }),
    { name: "UpgradeBackupError", code: "ENOSPC" });
  assert.deepEqual(dump(dir), before);

  const broken = await makeDir("broken-migrations");
  await cp(newer, broken, { recursive: true });
  await writeFile(path.join(broken, "9999_broken.sql"), "CREATE TABLE half (id TEXT);\nSELECT * FROM missing_table;\n");
  await assert.rejects(openAt(dir, { migrationsDir: broken, upgradeBackup }));
  const [upgrade] = await listBackups(backups);
  assert.equal(upgrade.kind, "upgrade");
  runtime = await openAt(dir, { migrationsDir: newer, upgradeBackup });
  assert.equal((await call(runtime, "GET", `/api/pages/${page.id}`)).title, "升级前");
  await runtime.close();

  await assert.rejects(openAt(dir, { migrationsDir: older }), { name: "SchemaVersionTooNewError" });
  const oldest = (await listBackups(backups)).at(-1);
  const rollback = await makeDir("rollback");
  await restoreTo(oldest.path, rollback, { migrationsDir: older });
  assert.deepEqual(dump(rollback), before);
  runtime = await openAt(rollback, { migrationsDir: older });
  assert.equal((await call(runtime, "GET", `/api/pages/${page.id}`)).title, "升级前");
  await runtime.close();
});

test("任一历史结构的旧库都能先备份再升级，也能从该备份恢复", async () => {
  const names = (await readdir(migrationsDir)).filter((name) => name.endsWith(".sql")).sort();
  const bytes = new TextEncoder().encode("旧附件");
  for (let count = 1; count < names.length; count++) {
    const dir = await makeDir("legacy");
    const db = new DatabaseSync(path.join(dir, "workbench.sqlite"));
    db.exec("CREATE TABLE schema_migrations (name TEXT PRIMARY KEY)");
    for (const name of names.slice(0, count)) {
      db.exec(await readFile(path.join(migrationsDir, name), "utf8"));
      db.prepare("INSERT INTO schema_migrations (name) VALUES (?)").run(name);
    }
    const insert = db.prepare("INSERT INTO files (user_id, id, byte_count, content_type, r2_key, status) VALUES ('usr_default', ?, ?, 'text/plain', ?, 'ready')");
    insert.run("kept", bytes.byteLength, "kept");
    insert.run("lost", 1, "lost");
    db.close();
    await mkdir(path.join(dir, "blobs"));
    await writeFile(path.join(dir, "blobs", "kept"), bytes);
    const before = dump(dir);

    const backups = await makeDir("backups");
    const runtime = await openAt(dir, { upgradeBackup: { root: backups, appVersion: "2.0.0" } });
    await runtime.close();
    const [upgrade] = await listBackups(backups);
    assert.equal(upgrade.kind, "upgrade", names[count - 1]);
    assert.deepEqual(dump(path.join(upgrade.path, "data")), before);
    const manifest = await verifyBackup(upgrade.path);
    assert.deepEqual(manifest.attachments, { ready: 2, problems: [{ id: "lost", name: "lost", reason: "missing" }] });
    const target = await makeDir("legacy-restored");
    assert.equal((await restoreTo(upgrade.path, target)).report.opened, true);
    assert.deepEqual(new Uint8Array(await readFile(path.join(target, "blobs", "kept"))), bytes);
  }
});

test("定时清理改动数据库后会触发下一次每日备份", async () => {
  const { dir, runtime, page } = await smallLibrary();
  await call(runtime, "DELETE", "/api/pages/" + page.id);
  const { service, newest, later, failures } = await dailyService(dir, runtime);
  await service.checkDaily();
  const first = await newest();
  await runtime.runScheduled(Date.now());
  await service.checkDaily(later(1));
  assert.equal((await newest()).id, first.id, "清理没有改动数据时不重复备份");
  await runtime.runScheduled(later(90).getTime());
  await service.checkDaily(later(91));
  const second = await newest();
  assert.notEqual(second.id, first.id);
  assert.equal(dump(path.join(second.path, "data")).pages.some((row) => row.includes(page.id)), false);
  assert.deepEqual(failures, []);
  await runtime.close();
});
test("恢复从写入到试打开和回滚都持有目标锁，其他实例不能中途打开", async () => {
  const { runtime } = await smallLibrary();
  const { backup } = await backupOf(runtime, await makeDir("backups"));
  await runtime.close();
  // 试打开前读取 assetsDir，借此在交接时刻尝试抢占目标目录。
  const restoreWith = (targetDir, assetsDir) => restoreWorkspace({
    backupDir: backup.path, targetDir, migrationsDir, get assetsDir() { return assetsDir(); },
  });
  const target = await makeDir("contended");
  let rival;
  const { report } = await restoreWith(target, () => {
    rival ??= acquireWorkspaceLock(target);
    return path.join(base, "assets");
  });
  assert.equal((await rival).ok, false);
  assert.equal(report.opened, true);

  const failed = await makeDir("rolled-back");
  await assert.rejects(restoreWith(failed, () => {
    rival = acquireWorkspaceLock(failed);
    throw new Error("试打开失败");
  }), /试打开失败/);
  assert.equal((await rival).ok, false);
  assert.deepEqual(await readdir(failed), []);
  const free = await acquireWorkspaceLock(failed);
  assert.equal(free.ok, true);
  await free.handle.release();
});

test("更换备份位置后，即使资料没有变化也会在新位置生成每日备份", async () => {
  const { dir, runtime } = await smallLibrary();
  const { service, newest, later, failures } = await dailyService(dir, runtime);
  await service.checkDaily();
  const first = await newest();
  const moved = await makeDir("moved");
  assert.deepEqual(await service.setRoot(moved), { status: "done" });
  await service.checkDaily(later(1));
  const backups = await listBackups(moved);
  assert.deepEqual(backups.map((item) => [item.kind, item.state]), [["daily", "ok"]]);
  assert.equal((await newest()).id, first.id);
  await service.checkDaily(later(2));
  assert.equal((await listBackups(moved))[0].id, backups[0].id);
  assert.deepEqual(failures, []);
  await runtime.close();
});
test("新建的空库不生成升级备份", async () => {
  const backups = await makeDir("backups");
  const runtime = await openAt(await makeDir("fresh"), { upgradeBackup: { root: backups, appVersion: "1.0.0" } });
  await runtime.close();
  assert.deepEqual(await readdir(backups), []);
});

test("迁移目录在空间不足或中断时只清理自己的文件，原库可继续打开", async () => {
  const { runtime, dir, page } = await smallLibrary();
  await runtime.close();
  const target = await makeDir("target");
  await writeFile(path.join(target, "mine.txt"), "保留");
  const full = await migrateDataDir(dir, target, { freeBytes: async () => 0 });
  assert.match(full.message, /空间不足/);
  const broken = await migrateDataDir(dir, target, { afterFile(name) { if (name === "workbench.sqlite") throw new Error("中断"); } });
  assert.equal(broken.ok, false);
  assert.deepEqual(await readdir(target), ["mine.txt"]);
  await writeFile(path.join(dir, "workbench.sqlite-wal"), "pending");
  assert.match((await migrateDataDir(dir, target)).message, /未合并的日志/);
  await rm(path.join(dir, "workbench.sqlite-wal"));
  assert.equal((await migrateDataDir(dir, target)).ok, true);
  assert.deepEqual(await noLeftovers(target), []);
  for (const location of [dir, target]) {
    const again = await openAt(location);
    assert.equal((await call(again, "GET", `/api/pages/${page.id}`)).title, "第一页");
    await again.close();
  }
  assert.equal(await readRestoreRecord(target), null);
  assert.ok((await stat(path.join(target, "mine.txt"))).isFile());
});
