import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import fsPromises from "node:fs/promises";
import { register, syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { mock, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")));
const { pageToMarkdown, markdownToPage } = await import("@workbench/domain");
const { openLocalRuntime, createMirrorWriter, MIRROR_MANIFEST_FILE } = await import("@workbench/local-runtime");
const { createTestHandler } = await import("@workbench/local-runtime/testing");

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function until(check, message, ms = 2000) {
  const deadline = performance.now() + ms;
  while (performance.now() < deadline) {
    try {
      if (await check()) {
        return;
      }
    } catch {
      // 文件可能尚未写出
    }
    await sleep(25);
  }
  throw new Error(message);
}

async function makeDataDir(prefix) {
  const dir = await mkdtemp(path.join(tmpdir(), prefix));
  return dir;
}

function openRuntime(dataDir, options = {}) {
  return openLocalRuntime({
    dataDir,
    assetsDir: path.join(dataDir, "assets"),
    migrationsDir: path.join(root, "worker", "migrations"),
    ...options,
  });
}

async function call(runtime, method, pathname, body) {
  const init = { method };
  if (body !== undefined) {
    init.headers = { "content-type": "application/json" };
    init.body = JSON.stringify(body);
  }
  const response = await runtime.fetch(new Request("http://127.0.0.1" + pathname, init));
  const text = await response.text();
  return { status: response.status, body: text.startsWith("{") || text.startsWith("[") ? JSON.parse(text) : null, text };
}

function block(fields) {
  return { parentBlockId: null, sortKey: "a0", type: "paragraph", props: {}, content: "", baseVersion: null, ...fields };
}

async function createPage(runtime, title) {
  const created = await call(runtime, "POST", "/api/pages", { title, icon: null, parentId: null });
  assert.equal(created.status, 201, created.text);
  return created.body.id;
}

async function putBlocks(runtime, pageId, upserts) {
  const saved = await call(runtime, "PUT", "/api/pages/" + pageId + "/blocks", { upserts, deletes: [] });
  assert.equal(saved.status, 200, saved.text);
}

async function snapshotDir(dir) {
  const out = {};
  async function walk(current, prefix) {
    let names;
    try {
      names = await readdir(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of names) {
      const full = path.join(current, entry.name);
      if (entry.isDirectory()) {
        await walk(full, prefix + entry.name + "/");
      } else {
        out[prefix + entry.name] = createHash("sha256").update(await readFile(full)).digest("hex");
      }
    }
  }
  await walk(dir, "");
  return out;
}

const mathBlocks = [
  { id: "m1", parentBlockId: null, sortKey: "a0", type: "mathBlock", props: {}, content: "x^2" },
];

test("pageToMarkdown：mathBlock 输出独立三行 $$ / LaTeX / $$，mathInline 输出 $formula$", () => {
  const markdown = pageToMarkdown("公式", [
    { id: "b1", parentBlockId: null, sortKey: "a0", type: "mathBlock", props: {}, content: "x^2" },
    {
      id: "b2",
      parentBlockId: null,
      sortKey: "a1",
      type: "paragraph",
      props: {},
      content: [
        { type: "text", text: "前文 ", styles: {} },
        { type: "mathInline", props: { formula: "a+b" } },
        { type: "text", text: " 后文", styles: {} },
      ],
    },
  ]);
  const lines = markdown.split("\n");
  const at = lines.indexOf("$$");
  assert.ok(at >= 0);
  assert.deepEqual(lines.slice(at, at + 3), ["$$", "x^2", "$$"]);
  assert.equal(lines.includes("前文 $a+b$ 后文"), true, markdown);
});

test("markdownToPage：成对 $$ 围栏读回为一段正文，未配对 $$ 保持逐行段落", () => {
  const paired = markdownToPage("# 题\n\n$$\nx^2\n$$\n\n后文\n");
  assert.deepEqual(
    paired.blocks.map((item) => [item.type, item.content.map((node) => node.text).join("")]),
    [["paragraph", "x^2"], ["paragraph", "后文"]],
  );
  const multi = markdownToPage("$$\na\nb\n$$\n");
  assert.equal(multi.blocks.length, 1);
  assert.equal(multi.blocks[0].content.map((node) => node.text).join(""), "a\nb");

  const unpaired = markdownToPage("$$\nx^2\n");
  assert.deepEqual(
    unpaired.blocks.map((item) => item.content.map((node) => node.text).join("")),
    ["$$", "x^2"],
  );

  const exported = pageToMarkdown("往返", mathBlocks);
  const roundTrip = markdownToPage(exported);
  assert.equal(roundTrip.blocks.length, 1);
  assert.equal(roundTrip.blocks[0].type, "paragraph");
  assert.equal(roundTrip.blocks[0].content.map((node) => node.text).join(""), "x^2");
});

test("prod 镜像：含公式页面与数据库在 2 秒内写入 mirror/，UTF-8 无 BOM；移入垃圾箱后 .md 消失", async () => {
  const dataDir = await makeDataDir("workbench-mirror-basic-");
  const runtime = await openRuntime(dataDir);
  try {
    const pageId = await createPage(runtime, "公式页");
    await putBlocks(runtime, pageId, [
      block({ id: "mb1", sortKey: "a0", type: "mathBlock", content: "x^2" }),
      block({
        id: "mb2",
        sortKey: "a1",
        content: [
          { type: "text", text: "行内 ", styles: {} },
          { type: "mathInline", props: { formula: "E=mc^2" } },
        ],
      }),
    ]);
    const hostId = await createPage(runtime, "库宿主");
    const database = await call(runtime, "POST", "/api/databases", { pageId: hostId, placement: "page" });
    assert.equal(database.status, 201, database.text);
    const dbId = database.body.id;

    const mdPath = path.join(dataDir, "mirror", "pages", pageId + ".md");
    const csvPath = path.join(dataDir, "mirror", "databases", dbId + ".csv");
    await until(async () => {
      const text = await readFile(mdPath, "utf8");
      return text.includes("\n$$\nx^2\n$$\n") && text.includes("$E=mc^2$");
    }, "镜像 Markdown 未在 2 秒内出现公式");
    await until(() => existsSync(csvPath), "镜像 CSV 未在 2 秒内出现");

    const mdBytes = await readFile(mdPath);
    assert.notEqual(mdBytes[0], 0xef);
    const lines = mdBytes.toString("utf8").split("\n");
    const at = lines.indexOf("$$");
    assert.deepEqual(lines.slice(at, at + 3), ["$$", "x^2", "$$"]);
    const csvBytes = await readFile(csvPath);
    assert.notEqual(csvBytes[0], 0xef);
    assert.equal(csvBytes.toString("utf8").includes("\r\n"), true);

    const exported = await call(runtime, "GET", "/api/pages/" + pageId + "/markdown");
    assert.equal(exported.status, 200);
    assert.equal(mdBytes.toString("utf8"), exported.text);

    const removed = await call(runtime, "DELETE", "/api/pages/" + pageId);
    assert.equal(removed.status, 200, removed.text);
    await until(() => !existsSync(mdPath), "移入垃圾箱后镜像 .md 未消失");
    const leftovers = (await readdir(path.join(dataDir, "mirror", "pages"))).filter((name) => name.startsWith(".tmp-"));
    assert.deepEqual(leftovers, []);
  } finally {
    await runtime.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("启动时完整导出已有数据；测试运行时不创建 mirror/", async () => {
  const dataDir = await makeDataDir("workbench-mirror-start-");
  let runtime = await openRuntime(dataDir, { testHandler: createTestHandler });
  let pageId;
  try {
    pageId = await createPage(runtime, "旧笔记");
    await sleep(700);
    assert.equal(existsSync(path.join(dataDir, "mirror")), false);
  } finally {
    await runtime.close();
  }
  runtime = await openRuntime(dataDir);
  try {
    await until(() => existsSync(path.join(dataDir, "mirror", "pages", pageId + ".md")), "启动后未导出已有笔记");
  } finally {
    await runtime.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("close() 冲刷待执行的防抖并取消定时器，之后 1 秒 mirror/ 的 SHA-256 不变", async () => {
  const dataDir = await makeDataDir("workbench-mirror-close-");
  const runtime = await openRuntime(dataDir);
  const pageId = await createPage(runtime, "关闭前");
  const renamed = await call(runtime, "PATCH", "/api/pages/" + pageId, { title: "关闭前最后一次改名" });
  assert.equal(renamed.status, 200, renamed.text);
  await runtime.close();
  const mdPath = path.join(dataDir, "mirror", "pages", pageId + ".md");
  assert.equal((await readFile(mdPath, "utf8")).includes("关闭前最后一次改名"), true);
  const before = await snapshotDir(path.join(dataDir, "mirror"));
  await sleep(1000);
  assert.deepEqual(await snapshotDir(path.join(dataDir, "mirror")), before);
  await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test("目录 A 切到目录 B：A 的 mirror/ 不再变化，B 生成自己的 mirror/", async () => {
  const dirA = await makeDataDir("workbench-mirror-a-");
  const dirB = await makeDataDir("workbench-mirror-b-");
  try {
    const a = await openRuntime(dirA);
    const pageA = await createPage(a, "甲目录笔记");
    await a.close();
    await until(() => existsSync(path.join(dirA, "mirror", "pages", pageA + ".md")), "A 镜像缺失");
    const beforeA = await snapshotDir(path.join(dirA, "mirror"));

    const b = await openRuntime(dirB);
    try {
      const pageB = await createPage(b, "乙目录笔记");
      await until(() => existsSync(path.join(dirB, "mirror", "pages", pageB + ".md")), "B 镜像缺失");
      await sleep(1000);
      assert.deepEqual(await snapshotDir(path.join(dirA, "mirror")), beforeA);
      assert.equal(existsSync(path.join(dirB, "mirror", "pages", pageA + ".md")), false);
      assert.equal((await readFile(path.join(dirB, "mirror", "pages", pageB + ".md"), "utf8")).includes("乙目录笔记"), true);
    } finally {
      await b.close();
    }
  } finally {
    await rm(dirA, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    await rm(dirB, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("MirrorWriter：400ms 内连续 schedule 合并；导出进行中的新请求在本轮后补跑一轮；失败不影响调用方", async () => {
  const dataDir = await makeDataDir("workbench-mirror-flight-");
  try {
    let calls = 0;
    let version = 0;
    let failNext = false;
    const data = {
      async listPageTree() {
        calls += 1;
        const snapshot = version;
        await sleep(150);
        if (failNext) {
          failNext = false;
          throw new Error("模拟导出失败");
        }
        return {
          items: [{ id: "p1", parentId: null, title: "单飞页 v" + snapshot, icon: null, isFavorite: false, createdAt: "", updatedAt: "", version: snapshot }],
          nextCursor: null,
        };
      },
      async pageMarkdown(id) {
        return { markdown: "v" + version, filename: id + ".md" };
      },
      async listVisibleDatabases() {
        return { items: [], nextCursor: null };
      },
      async databaseCsv() {
        return null;
      },
      async queryDatabase() {
        return { items: [], nextCursor: null };
      },
    };
    const writer = createMirrorWriter({ dataDir, data });
    await writer.flush();
    assert.equal(calls, 1, "启动时导出一次");
    const mdPath = path.join(dataDir, "mirror", "pages", "p1.md");

    for (let i = 0; i < 5; i += 1) {
      version += 1;
      writer.schedule();
      await sleep(50);
    }
    assert.equal(calls, 1, "防抖窗口内不导出");
    await until(() => calls === 2, "防抖结束后导出一次");
    await writer.flush();
    assert.equal(calls, 2, "连续写入只合并成一次导出");
    assert.equal(await readFile(mdPath, "utf8"), "v5");

    version = 6;
    writer.schedule();
    await sleep(450);
    assert.equal(calls, 3);
    version = 7;
    writer.schedule();
    await sleep(450);
    await writer.flush();
    assert.equal(calls, 4, "导出进行中的写入触发补跑");
    assert.equal(await readFile(mdPath, "utf8"), "v7");

    failNext = true;
    version = 8;
    writer.schedule();
    await sleep(700);
    assert.equal(await readFile(mdPath, "utf8"), "v7", "失败时保留上一版");
    version = 9;
    writer.schedule();
    await writer.flush();
    await until(async () => (await readFile(mdPath, "utf8")) === "v9", "下一次写入后重试成功");

    await writeFile(path.join(dataDir, "mirror", "pages", "stale.md"), "旧");
    await writeFile(path.join(dataDir, "mirror", "pages", ".tmp-leftover"), "旧");
    writer.schedule();
    await writer.close();
    const names = (await readdir(path.join(dataDir, "mirror", "pages"))).sort();
    assert.deepEqual(names, ["p1.md", "stale.md"], "未登记文件必须保留，仅清理 .tmp-* 残留");
    assert.equal(await readFile(path.join(dataDir, "mirror", "pages", "stale.md"), "utf8"), "旧");
    assert.equal(
      writer.getStatus().conflicts.some((item) => item.relativePath === "pages/stale.md" && item.reason === "unmanaged-existing"),
      true,
      JSON.stringify(writer.getStatus().conflicts),
    );
    writer.schedule();
    await sleep(600);
    assert.deepEqual((await readdir(path.join(dataDir, "mirror", "pages"))).sort(), ["p1.md", "stale.md"]);
  } finally {
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("mirror：205 个普通页面全量分页镜像不触发 200 条上限，同时 exportWorkspace 云端上限保持不变", async () => {
  const dataDir = await makeDataDir("workbench-mirror-205-");
  const runtime = await openRuntime(dataDir);
  try {
    const ids = [];
    for (let i = 1; i <= 205; i += 1) {
      const id = await createPage(runtime, "大库笔记-" + i);
      ids.push(id);
    }
    await runtime.close();

    const pagesDir = path.join(dataDir, "mirror", "pages");
    const files = (await readdir(pagesDir)).filter((name) => name.endsWith(".md"));
    assert.equal(files.length, 205, "205 个普通页面必须全部落盘到 mirror/pages/");
    for (const id of [ids[0], ids[100], ids[204]]) {
      const md = await readFile(path.join(pagesDir, id + ".md"), "utf8");
      assert.ok(md.includes("大库笔记-"), md);
    }

    const readme = await readFile(path.join(dataDir, "mirror", "README.md"), "utf8");
    assert.ok(readme.includes("只读镜像"), readme);
    assert.ok(readme.includes("index.json"), readme);

    const index = JSON.parse(await readFile(path.join(dataDir, "mirror", "index.json"), "utf8"));
    assert.equal(index.pages.length, 205);
    const hit = index.pages.find((entry) => entry.title === "大库笔记-205");
    assert.deepEqual(hit, { id: ids[204], title: "大库笔记-205", path: "pages/" + ids[204] + ".md" });

    // 确认云端 exportWorkspace 仍维持 200 条上限
    const reopened = await openRuntime(dataDir);
    try {
      const exported = await call(reopened, "POST", "/api/account/export", { includeFiles: false });
      assert.equal(exported.status, 400, "超过 200 条时云端导出仍应拒绝：" + exported.text);
      assert.ok(exported.text.includes("Export is too large") || exported.text.includes("too large"), exported.text);
    } finally {
      await reopened.close();
    }
  } finally {
    await runtime.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("mirror：数据库行正文落盘到 databases/<dbId>/rows/<rowId>.md、index.json 可按标题检索、删行后清理旧文件", async () => {
  const dataDir = await makeDataDir("workbench-mirror-db-rows-");
  const runtime = await openRuntime(dataDir);
  try {
    const hostId = await createPage(runtime, "行正文宿主库");
    const createdDb = await call(runtime, "POST", "/api/databases", { pageId: hostId, placement: "page" });
    assert.equal(createdDb.status, 201, createdDb.text);
    const dbId = createdDb.body.id;

    const row1 = await call(runtime, "POST", "/api/databases/" + dbId + "/rows", { title: "错题行甲" });
    const row2 = await call(runtime, "POST", "/api/databases/" + dbId + "/rows", { title: "错题行乙" });
    assert.equal(row1.status, 201, row1.text);
    assert.equal(row2.status, 201, row2.text);
    await putBlocks(runtime, row1.body.id, [
      block({ id: "r1-b1", content: "行甲正文：拉格朗日中值定理" }),
      block({ id: "r1-b2", sortKey: "a1", type: "mathBlock", content: "f(b)-f(a)=f'(\\xi)(b-a)" }),
    ]);
    await putBlocks(runtime, row2.body.id, [block({ id: "r2-b1", content: "行乙正文：泰勒展开" })]);

    const row1Md = path.join(dataDir, "mirror", "databases", dbId, "rows", row1.body.id + ".md");
    const row2Md = path.join(dataDir, "mirror", "databases", dbId, "rows", row2.body.id + ".md");
    await until(
      async () => existsSync(row1Md) && (await readFile(row1Md, "utf8")).includes("拉格朗日中值定理"),
      "行甲正文未镜像到 rows/",
      3000,
    );
    await until(
      async () => existsSync(row2Md) && (await readFile(row2Md, "utf8")).includes("泰勒展开"),
      "行乙正文未镜像到 rows/",
      3000,
    );
    assert.equal(existsSync(path.join(dataDir, "mirror", "pages", row1.body.id + ".md")), false, "数据库行不应放进 pages/");

    const indexPath = path.join(dataDir, "mirror", "index.json");
    let index;
    let dbEntry;
    await until(async () => {
      if (!existsSync(indexPath)) return false;
      const parsed = JSON.parse(await readFile(indexPath, "utf8"));
      const entry = parsed.databases.find((item) => item.id === dbId);
      if (!entry) return false;
      const ids = new Set(entry.rows.map((r) => r.id));
      if (!ids.has(row1.body.id) || !ids.has(row2.body.id)) return false;
      index = parsed;
      dbEntry = entry;
      return true;
    }, "index.json 未同步写入该数据库的两行", 3000);
    assert.ok(dbEntry, "index.json 应包含该数据库");
    assert.equal(dbEntry.csv, "databases/" + dbId + ".csv");
    const row1Index = dbEntry.rows.find((r) => r.title === "错题行甲");
    assert.deepEqual(row1Index, {
      id: row1.body.id,
      title: "错题行甲",
      path: "databases/" + dbId + "/rows/" + row1.body.id + ".md",
    });

    // 删除行甲，验证旧 .md 消失
    const deleted1 = await call(runtime, "DELETE", "/api/databases/" + dbId + "/rows/" + row1.body.id);
    assert.equal(deleted1.status, 200, deleted1.text);
    await until(() => !existsSync(row1Md), "删行后旧行 .md 未被清理", 3000);
    assert.equal(existsSync(row2Md), true, "未删的行乙应保留");

    // 删除行乙，验证空 rows/ 目录随之清理
    const deleted2 = await call(runtime, "DELETE", "/api/databases/" + dbId + "/rows/" + row2.body.id);
    assert.equal(deleted2.status, 200, deleted2.text);
    await until(() => !existsSync(path.join(dataDir, "mirror", "databases", dbId)), "全部删行后空数据库行目录应清理", 3000);
  } finally {
    await runtime.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("A1 陌生目录保护：已有 mirror/ 下的手工文件与未知子目录在打开、关闭、重建镜像后 SHA-256 不变，且可另建镜像目录", async () => {
  const dataDir = await makeDataDir("workbench-mirror-stranger-");
  const hashFile = async (filePath) => createHash("sha256").update(await readFile(filePath)).digest("hex");
  const pagesDir = path.join(dataDir, "mirror", "pages");
  const dbsDir = path.join(dataDir, "mirror", "databases");
  const photosDir = path.join(dbsDir, "photos");
  const handMd = path.join(pagesDir, "hand.md");
  const keepCsv = path.join(dbsDir, "keep.csv");
  const keepTxt = path.join(photosDir, "keep.txt");
  await mkdir(pagesDir, { recursive: true });
  await mkdir(photosDir, { recursive: true });
  await writeFile(handMd, "# 手工笔记\n不要删除\n", "utf8");
  await writeFile(keepCsv, "id,note\n1,保留\n", "utf8");
  await writeFile(keepTxt, "KEEP_PHOTO_MARKER\n", "utf8");
  const before = {
    hand: await hashFile(handMd),
    csv: await hashFile(keepCsv),
    txt: await hashFile(keepTxt),
  };

  let runtime = await openRuntime(dataDir);
  try {
    assert.equal(runtime.directoryOwnership, "stranger-non-empty");
    const pageId = await createPage(runtime, "工作台新建笔记");
    const rebuilt = await runtime.rebuildMirror();
    assert.ok(rebuilt);
    assert.equal(rebuilt.legacyDetected, true);
    assert.ok(rebuilt.legacyPreview.some((item) => item.relativePath === "pages/hand.md" && item.status === "extra"));
    assert.ok(rebuilt.conflicts.some((item) => item.relativePath === "pages/hand.md" && item.reason === "unmanaged-existing"));
    assert.ok(rebuilt.conflicts.some((item) => item.relativePath === "databases/keep.csv" && item.reason === "unmanaged-existing"));
    assert.ok(rebuilt.conflicts.some((item) => item.relativePath === "databases/photos" && item.reason === "unmanaged-existing"));
    assert.equal(existsSync(path.join(pagesDir, pageId + ".md")), true);

    await runtime.close();
    assert.deepEqual(
      { hand: await hashFile(handMd), csv: await hashFile(keepCsv), txt: await hashFile(keepTxt) },
      before,
    );

    runtime = await openRuntime(dataDir);
    assert.equal(runtime.directoryOwnership, "workbench");
    const reopenedStatus = await runtime.rebuildMirror();
    assert.ok(reopenedStatus);
    assert.equal(existsSync(path.join(dataDir, "mirror", MIRROR_MANIFEST_FILE)), true);
    assert.equal(reopenedStatus.writtenCount, 0, "内容未变更时重建不应重复改写文件");
    assert.deepEqual(
      { hand: await hashFile(handMd), csv: await hashFile(keepCsv), txt: await hashFile(keepTxt) },
      before,
    );

    // 外部修改受管文件：保留手工修改并报告 externally-modified，即使删除该页面也不删外部改动文件
    const managedMd = path.join(pagesDir, pageId + ".md");
    const editedContent = "# 外部手工编辑\n禁止覆盖\n";
    await writeFile(managedMd, editedContent, "utf8");
    const editedHash = await hashFile(managedMd);
    const conflictStatus = await runtime.rebuildMirror();
    assert.ok(
      conflictStatus.conflicts.some((item) => item.relativePath === "pages/" + pageId + ".md" && item.reason === "externally-modified"),
      JSON.stringify(conflictStatus.conflicts),
    );
    assert.equal(await hashFile(managedMd), editedHash);
    const deleted = await call(runtime, "DELETE", "/api/pages/" + pageId);
    assert.equal(deleted.status, 200, deleted.text);
    const afterDeleteStatus = await runtime.rebuildMirror();
    assert.ok(afterDeleteStatus.conflicts.some((item) => item.relativePath === "pages/" + pageId + ".md" && item.reason === "externally-modified"));
    assert.equal(await hashFile(managedMd), editedHash);

    // 另建镜像目录：新建纯净镜像目录，原陌生目录内容保持不变
    const altStatus = await runtime.switchMirrorDir("mirror-workbench");
    assert.ok(altStatus);
    assert.equal(altStatus.mirrorDirName, "mirror-workbench");
    assert.equal(existsSync(path.join(dataDir, "mirror-workbench", "index.json")), true);
    assert.deepEqual(
      { hand: await hashFile(handMd), csv: await hashFile(keepCsv), txt: await hashFile(keepTxt) },
      before,
    );
    await runtime.close();
  } finally {
    await runtime.close().catch(() => undefined);
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

test("镜像清单更新失败或中断后，下一轮仍能认出自己写出的文件，外部改动照旧保留", async () => {
  const dataDir = await makeDataDir("workbench-mirror-unrecorded-");
  const root = path.join(dataDir, "mirror");
  const manifest = path.join(root, MIRROR_MANIFEST_FILE);
  const hidden = path.join(dataDir, "manifest-saved");
  let runtime = await openRuntime(dataDir);
  /** 让清单替换失败，其余文件照常写出。 */
  const failManifest = async (change) => {
    const saved = await readFile(manifest);
    const originalRename = fsPromises.rename;
    mock.method(fsPromises, "rename", async (from, to) => {
      if (path.basename(to) === MIRROR_MANIFEST_FILE) throw Object.assign(new Error("占用"), { code: "EIO" });
      return originalRename(from, to);
    });
    syncBuiltinESMExports();
    try {
      await change();
      const status = await runtime.rebuildMirror();
      assert.equal(status.errorCode, "EIO");
      assert.deepEqual(await readFile(manifest), saved);
    } finally {
      mock.restoreAll();
      syncBuiltinESMExports();
    }
  };
  try {
    await runtime.rebuildMirror();
    let pageId;
    await failManifest(async () => { pageId = await createPage(runtime, "第一版"); });
    const managed = path.join(root, "pages", pageId + ".md");
    assert.match(await readFile(managed, "utf8"), /第一版/);

    // 同一进程内，内容又有变化时仍应更新。
    const renamed = await call(runtime, "PATCH", "/api/pages/" + pageId, { title: "第二版" });
    assert.equal(renamed.status, 200, renamed.text);
    let status = await runtime.rebuildMirror();
    assert.deepEqual([status.lastError, status.conflicts], [null, []]);
    assert.match(await readFile(managed, "utf8"), /第二版/);

    // 写出文件后进程中断：清单停在旧版，重开后按相同内容补记。
    await writeFile(hidden, await readFile(manifest));
    const third = await call(runtime, "PATCH", "/api/pages/" + pageId, { title: "第三版" });
    assert.equal(third.status, 200, third.text);
    await runtime.close();
    await writeFile(manifest, await readFile(hidden));
    runtime = await openRuntime(dataDir);
    status = await runtime.rebuildMirror();
    assert.deepEqual([status.lastError, status.conflicts], [null, []]);

    // 不在清单中的文件即使内容相同也不认领，重建多少次都保留。
    const foreign = JSON.parse(await readFile(manifest, "utf8"));
    delete foreign.files["pages/" + pageId + ".md"];
    await runtime.close();
    await writeFile(manifest, JSON.stringify(foreign));
    runtime = await openRuntime(dataDir);
    for (let i = 0; i < 2; i += 1) {
      status = await runtime.rebuildMirror();
      assert.deepEqual(status.conflicts.map((item) => item.reason), ["unmanaged-existing"]);
    }
    await runtime.close();
    await writeFile(manifest, await readFile(hidden));
    runtime = await openRuntime(dataDir);
    status = await runtime.rebuildMirror();
    assert.deepEqual([status.lastError, status.conflicts], [null, []]);

    // 清单失败后又被外部修改的文件不能覆盖。
    await failManifest(() => call(runtime, "PATCH", "/api/pages/" + pageId, { title: "第四版" }));
    await writeFile(managed, "外部改动");
    status = await runtime.rebuildMirror();
    assert.deepEqual(status.conflicts.map((item) => [item.relativePath, item.reason]), [["pages/" + pageId + ".md", "externally-modified"]]);
    assert.equal(await readFile(managed, "utf8"), "外部改动");
  } finally {
    await runtime.close();
    await rm(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
test("writeAtomic：不支持硬链接的文件系统回退到独占创建，且已有文件绝不被覆盖", async () => {
  const { writeAtomic } = await import(
    pathToFileURL(path.join(root, "packages", "local-runtime", "src", "workspace-files.ts")).href
  );
  const dir = await makeDataDir("workbench-write-atomic-nolink-");
  try {
    const target = path.join(dir, "workbench-workspace.json");
    const makeLinkError = (code) => Object.assign(new Error(`mock ${code}`), { code });
    const created = await writeAtomic(target, "{\"ok\":true}\n", undefined, {
      linkFile: async () => {
        throw makeLinkError("ENOTSUP");
      },
    });
    assert.equal(created, true);
    assert.equal(await readFile(target, "utf8"), "{\"ok\":true}\n");

    const preserved = await writeAtomic(target, "{\"ok\":false}\n", undefined, {
      linkFile: async () => {
        throw makeLinkError("EPERM");
      },
    });
    assert.equal(preserved, false);
    assert.equal(await readFile(target, "utf8"), "{\"ok\":true}\n");

    const otherTarget = path.join(dir, "exdev.json");
    const createdExdev = await writeAtomic(otherTarget, "exdev-ok\n", undefined, {
      linkFile: async () => {
        throw makeLinkError("EXDEV");
      },
    });
    assert.equal(createdExdev, true);
    assert.equal(await readFile(otherTarget, "utf8"), "exdev-ok\n");
    assert.deepEqual((await readdir(dir)).filter((name) => name.startsWith(".tmp-")), []);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
