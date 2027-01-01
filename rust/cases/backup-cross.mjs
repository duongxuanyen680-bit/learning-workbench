// 新旧实现读写同一批真实文件：备份互相核对和恢复，工作区锁互相识别，只读镜像互相接手。用法：node rust/cases/backup-cross.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { loadSource, MIGRATIONS_DIR, root } from "../../scripts/repo.mjs";

const { acquireWorkspaceLock, listBackups, openLocalRuntime, restoreWorkspace, verifyBackup } =
  await loadSource("@workbench/local-runtime");

// Rust 持锁时由它调起，确认旧实现认得这把锁。
if (process.argv[2] === "probe-lock") {
  const result = await acquireWorkspaceLock(process.argv[3]);
  if (result.ok) await result.handle.release();
  process.exit(result.ok ? 1 : 0);
}

const base = await mkdtemp(path.join(tmpdir(), "backup-cross-"));
const assets = path.join(base, "assets");
const dir = async (name) => {
  const full = path.join(base, name);
  await mkdir(full, { recursive: true });
  return full;
};
const openAt = (dataDir) => openLocalRuntime({ dataDir, assetsDir: assets, migrationsDir: MIGRATIONS_DIR });

async function call(runtime, method, pathname, body) {
  const raw = body instanceof Uint8Array;
  const response = await runtime.fetch(new Request("http://127.0.0.1" + pathname, {
    method, ...(body === undefined ? {} : { body: raw ? body : JSON.stringify(body) }),
  }));
  const text = await response.text();
  assert.ok(response.ok, `${method} ${pathname} ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : null;
}

/** 逐行读出所有用户表。 */
function dump(dataDir) {
  const db = new DatabaseSync(path.join(dataDir, "workbench.sqlite"), { readOnly: true });
  try {
    const tables = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all();
    return Object.fromEntries(tables.map(({ name }) => [name, db.prepare(`SELECT * FROM "${name}"`).all()
      .map((row) => JSON.stringify(Object.values(row).map((value) => value instanceof Uint8Array ? Buffer.from(value).toString("hex") : value)))
      .sort()]));
  } finally {
    db.close();
  }
}

try {
  const source = await dir("source");
  const outside = await dir("outside");
  await writeFile(path.join(outside, "book.html"), "<p>网页</p>");
  await writeFile(path.join(source, "html-registry.json"), JSON.stringify({
    version: 2,
    entries: [
      { id: "h1", kind: "file", path: path.join(outside, "book.html"), title: "网页|甲\n第二行" },
      { id: "h2", kind: "file", path: path.join(outside, "没有.html"), title: "  " },
    ],
  }));
  await writeFile(path.join(source, "kaoyan-config.json"), "\uFEFF{坏掉的配置");
  await writeFile(path.join(source, "kaoyan-pending.json"), JSON.stringify({ version: 1, items: [] }));

  const runtime = await openAt(source);
  for (const title of ["第一页 🌓", "带\"引号\"\\和\u2028分隔"]) {
    const page = await call(runtime, "POST", "/api/pages", { title });
    await call(runtime, "PUT", `/api/pages/${page.id}/blocks`, {
      upserts: [{ id: "b-" + page.id, parentBlockId: null, sortKey: "a0", type: "paragraph", props: {}, baseVersion: null, content: [{ type: "text", text: title, styles: {} }] }],
      deletes: [],
    });
  }
  for (const name of ["记录.txt", "丢失.txt"]) {
    const bytes = new TextEncoder().encode(name + " 内容");
    const reserved = await call(runtime, "POST", "/api/files", { name, contentType: "text/plain", byteCount: bytes.byteLength });
    await call(runtime, "PUT", reserved.uploadPath, bytes);
    if (name === "丢失.txt") {
      const db = new DatabaseSync(path.join(source, "workbench.sqlite"), { readOnly: true });
      const { r2_key: key } = db.prepare("SELECT r2_key FROM files WHERE id = ?").get(reserved.id);
      db.close();
      await rm(path.join(source, "blobs", ...key.split("/")));
    }
  }
  const host = await call(runtime, "POST", "/api/pages", { title: "表格宿主" });
  const table = await call(runtime, "POST", "/api/databases", { pageId: host.id, placement: "page" });
  for (const title of ["行甲, \"引号\"", "=SUM(A1)"]) await call(runtime, "POST", `/api/databases/${table.id}/rows`, { title });
  // 抽样摘要要对浮点数、二进制、空值和没有行号的表给出同样结果。
  const probe = new DatabaseSync(path.join(source, "workbench.sqlite"));
  probe.exec(`CREATE TABLE cross_probe (a, b REAL, c BLOB);
    INSERT INTO cross_probe VALUES (1.5, 1e300, x'00ff'), (NULL, 0.1, x''), ('文', -0.0, NULL), (123456789012, 1e21, x'7f'), (1e-7, 2, 3);
    CREATE TABLE cross_keyed (k TEXT PRIMARY KEY, v) WITHOUT ROWID;
    INSERT INTO cross_keyed VALUES ('乙', 2), ('甲', 100.0);`);
  probe.close();
  const original = dump(source);

  const tsRoot = await dir("ts-backups");
  const { backup } = await runtime.createBackup({ root: tsRoot, kind: "manual", appVersion: "1.2.3" }).done;
  assert.equal(backup.problems, 1);

  // 运行时仍开着，Rust 一侧应认出它的锁。
  const work = await dir("rust");
  const rustSide = (name) => spawnSync("cargo", ["test", "-q", "-p", "workbench-core", "--test", "backup_cross", name, "--", "--ignored"], {
    cwd: path.join(root, "rust"), stdio: "inherit",
    env: { ...process.env, CROSS_SOURCE: source, CROSS_BACKUP: backup.path, CROSS_OUT: work, CROSS_SCRIPT: process.argv[1] },
  }).status;
  const cargo = rustSide("reads_and_writes");
  assert.equal((await runtime.rebuildMirror()).lastError, null);
  await runtime.close();
  assert.equal(cargo, 0, "Rust 一侧失败");

  // Rust 接手旧实现写的镜像，再另写一份交给旧实现接手：两边生成的文件逐字节相同，谁都不需要改写。
  assert.equal(rustSide("takes_over_the_mirror"), 0, "Rust 接手镜像失败");
  const again2 = await openAt(source);
  try {
    const status = await again2.switchMirrorDir("mirror-rust");
    assert.deepEqual([status.lastError, status.conflicts, status.writtenCount, status.removedCount], [null, [], 0, 0]);
    assert.ok(status.skippedCount > 6 && status.lastSyncedAt !== null, String(status.skippedCount));
  } finally {
    await again2.close();
  }

  assert.deepEqual(dump(path.join(work, "restored")), original, "Rust 恢复旧实现的备份");
  const listed = await listBackups(path.join(work, "backups"));
  assert.deepEqual(listed.map((item) => [item.state, item.kind, item.problems, item.attachments]), [["ok", "manual", 1, 2]]);
  const manifest = await verifyBackup(listed[0].path);
  assert.deepEqual(manifest.coverage, backup.coverage);
  assert.deepEqual(manifest.database, (await verifyBackup(backup.path)).database);

  const target = await dir("ts-restored");
  const record = await restoreWorkspace({ backupDir: listed[0].path, targetDir: target, migrationsDir: MIGRATIONS_DIR, assetsDir: assets });
  assert.equal(record.report.opened, true);
  assert.deepEqual(dump(target), original, "旧实现恢复 Rust 的备份");

  // 两边恢复同一份备份，登记原文和报告应一致。
  const rustRecord = JSON.parse(await readFile(path.join(work, "restored", "workbench-restore.json"), "utf8"));
  const again = await dir("ts-restored-ts");
  const tsRecord = await restoreWorkspace({ backupDir: backup.path, targetDir: again, migrationsDir: MIGRATIONS_DIR, assetsDir: assets });
  const comparable = ({ report, pending, version }) => ({ version, pending, report: { ...report, restoredAt: "", durationMs: 0, targetDir: "" } });
  assert.deepEqual(comparable(rustRecord), comparable(tsRecord));
  assert.deepEqual(Object.keys(rustRecord.report), Object.keys(tsRecord.report));
  const reportOf = async (from) => (await readFile(path.join(from, "restore-report.md"), "utf8"))
    .split("\n").filter((line) => !/^- (恢复时间|用时|恢复目录)：/.test(line)).join("\n");
  assert.equal(await reportOf(path.join(work, "restored")), await reportOf(again));
  console.log("cross-check passed: TypeScript -> Rust and Rust -> TypeScript");
} finally {
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
}
