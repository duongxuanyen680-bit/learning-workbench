import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertError, openApi } from "./helpers/api-suite.mjs";
import { block, sortKey, USER_A, USER_B } from "./helpers/records.mjs";

const { send, sql, createPage, listPages, getBlocks, putBlocks, uploadFile } = await openApi();
const PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  "base64",
);
const HTML_TEXT = "<script>alert(1)</script><img src=x onerror=alert(1)>";
const PAGE_KEYS = ["createdAt", "icon", "id", "isFavorite", "parentId", "title", "updatedAt", "version"];

function text(value, styles = {}) {
  return { type: "text", text: value, styles };
}

function plainText(value) {
  return [text(value)];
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

describe("markdown import export", { concurrency: false }, () => {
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
      block({ id: "md-h1", sortKey: "a1", type: "heading", props: { level: 1 }, content: plainText("标题一") }),
      block({ id: "md-h2", sortKey: "a2", type: "heading", props: { level: 2 }, content: plainText("标题二") }),
      block({ id: "md-h3", sortKey: "a3", type: "heading", props: { level: 3 }, content: plainText("标题三") }),
      block({ id: "md-b", sortKey: "a4", type: "bulletListItem", content: plainText("父项") }),
      block({ id: "md-b2", sortKey: "a0", parentBlockId: "md-b", type: "bulletListItem", content: plainText("子项") }),
      block({ id: "md-n", sortKey: "a5", type: "numberedListItem", content: plainText("序父") }),
      block({ id: "md-n2", sortKey: "a0", parentBlockId: "md-n", type: "numberedListItem", content: plainText("序子") }),
      block({ id: "md-on", sortKey: "a6", type: "checkListItem", props: { checked: true }, content: plainText("已完成") }),
      block({ id: "md-off", sortKey: "a7", type: "checkListItem", props: { checked: false }, content: plainText("未完成") }),
      block({ id: "md-q", sortKey: "a8", type: "quote", content: plainText("引用") }),
      block({ id: "md-code", sortKey: "a9", type: "codeBlock", props: { language: "ts" }, content: "const n = 1;" }),
      block({ id: "md-hr", sortKey: "aA", type: "divider", content: null }),
      block({ id: "md-u", sortKey: "aB", content: [text("下划", { bold: true, underline: true })] }),
      block({ id: "md-color", sortKey: "aC", type: "heading", props: { level: 1, textColor: "red" }, content: plainText("色") }),
    ];
    await putBlocks(USER_A, page.id, source);
    const before = (await listPages(USER_A)).length;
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
    const created = imported.body;
    assertLivePage(created);
    assert.equal(created.title, "往返");
    assert.equal(created.parentId, parent.id);
    assert.notEqual(created.id, page.id);
    assert.equal((await listPages(USER_A)).length, before + 1);
    const importedBlocks = await getBlocks(USER_A, created.id);
    const sourceIds = new Set(source.map((item) => item.id));
    for (const item of importedBlocks) {
      assert.equal(sourceIds.has(item.id), false);
    }
    assert.deepEqual(tree(importedBlocks), [
      node("paragraph", {}, mixed),
      node("heading", { level: 1 }, plainText("标题一")),
      node("heading", { level: 2 }, plainText("标题二")),
      node("heading", { level: 3 }, plainText("标题三")),
      node("bulletListItem", {}, plainText("父项"), [node("bulletListItem", {}, plainText("子项"))]),
      node("numberedListItem", {}, plainText("序父"), [node("numberedListItem", {}, plainText("序子"))]),
      node("checkListItem", { checked: true }, plainText("已完成")),
      node("checkListItem", { checked: false }, plainText("未完成")),
      node("quote", {}, plainText("引用")),
      node("codeBlock", { language: "ts" }, "const n = 1;"),
      node("divider", {}, null),
      node("paragraph", {}, [text("下划", { bold: true })]),
      node("heading", { level: 1 }, plainText("色")),
    ]);
    const sourceBlocks = await getBlocks(USER_A, page.id);
    const renamed = await send(USER_A, `/api/pages/${page.id}`, {
      method: "PATCH",
      body: JSON.stringify({ title: "改了原文" }),
    });
    assert.equal(renamed.status, 200, renamed.text);
    const still = await send(USER_A, `/api/pages/${created.id}`);
    assert.equal(still.status, 200, still.text);
    assert.equal(still.body.title, "往返");
    assert.deepEqual(await getBlocks(USER_A, page.id), sourceBlocks);
    assert.equal(sourceBlocks.find((item) => item.id === "md-u").content[0].styles.underline, true);
  });

  test("其余块导出成可见文字，导入后是段落", async () => {
    const page = await createPage(USER_A, { title: "其余" });
    const database = await send(USER_A, "/api/databases", {
      method: "POST",
      body: JSON.stringify({ pageId: page.id, placement: "inline" }),
    });
    assert.equal(database.status, 201, database.text);
    const databaseId = database.body.id;
    await putBlocks(USER_A, page.id, [
      block({ id: "fb-call", sortKey: "a0", type: "callout", content: plainText("注意") }),
      block({ id: "fb-toggle", sortKey: "a1", type: "toggleListItem", content: plainText("折叠") }),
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
      block({ id: "fb-inner", sortKey: "a0", parentBlockId: "fb-col-a", content: plainText("栏内") }),
      block({ id: "fb-parent", sortKey: "a6", type: "bulletListItem", content: plainText("父") }),
      block({ id: "fb-child", sortKey: "a0", parentBlockId: "fb-parent", type: "bulletListItem", content: plainText("子") }),
      block({ id: "fb-grand", sortKey: "a0", parentBlockId: "fb-child", type: "bulletListItem", content: plainText("孙") }),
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
    assert.deepEqual(tree(await getBlocks(USER_A, imported.body.id)), [
      node("paragraph", {}, plainText("注意")),
      node("paragraph", {}, plainText("折叠")),
      node("paragraph", {}, plainText("甲 | 乙")),
      node("paragraph", {}, plainText("x^2")),
      node("paragraph", {}, plainText("数据库")),
      node("paragraph", {}, plainText("栏内")),
      node("bulletListItem", {}, plainText("父"), [node("bulletListItem", {}, plainText("子"))]),
      node("paragraph", {}, plainText("孙")),
    ]);
  });

  test("同一幂等键返回同一页 id", async () => {
    const markdown = "# 幂等\n\n一次\n";
    const before = (await listPages(USER_A)).length;
    const first = await importMarkdown(USER_A, markdown, null, "md-once");
    assert.equal(first.status, 201, first.text);
    const created = first.body;
    assert.equal(created.title, "幂等");
    const second = await importMarkdown(USER_A, markdown, null, "md-once");
    assert.equal(second.status, 201, second.text);
    assert.equal(second.body.id, created.id);
    assert.equal((await listPages(USER_A)).length, before + 1);
    assert.deepEqual(tree(await getBlocks(USER_A, created.id)), [node("paragraph", {}, plainText("一次"))]);
  });

  test("同一幂等键配不同正文返回 400，页数不增加", async () => {
    const before = (await listPages(USER_A)).length;
    const first = await importMarkdown(USER_A, "# 另一份\n\n甲\n", null, "md-other");
    assert.equal(first.status, 201, first.text);
    assert.equal((await listPages(USER_A)).length, before + 1);
    const reused = await importMarkdown(USER_A, "# 另一份\n\n乙\n", null, "md-other");
    assertError(reused, 400, "VALIDATION_ERROR", "Idempotency key was reused with a different import");
    assert.equal((await listPages(USER_A)).length, before + 1);
    assert.equal((await send(USER_A, `/api/pages/${first.body.id}`)).body.title, "另一份");
  });

  test("脚本和 img 标签留在段落文字里", async () => {
    const page = await createPage(USER_A, { title: "脚本" });
    await putBlocks(USER_A, page.id, [block({ id: "md-html", content: plainText(HTML_TEXT) })]);
    const exported = await exportMarkdown(USER_A, page.id);
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.text.includes(HTML_TEXT), true);
    assert.equal(exported.text.includes("&lt;"), false);
    const imported = await importMarkdown(USER_A, exported.text, null, null);
    assert.equal(imported.status, 201, imported.text);
    assert.deepEqual(tree(await getBlocks(USER_A, imported.body.id)), [node("paragraph", {}, plainText(HTML_TEXT))]);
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
    assert.deepEqual(tree(await getBlocks(USER_A, imported.body.id)), [
      node("paragraph", {}, [
        text("看"),
        { type: "link", href: "http://example.com/ok", content: [text("站")] },
        text("点我"),
      ]),
    ]);
  });

  test("超过 100 万字节返回 400，页数不变", async () => {
    const before = (await listPages(USER_A)).length;
    const denied = await importMarkdown(USER_A, "a".repeat(1_000_001), null, "md-huge");
    assertError(denied, 400, "VALIDATION_ERROR", "Import is too large");
    assert.equal((await listPages(USER_A)).length, before);
  });

  test("超过 500 块返回 400，页数不变", async () => {
    const lines = ["# 太多", ""];
    for (let index = 0; index < 501; index += 1) {
      lines.push("段", "");
    }
    const before = (await listPages(USER_A)).length;
    const denied = await importMarkdown(USER_A, lines.join("\n"), null, "md-many");
    assertError(denied, 400, "VALIDATION_ERROR", "Too many blocks");
    assert.equal((await listPages(USER_A)).length, before);
  });

  test("别人的页 GET 是 404，别人的 parentId 导入是 404，对方页数不变", async () => {
    const secret = "乙的机密标题不该出现";
    const theirs = await createPage(USER_B, { title: secret });
    const theirCount = (await listPages(USER_B)).length;
    const ourCount = (await listPages(USER_A)).length;
    const read = await exportMarkdown(USER_A, theirs.id);
    assertError(read, 404, "NOT_FOUND", "Not found");
    assert.equal(read.text.includes(secret), false);
    const placed = await importMarkdown(USER_A, "# 不该挂上\n\n正文\n", theirs.id, "md-foreign-parent");
    assertError(placed, 404, "NOT_FOUND", "Not found");
    assert.equal(placed.text.includes(secret), false);
    assert.equal((await listPages(USER_A)).length, ourCount);
    assert.equal((await listPages(USER_B)).length, theirCount);
  });

  test("ready 文件恢复同一 fileId，已删文件变成带名称的段落", async () => {
    const page = await createPage(USER_A, { title: "文件页" });
    const fileId = (await uploadFile(USER_A, { name: "图.png", contentType: "image/png", bytes: PNG })).id;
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
    assert.deepEqual(tree(await getBlocks(USER_A, restored.body.id)), [
      node("imageBlock", { fileId, name: "图.png", contentType: "image/png" }, null),
    ]);
    const removed = await send(USER_A, `/api/files/${fileId}`, { method: "DELETE" });
    assert.equal(removed.status, 409, removed.text);
    sql(`DELETE FROM files WHERE id = '${fileId}'`);
    const fallen = await importMarkdown(USER_A, exported.text, null, "md-file-gone");
    assert.equal(fallen.status, 201, fallen.text);
    assert.deepEqual(tree(await getBlocks(USER_A, fallen.body.id)), [node("paragraph", {}, plainText("图.png"))]);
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
    const theirCount = (await listPages(USER_B)).length;
    const exported = await exportMarkdown(USER_A, page.id);
    assert.equal(exported.status, 200, exported.text);
    assert.equal(exported.text.includes(`[page](page:${own.id})`), true);
    assert.equal(exported.text.includes(`page:${foreign.id}`), true);
    const imported = await importMarkdown(USER_A, exported.text, null, null);
    assert.equal(imported.status, 201, imported.text);
    assert.deepEqual(tree(await getBlocks(USER_A, imported.body.id)), [
      node("paragraph", {}, [
        { type: "pageMention", props: { pageId: own.id } },
        text(" "),
        text(`[page](page:${foreign.id})`),
      ]),
    ]);
    assert.equal((await listPages(USER_B)).length, theirCount);
  });

  test("50 个短段落的导入和 GET 都在 2 秒内，正文含最后一段的句子", async () => {
    const page = await createPage(USER_A, { title: "五十段" });
    const upserts = [];
    for (let index = 0; index < 50; index += 1) {
      const sentence = index === 49 ? "第五十段结束句" : `段${index}`;
      upserts.push(block({ id: `md50-${index}`, sortKey: sortKey(index), content: plainText(sentence) }));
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
    const blocks = await getBlocks(USER_A, imported.body.id);
    assert.equal(blocks.length, 50);
    assert.equal(JSON.stringify(blocks).includes("第五十段结束句"), true);
  });
});
