import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")));
const { pageToMarkdown, markdownToPage } = await import("@workbench/domain");
const { openLocalRuntime, createMirrorWriter } = await import("@workbench/local-runtime");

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

function openRuntime(dataDir, mode) {
  return openLocalRuntime({
    dataDir,
    assetsDir: path.join(dataDir, "assets"),
    migrationsDir: path.join(root, "worker", "migrations"),
    mode,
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
  const runtime = await openRuntime(dataDir, "prod");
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
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("启动时完整导出已有数据；mode test 不创建 mirror/", async () => {
  const dataDir = await makeDataDir("workbench-mirror-start-");
  let runtime = await openRuntime(dataDir, "test");
  let pageId;
  try {
    pageId = await createPage(runtime, "旧笔记");
    await sleep(700);
    assert.equal(existsSync(path.join(dataDir, "mirror")), false);
  } finally {
    await runtime.close();
  }
  runtime = await openRuntime(dataDir, "prod");
  try {
    await until(() => existsSync(path.join(dataDir, "mirror", "pages", pageId + ".md")), "启动后未导出已有笔记");
  } finally {
    await runtime.close();
    await rm(dataDir, { recursive: true, force: true });
  }
});

test("close() 冲刷待执行的防抖并取消定时器，之后 1 秒 mirror/ 的 SHA-256 不变", async () => {
  const dataDir = await makeDataDir("workbench-mirror-close-");
  const runtime = await openRuntime(dataDir, "prod");
  const pageId = await createPage(runtime, "关闭前");
  const renamed = await call(runtime, "PATCH", "/api/pages/" + pageId, { title: "关闭前最后一次改名" });
  assert.equal(renamed.status, 200, renamed.text);
  await runtime.close();
  const mdPath = path.join(dataDir, "mirror", "pages", pageId + ".md");
  assert.equal((await readFile(mdPath, "utf8")).includes("关闭前最后一次改名"), true);
  const before = await snapshotDir(path.join(dataDir, "mirror"));
  await sleep(1000);
  assert.deepEqual(await snapshotDir(path.join(dataDir, "mirror")), before);
  await rm(dataDir, { recursive: true, force: true });
});

test("目录 A 切到目录 B：A 的 mirror/ 不再变化，B 生成自己的 mirror/", async () => {
  const dirA = await makeDataDir("workbench-mirror-a-");
  const dirB = await makeDataDir("workbench-mirror-b-");
  try {
    const a = await openRuntime(dirA, "prod");
    const pageA = await createPage(a, "甲目录笔记");
    await a.close();
    await until(() => existsSync(path.join(dirA, "mirror", "pages", pageA + ".md")), "A 镜像缺失");
    const beforeA = await snapshotDir(path.join(dirA, "mirror"));

    const b = await openRuntime(dirB, "prod");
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
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test("MirrorWriter：400ms 内连续 schedule 合并；导出进行中的新请求在本轮后补跑一轮；失败不影响调用方", async () => {
  const dataDir = await makeDataDir("workbench-mirror-flight-");
  try {
    let calls = 0;
    let version = 0;
    let failNext = false;
    const data = {
      async exportWorkspace() {
        calls += 1;
        const snapshot = version;
        await sleep(150);
        if (failNext) {
          failNext = false;
          throw new Error("模拟导出失败");
        }
        return [{ name: "导出说明.txt", text: "" }, { name: "pages/p1.md", text: "v" + snapshot }];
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
    assert.deepEqual(names, ["p1.md"]);
    writer.schedule();
    await sleep(600);
    assert.equal((await readdir(path.join(dataDir, "mirror", "pages"))).length, 1);
  } finally {
    await rm(dataDir, { recursive: true, force: true });
  }
});
