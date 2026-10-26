import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_dev } from "wrangler";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workerDir = path.join(root, "worker");
const wranglerBin = path.join(root, "node_modules", ".bin", "wrangler");
const USER_A = "usr_test_a";
const USER_B = "usr_test_b";
const HEADER = "x-workbench-test-user";
const DIGITS = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const wranglerEnv = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };
const HTML_TEXT = "<script>alert(1)</script><img src=x onerror=alert(1)>";
const PAGE_KEYS = ["createdAt", "icon", "id", "isFavorite", "parentId", "title", "updatedAt", "version"];

let persistDir;
let worker;
let previousDir;

function body(result) {
  return JSON.parse(result.text);
}

function assertError(result, status, code, message) {
  assert.equal(result.status, status, result.text);
  const parsed = body(result);
  assert.equal(parsed.error.code, code);
  if (message !== undefined) {
    assert.equal(parsed.error.message, message);
  } else {
    assert.equal(typeof parsed.error.message, "string");
  }
  assert.deepEqual(Object.keys(parsed.error).sort(), ["code", "message"]);
  assert.equal(Object.hasOwn(parsed, "stack"), false);
  assert.equal(result.text.includes("D1_ERROR"), false);
}

async function startWorker() {
  return unstable_dev("src/test-main.ts", {
    config: "wrangler.jsonc",
    local: true,
    persistTo: persistDir,
    ip: "127.0.0.1",
    inspectorPort: 0,
    logLevel: "error",
    experimental: {
      disableExperimentalWarning: true,
      testMode: true,
      disableDevRegistry: true,
      testScheduled: true,
    },
  });
}

async function send(user, pathname, options = {}) {
  const headers = new Headers(options.headers);
  if (user) {
    headers.set(HEADER, user);
  }
  const response = await worker.fetch(`http://127.0.0.1${pathname}`, {
    method: options.method ?? "GET",
    headers,
    body: options.body,
  });
  return { status: response.status, text: await response.text(), headers: response.headers };
}

async function createPage(user, fields = {}) {
  const result = await send(user, "/api/pages", {
    method: "POST",
    body: JSON.stringify({ title: "页", ...fields }),
  });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

function block(fields) {
  return {
    parentBlockId: null,
    sortKey: "a0",
    type: "paragraph",
    props: {},
    content: "",
    baseVersion: null,
    ...fields,
  };
}

function text(value, styles = {}) {
  return { type: "text", text: value, styles };
}

function paragraph(value) {
  return [text(value)];
}

async function putBlocks(user, pageId, upserts) {
  const result = await send(user, `/api/pages/${pageId}/blocks`, {
    method: "PUT",
    body: JSON.stringify({ upserts, deletes: [] }),
  });
  assert.equal(result.status, 200, result.text);
  return body(result);
}

async function pageCount(user) {
  let count = 0;
  let cursor = null;
  for (;;) {
    const pathname = cursor === null ? "/api/pages" : `/api/pages?cursor=${encodeURIComponent(cursor)}`;
    const result = await send(user, pathname);
    assert.equal(result.status, 200, result.text);
    const page = body(result);
    count += page.pages.length;
    if (!page.nextCursor) {
      return count;
    }
    cursor = page.nextCursor;
  }
}

async function allBlocks(user, pageId) {
  const blocks = [];
  let cursor = null;
  for (;;) {
    const pathname = cursor === null ? `/api/pages/${pageId}/blocks` : `/api/pages/${pageId}/blocks?cursor=${encodeURIComponent(cursor)}`;
    const result = await send(user, pathname);
    assert.equal(result.status, 200, result.text);
    const page = body(result);
    blocks.push(...page.blocks);
    if (!page.nextCursor) {
      return blocks;
    }
    cursor = page.nextCursor;
  }
}

function tree(blocks) {
  const byParent = new Map();
  for (const block of blocks) {
    const key = block.parentBlockId ?? "";
    const list = byParent.get(key) ?? [];
    list.push(block);
    byParent.set(key, list);
  }
  for (const list of byParent.values()) {
    list.sort((left, right) => {
      if (left.sortKey < right.sortKey) {
        return -1;
      }
      if (left.sortKey > right.sortKey) {
        return 1;
      }
      if (left.id < right.id) {
        return -1;
      }
      if (left.id > right.id) {
        return 1;
      }
      return 0;
    });
  }
  function walk(parentId) {
    return (byParent.get(parentId ?? "") ?? []).map((item) => ({
      type: item.type,
      props: item.props,
      content: item.content,
      children: walk(item.id),
    }));
  }
  return walk(null);
}

function node(type, props, content, children = []) {
  return { type, props, content, children };
}

async function exportMarkdown(user, pageId) {
  return send(user, `/api/pages/${pageId}/markdown`);
}

async function importMarkdown(user, markdown, parentId, key) {
  const headers = { "content-type": "application/json" };
  if (key !== undefined && key !== null) {
    headers["Idempotency-Key"] = key;
  }
  return send(user, "/api/pages/import", {
    method: "POST",
    headers,
    body: JSON.stringify({ markdown, parentId }),
  });
}

function assertLivePage(page) {
  assert.deepEqual(Object.keys(page).sort(), PAGE_KEYS);
}

async function uploadPng(user, name) {
  const reserved = await send(user, "/api/files", {
    method: "POST",
    body: JSON.stringify({ name, contentType: "image/png", byteCount: PNG.byteLength }),
  });
  assert.equal(reserved.status, 201, reserved.text);
  const posted = body(reserved);
  const put = await send(user, posted.uploadPath, { method: "PUT", body: PNG });
  assert.equal(put.status, 200, put.text);
  return posted.id;
}

describe("markdown import export", { concurrency: false }, () => {
  before(async () => {
    previousDir = process.cwd();
    process.chdir(workerDir);
    persistDir = await mkdtemp(path.join(tmpdir(), "workbench-markdown-"));
    execFileSync(
      wranglerBin,
      ["d1", "migrations", "apply", "workbench", "--local", "--persist-to", persistDir, "-c", "wrangler.jsonc"],
      { cwd: workerDir, env: wranglerEnv, stdio: "pipe" },
    );
    worker = await startWorker();
  });

  after(async () => {
    if (worker) {
      await worker.stop();
    }
    if (persistDir) {
      await rm(persistDir, { recursive: true, force: true });
    }
    if (previousDir) {
      process.chdir(previousDir);
    }
  });

  test("约定块和一层嵌套列表往返后类型、props、正文、父子一致，块 id 不同", async () => {
    const mentioned = await createPage(USER_A, { title: "被提及" });
    const parent = await createPage(USER_A, { title: "父页" });
    const page = await createPage(USER_A, { title: "往返", parentId: parent.id });
    const mixed = [
      text("前 "),
      text("粗", { bold: true }),
      text(" "),
      text("斜", { italic: true }),
      text(" "),
      text("删", { strike: true }),
      text(" "),
      text("码", { code: true }),
      text(" "),
      { type: "link", href: "https://example.com/a", content: [text("链", { bold: true })] },
      text(" "),
      { type: "pageMention", props: { pageId: mentioned.id } },
    ];
    const source = [
      block({ id: "md-p", sortKey: "a0", content: mixed }),
      block({ id: "md-h1", sortKey: "a1", type: "heading", props: { level: 1 }, content: paragraph("标题一") }),
      block({ id: "md-h2", sortKey: "a2", type: "heading", props: { level: 2 }, content: paragraph("标题二") }),
      block({ id: "md-h3", sortKey: "a3", type: "heading", props: { level: 3 }, content: paragraph("标题三") }),
      block({ id: "md-b", sortKey: "a4", type: "bulletListItem", content: paragraph("父项") }),
      block({ id: "md-b2", sortKey: "a0", parentBlockId: "md-b", type: "bulletListItem", content: paragraph("子项") }),
      block({ id: "md-n", sortKey: "a5", type: "numberedListItem", content: paragraph("序父") }),
      block({ id: "md-n2", sortKey: "a0", parentBlockId: "md-n", type: "numberedListItem", content: paragraph("序子") }),
      block({ id: "md-on", sortKey: "a6", type: "checkListItem", props: { checked: true }, content: paragraph("已完成") }),
      block({ id: "md-off", sortKey: "a7", type: "checkListItem", props: { checked: false }, content: paragraph("未完成") }),
      block({ id: "md-q", sortKey: "a8", type: "quote", content: paragraph("引用") }),
      block({ id: "md-code", sortKey: "a9", type: "codeBlock", props: { language: "ts" }, content: "const n = 1;" }),
      block({ id: "md-hr", sortKey: "aA", type: "divider", content: null }),
      block({ id: "md-u", sortKey: "aB", content: [text("下划", { bold: true, underline: true })] }),
      block({ id: "md-color", sortKey: "aC", type: "heading", props: { level: 1, textColor: "red" }, content: paragraph("色") }),
    ];
    await putBlocks(USER_A, page.id, source);
    const before = await pageCount(USER_A);
    const exported = await exportMarkdown(USER_A, page.id);
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(exported.headers.get("content-disposition"), "attachment; filename*=UTF-8''%E5%BE%80%E8%BF%94");
    const markdown = exported.text;
    assert.equal(markdown.startsWith("# 往返\n"), true);
    assert.equal(markdown.includes("\n# 标题一\n"), true);
    assert.equal(markdown.includes("\n## 标题二\n"), true);
    assert.equal(markdown.includes("\n### 标题三\n"), true);
    assert.equal(markdown.includes("\n- 父项\n  - 子项\n"), true);
    assert.equal(markdown.includes("\n1. 序父\n  1. 序子\n"), true);
    assert.equal(markdown.includes("\n- [x] 已完成\n"), true);
    assert.equal(markdown.includes("\n- [ ] 未完成\n"), true);
    assert.equal(markdown.includes("\n> 引用\n"), true);
    assert.equal(markdown.includes("\n```ts\nconst n = 1;\n```\n"), true);
    assert.equal(markdown.includes("\n---\n"), true);
    assert.equal(
      markdown.includes(`前 **粗** *斜* ~~删~~ \`码\` [**链**](https://example.com/a) [page](page:${mentioned.id})`),
      true,
    );
    assert.equal(markdown.includes("**下划**"), true);
    assert.equal(markdown.includes("underline"), false);
    assert.equal(markdown.includes("\n# 色\n"), true);
    assert.equal(markdown.includes("textColor"), false);
    const imported = await importMarkdown(USER_A, markdown, parent.id, "md-round");
    assert.equal(imported.status, 201, imported.text);
    const created = body(imported);
    assertLivePage(created);
    assert.equal(created.title, "往返");
    assert.equal(created.parentId, parent.id);
    assert.notEqual(created.id, page.id);
    assert.equal(await pageCount(USER_A), before + 1);
    const importedBlocks = await allBlocks(USER_A, created.id);
    const sourceIds = new Set(source.map((item) => item.id));
    for (const item of importedBlocks) {
      assert.equal(sourceIds.has(item.id), false);
    }
    assert.deepEqual(tree(importedBlocks), [
      node("paragraph", {}, mixed),
      node("heading", { level: 1 }, paragraph("标题一")),
      node("heading", { level: 2 }, paragraph("标题二")),
      node("heading", { level: 3 }, paragraph("标题三")),
      node("bulletListItem", {}, paragraph("父项"), [node("bulletListItem", {}, paragraph("子项"))]),
      node("numberedListItem", {}, paragraph("序父"), [node("numberedListItem", {}, paragraph("序子"))]),
      node("checkListItem", { checked: true }, paragraph("已完成")),
      node("checkListItem", { checked: false }, paragraph("未完成")),
      node("quote", {}, paragraph("引用")),
      node("codeBlock", { language: "ts" }, "const n = 1;"),
      node("divider", {}, null),
      node("paragraph", {}, [text("下划", { bold: true })]),
      node("heading", { level: 1 }, paragraph("色")),
    ]);
    const sourceBlocks = await allBlocks(USER_A, page.id);
    const renamed = await send(USER_A, `/api/pages/${page.id}`, {
      method: "PATCH",
      body: JSON.stringify({ title: "改了原文" }),
    });
    assert.equal(renamed.status, 200, renamed.text);
    const still = await send(USER_A, `/api/pages/${created.id}`);
    assert.equal(still.status, 200, still.text);
    assert.equal(body(still).title, "往返");
    assert.deepEqual(await allBlocks(USER_A, page.id), sourceBlocks);
    assert.equal(sourceBlocks.find((item) => item.id === "md-u").content[0].styles.underline, true);
  });

  test("其余块导出成可见文字，导入后是段落", async () => {
    const page = await createPage(USER_A, { title: "其余" });
    const database = await send(USER_A, "/api/databases", {
      method: "POST",
      body: JSON.stringify({ pageId: page.id, placement: "inline" }),
    });
    assert.equal(database.status, 201, database.text);
    const databaseId = body(database).id;
    await putBlocks(USER_A, page.id, [
      block({ id: "fb-call", sortKey: "a0", type: "callout", content: paragraph("注意") }),
      block({ id: "fb-toggle", sortKey: "a1", type: "toggleListItem", content: paragraph("折叠") }),
      block({
        id: "fb-table",
        sortKey: "a2",
        type: "table",
        content: { rows: [[text("甲"), text("乙")]] },
      }),
      block({ id: "fb-math", sortKey: "a3", type: "mathBlock", content: "x^2" }),
      block({ id: "fb-db", sortKey: "a4", type: "databaseBlock", props: { databaseId }, content: null }),
      block({ id: "fb-cols", sortKey: "a5", type: "columnList", content: null }),
      block({ id: "fb-col-a", sortKey: "a0", parentBlockId: "fb-cols", type: "column", content: null }),
      block({ id: "fb-col-b", sortKey: "a1", parentBlockId: "fb-cols", type: "column", content: null }),
      block({ id: "fb-inner", sortKey: "a0", parentBlockId: "fb-col-a", content: paragraph("栏内") }),
      block({ id: "fb-parent", sortKey: "a6", type: "bulletListItem", content: paragraph("父") }),
      block({ id: "fb-child", sortKey: "a0", parentBlockId: "fb-parent", type: "bulletListItem", content: paragraph("子") }),
      block({ id: "fb-grand", sortKey: "a0", parentBlockId: "fb-child", type: "bulletListItem", content: paragraph("孙") }),
    ]);
    const exported = await exportMarkdown(USER_A, page.id);
    assert.equal(exported.status, 200, exported.text);
    const markdown = exported.text;
    const lines = markdown.split("\n");
    assert.equal(lines.includes("注意"), true);
    assert.equal(lines.includes("> 注意"), false);
    assert.equal(markdown.includes(">"), false);
    assert.equal(lines.includes("折叠"), true);
    assert.equal(lines.some((line) => line.trim() === "- 折叠"), false);
    assert.equal(lines.includes("甲 | 乙"), true);
    assert.equal(lines.includes("x^2"), true);
    assert.equal(lines.includes("数据库"), true);
    assert.equal(markdown.includes(databaseId), false);
    assert.equal(lines.includes("栏内"), true);
    assert.equal(markdown.includes("\n- 父\n  - 子\n"), true);
    assert.equal(markdown.includes("    - 孙"), false);
    assert.equal(lines.includes("孙"), true);
    const imported = await importMarkdown(USER_A, markdown, null, null);
    assert.equal(imported.status, 201, imported.text);
    assert.deepEqual(tree(await allBlocks(USER_A, body(imported).id)), [
      node("paragraph", {}, paragraph("注意")),
      node("paragraph", {}, paragraph("折叠")),
      node("paragraph", {}, paragraph("甲 | 乙")),
      node("paragraph", {}, paragraph("x^2")),
      node("paragraph", {}, paragraph("数据库")),
      node("paragraph", {}, paragraph("栏内")),
      node("bulletListItem", {}, paragraph("父"), [node("bulletListItem", {}, paragraph("子"))]),
      node("paragraph", {}, paragraph("孙")),
    ]);
  });

  test("同一幂等键返回同一页 id", async () => {
    const markdown = "# 幂等\n\n一次\n";
    const before = await pageCount(USER_A);
    const first = await importMarkdown(USER_A, markdown, null, "md-once");
    assert.equal(first.status, 201, first.text);
    const created = body(first);
    assert.equal(created.title, "幂等");
    const second = await importMarkdown(USER_A, markdown, null, "md-once");
    assert.equal(second.status, 201, second.text);
    assert.equal(body(second).id, created.id);
    assert.equal(await pageCount(USER_A), before + 1);
    assert.deepEqual(tree(await allBlocks(USER_A, created.id)), [node("paragraph", {}, paragraph("一次"))]);
  });

  test("同一幂等键配不同正文返回 400，页数不增加", async () => {
    const before = await pageCount(USER_A);
    const first = await importMarkdown(USER_A, "# 另一份\n\n甲\n", null, "md-other");
    assert.equal(first.status, 201, first.text);
    assert.equal(await pageCount(USER_A), before + 1);
    const reused = await importMarkdown(USER_A, "# 另一份\n\n乙\n", null, "md-other");
    assertError(reused, 400, "VALIDATION_ERROR", "Idempotency key was reused with a different import");
    assert.equal(await pageCount(USER_A), before + 1);
    assert.equal(body(await send(USER_A, `/api/pages/${body(first).id}`)).title, "另一份");
  });

  test("脚本和 img 标签留在段落文字里", async () => {
    const page = await createPage(USER_A, { title: "脚本" });
    await putBlocks(USER_A, page.id, [block({ id: "md-html", content: paragraph(HTML_TEXT) })]);
    const exported = await exportMarkdown(USER_A, page.id);
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.text.includes(HTML_TEXT), true);
    assert.equal(exported.text.includes("&lt;"), false);
    const imported = await importMarkdown(USER_A, exported.text, null, null);
    assert.equal(imported.status, 201, imported.text);
    assert.deepEqual(tree(await allBlocks(USER_A, body(imported).id)), [node("paragraph", {}, paragraph(HTML_TEXT))]);
  });

  test("javascript 链接变成纯文本，http 链接保留", async () => {
    const page = await createPage(USER_A, { title: "链接" });
    await putBlocks(USER_A, page.id, [
      block({
        id: "md-link",
        content: [
          text("看"),
          { type: "link", href: "http://example.com/ok", content: [text("站")] },
          { type: "link", href: "javascript:alert(1)", content: [text("点我")] },
        ],
      }),
    ]);
    const exported = await exportMarkdown(USER_A, page.id);
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.text.includes("javascript:"), false);
    assert.equal(exported.text.includes("[站](http://example.com/ok)"), true);
    assert.equal(exported.text.includes("点我"), true);
    const imported = await importMarkdown(USER_A, exported.text, null, null);
    assert.equal(imported.status, 201, imported.text);
    assert.deepEqual(tree(await allBlocks(USER_A, body(imported).id)), [
      node("paragraph", {}, [
        text("看"),
        { type: "link", href: "http://example.com/ok", content: [text("站")] },
        text("点我"),
      ]),
    ]);
  });

  test("超过 100 万字节返回 400，页数不变", async () => {
    const before = await pageCount(USER_A);
    const denied = await importMarkdown(USER_A, "a".repeat(1_000_001), null, "md-huge");
    assertError(denied, 400, "VALIDATION_ERROR", "Import is too large");
    assert.equal(await pageCount(USER_A), before);
  });

  test("超过 500 块返回 400，页数不变", async () => {
    const lines = ["# 太多", ""];
    for (let index = 0; index < 501; index += 1) {
      lines.push("段", "");
    }
    const before = await pageCount(USER_A);
    const denied = await importMarkdown(USER_A, lines.join("\n"), null, "md-many");
    assertError(denied, 400, "VALIDATION_ERROR", "Too many blocks");
    assert.equal(await pageCount(USER_A), before);
  });

  test("别人的页 GET 是 404，别人的 parentId 导入是 404，对方页数不变", async () => {
    const secret = "乙的机密标题不该出现";
    const theirs = await createPage(USER_B, { title: secret });
    const theirCount = await pageCount(USER_B);
    const ourCount = await pageCount(USER_A);
    const read = await exportMarkdown(USER_A, theirs.id);
    assertError(read, 404, "NOT_FOUND", "Not found");
    assert.equal(read.text.includes(secret), false);
    const placed = await importMarkdown(USER_A, "# 不该挂上\n\n正文\n", theirs.id, "md-foreign-parent");
    assertError(placed, 404, "NOT_FOUND", "Not found");
    assert.equal(placed.text.includes(secret), false);
    assert.equal(await pageCount(USER_A), ourCount);
    assert.equal(await pageCount(USER_B), theirCount);
  });

  test("ready 文件恢复同一 fileId，已删文件变成带名称的段落", async () => {
    const page = await createPage(USER_A, { title: "文件页" });
    const fileId = await uploadPng(USER_A, "图.png");
    await putBlocks(USER_A, page.id, [
      block({
        id: "md-img",
        type: "imageBlock",
        props: { fileId, name: "图.png", contentType: "image/png" },
        content: null,
      }),
    ]);
    const exported = await exportMarkdown(USER_A, page.id);
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.text.includes(`[图.png](file:${fileId})`), true);
    const restored = await importMarkdown(USER_A, exported.text, null, "md-file-live");
    assert.equal(restored.status, 201, restored.text);
    assert.deepEqual(tree(await allBlocks(USER_A, body(restored).id)), [
      node("imageBlock", { fileId, name: "图.png", contentType: "image/png" }, null),
    ]);
    const removed = await send(USER_A, `/api/files/${fileId}`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
    const fallen = await importMarkdown(USER_A, exported.text, null, "md-file-gone");
    assert.equal(fallen.status, 201, fallen.text);
    assert.deepEqual(tree(await allBlocks(USER_A, body(fallen).id)), [node("paragraph", {}, paragraph("图.png"))]);
  });

  test("别人的页面提及变成纯文本，整次导入仍成功", async () => {
    const own = await createPage(USER_A, { title: "自己的页" });
    const foreign = await createPage(USER_B, { title: "别人的页" });
    const page = await createPage(USER_A, { title: "提及" });
    await putBlocks(USER_A, page.id, [
      block({
        id: "md-mention",
        content: [
          { type: "pageMention", props: { pageId: own.id } },
          text(" "),
          { type: "pageMention", props: { pageId: foreign.id } },
        ],
      }),
    ]);
    const theirCount = await pageCount(USER_B);
    const exported = await exportMarkdown(USER_A, page.id);
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.text.includes(`[page](page:${own.id})`), true);
    assert.equal(exported.text.includes(`page:${foreign.id}`), true);
    const imported = await importMarkdown(USER_A, exported.text, null, null);
    assert.equal(imported.status, 201, imported.text);
    assert.deepEqual(tree(await allBlocks(USER_A, body(imported).id)), [
      node("paragraph", {}, [
        { type: "pageMention", props: { pageId: own.id } },
        text(" "),
        text(`[page](page:${foreign.id})`),
      ]),
    ]);
    assert.equal(await pageCount(USER_B), theirCount);
  });

  test("50 个短段落的导入和 GET 都在 2 秒内，正文含最后一段的句子", async () => {
    const page = await createPage(USER_A, { title: "五十段" });
    const upserts = [];
    for (let index = 0; index < 50; index += 1) {
      const sentence = index === 49 ? "第五十段结束句" : `段${index}`;
      upserts.push(block({ id: `md50-${index}`, sortKey: `a${DIGITS[index]}`, content: paragraph(sentence) }));
    }
    await putBlocks(USER_A, page.id, upserts);
    const started = performance.now();
    const exported = await exportMarkdown(USER_A, page.id);
    const elapsed = performance.now() - started;
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.headers.get("content-type"), "text/markdown; charset=utf-8");
    assert.equal(exported.text.includes("第五十段结束句"), true);
    assert.equal(elapsed < 2000, true, String(elapsed));
    const lines = ["# 五十导入", ""];
    for (let index = 0; index < 49; index += 1) {
      lines.push(`段${index}`, "");
    }
    lines.push("第五十段结束句", "");
    const importStarted = performance.now();
    const imported = await importMarkdown(USER_A, lines.join("\n"), null, "md-fifty");
    const importElapsed = performance.now() - importStarted;
    assert.equal(imported.status, 201, imported.text);
    assert.equal(importElapsed < 2000, true, String(importElapsed));
    const blocks = await allBlocks(USER_A, body(imported).id);
    assert.equal(blocks.length, 50);
    assert.equal(JSON.stringify(blocks).includes("第五十段结束句"), true);
  });
});
