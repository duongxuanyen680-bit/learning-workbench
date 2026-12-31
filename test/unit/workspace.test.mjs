import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, test } from "node:test";
import { loadSource, MIGRATIONS_DIR } from "../../scripts/repo.mjs";
import { realTmpdir } from "../../scripts/test-helpers.mjs";

const { Workspace } = await loadSource("apps/desktop/src/workspace.ts");

const base = await mkdtemp(path.join(realTmpdir(), "workbench-workspace-"));
after(() => rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

/** 一个已经打开默认目录的工作区。`calls` 记下它对外发出的通知。 */
async function opened(t, overrides = {}) {
  const userDataDir = await mkdtemp(path.join(base, "user-"));
  const calls = [];
  const workspace = new Workspace({
    userDataDir, appVersion: "1.2.3", assetsDir: base, migrationsDir: MIGRATIONS_DIR,
    diagnostics: { record: async () => {}, failure: () => "请重试。" },
    backups: { upgradeRoot: async () => path.join(userDataDir, "backups"), startSchedule() {}, stopSchedule() {} },
    html: { load: async () => {} },
    kaoyan: { reload: async () => {}, close: async () => {} },
    quitting: () => false,
    saveEdits: async () => true,
    resumeEdits: () => calls.push("resume"),
    mirrorChanged() {},
    lost: () => calls.push("lost"),
    ...overrides,
  });
  assert.equal((await workspace.open()).mode, "ready");
  t.after(async () => {
    await workspace.close();
    await workspace.release();
  });
  return { workspace, userDataDir, calls };
}

async function brokenDir() {
  const dir = await mkdtemp(path.join(base, "broken-"));
  await writeFile(path.join(dir, "workbench.sqlite"), "这不是数据库");
  return dir;
}

const modules = (workspace) => workspace.fetch(new Request("http://127.0.0.1/api/modules"));

test("换目录：新库可用后才改设置，之后请求都走新库", async (t) => {
  const { workspace, userDataDir } = await opened(t);
  const first = workspace.current.runtime;
  const next = await mkdtemp(path.join(base, "next-"));
  assert.equal(await workspace.switchTo(next), true);
  assert.notEqual(workspace.current.runtime, first);
  assert.deepEqual(workspace.location, { dataDir: next, configured: true });
  assert.ok((await readFile(path.join(userDataDir, "desktop-settings.json"), "utf8")).includes(path.basename(next)));
  assert.equal((await modules(workspace)).status, 200);
});

test("换目录：新库打不开就回到原库，编辑器继续可用", async (t) => {
  const { workspace, calls } = await opened(t);
  const before = workspace.location;
  await assert.rejects(workspace.switchTo(await brokenDir()));
  assert.deepEqual(workspace.location, before);
  assert.equal((await modules(workspace)).status, 200);
  assert.deepEqual(calls, ["resume"]);
});

test("换目录：还有没存好的更改时不动原库", async (t) => {
  const { workspace } = await opened(t, { saveEdits: async () => false });
  const first = workspace.current.runtime;
  const next = await mkdtemp(path.join(base, "next-"));
  await assert.rejects(workspace.switchTo(next), /请先处理未保存的更改/);
  assert.equal(workspace.current.runtime, first);
});

test("换目录：新旧两个库都打不开时进入恢复模式，再选一个目录可以恢复", async (t) => {
  let fail = false;
  const { workspace, calls } = await opened(t, {
    html: { load: async () => { if (fail) throw Object.assign(new Error("denied"), { code: "EACCES" }); } },
  });
  fail = true;
  await assert.rejects(workspace.switchTo(await mkdtemp(path.join(base, "next-"))), /没有目录读写权限/);
  assert.deepEqual(calls, ["lost"]);
  assert.equal(workspace.startup.mode, "recovery");
  assert.equal(workspace.current, null);
  assert.deepEqual(workspace.location, { dataDir: "", configured: false });
  assert.equal((await modules(workspace)).status, 503);

  fail = false;
  const empty = await mkdtemp(path.join(base, "empty-"));
  assert.match((await workspace.openInstead(empty, { existing: true })).message, /不包含已有工作台数据库/);
  assert.deepEqual(await workspace.openInstead(empty), { status: "switched", dataDir: empty });
  assert.equal(workspace.startup.mode, "ready");
});

test("排队期间换了工作区，针对旧工作区的操作不再执行", async (t) => {
  const { workspace } = await opened(t);
  const next = path.join(base, "queued");
  await mkdir(next);
  let ran = false;
  const switching = workspace.enqueue(() => workspace.switchTo(next));
  const stale = workspace.enqueueCurrent(() => { ran = true; return "done"; }, () => "changed");
  await switching;
  assert.equal(await stale, "changed");
  assert.equal(ran, false);
  assert.equal(await workspace.enqueueCurrent(() => "done", () => "changed"), "done");
});
