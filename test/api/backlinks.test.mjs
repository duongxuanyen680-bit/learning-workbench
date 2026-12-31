import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertError, openApi } from "../helpers/api-suite.mjs";
import { block, nextId, USER_A, USER_B } from "../helpers/records.mjs";

const { send, createPage, putBlocks } = await openApi();

function mention(pageId) {
  return [{ type: "pageMention", props: { pageId } }];
}

async function backlinks(user, pageId) {
  const result = await send(user, `/api/pages/${pageId}/backlinks`);
  assert.equal(result.status, 200, result.text);
  const parsed = result.body;
  assert.equal(Array.isArray(parsed.backlinks), true);
  assert.equal("nextCursor" in parsed, true);
  return parsed.backlinks;
}

describe("backlinks", { concurrency: false }, () => {
  test("提及写入后出现，删掉后为空，同一页只出现一次，自己提到自己不出现", async () => {
    const source = await createPage(USER_A, { title: "来源甲" });
    const target = await createPage(USER_A, { title: "目标乙" });
    const self = await putBlocks(USER_A, target.id, [block({ id: nextId("self-"), content: mention(target.id) })]);
    assert.equal(self.length, 1);
    assert.deepEqual(await backlinks(USER_A, target.id), []);

    const firstId = nextId("mention-");
    const secondId = nextId("mention-");
    const once = await putBlocks(USER_A, source.id, [block({ id: firstId, sortKey: "a0", content: mention(target.id) })]);
    assert.deepEqual(await backlinks(USER_A, target.id), [{ pageId: source.id, title: "来源甲", snippet: "" }]);

    await putBlocks(USER_A, source.id, [block({ id: secondId, sortKey: "a1", content: mention(target.id) })]);
    assert.deepEqual(await backlinks(USER_A, target.id), [{ pageId: source.id, title: "来源甲", snippet: "" }]);

    const first = once.find((item) => item.id === firstId);
    await putBlocks(
      USER_A,
      source.id,
      [],
      [
        { id: firstId, baseVersion: first.version },
        { id: secondId, baseVersion: 1 },
      ],
    );
    assert.deepEqual(await backlinks(USER_A, target.id), []);
  });

  test("表格里的提及也出现在反向链接", async () => {
    const source = await createPage(USER_A, { title: "表格来源" });
    const target = await createPage(USER_A, { title: "表格目标" });
    await putBlocks(USER_A, source.id, [
      block({
        id: nextId("table-"),
        type: "table",
        content: { rows: [[{ type: "pageMention", props: { pageId: target.id } }]] },
      }),
    ]);
    assert.deepEqual(await backlinks(USER_A, target.id), [{ pageId: source.id, title: "表格来源", snippet: "" }]);
  });

  test("来源页进垃圾箱后消失，恢复后标题回来，彻底删除后仍是 200", async () => {
    const source = await createPage(USER_A, { title: "会进垃圾箱的甲" });
    const target = await createPage(USER_A, { title: "看着链接的乙" });
    await putBlocks(USER_A, source.id, [block({ id: nextId("trash-page-"), content: mention(target.id) })]);
    assert.deepEqual(await backlinks(USER_A, target.id), [{ pageId: source.id, title: "会进垃圾箱的甲", snippet: "" }]);

    const trashed = await send(USER_A, `/api/pages/${source.id}`, { method: "DELETE" });
    assert.equal(trashed.status, 200, trashed.text);
    assert.deepEqual(await backlinks(USER_A, target.id), []);

    const restored = await send(USER_A, `/api/trash/${source.id}/restore`, { method: "POST" });
    assert.equal(restored.status, 200, restored.text);
    assert.deepEqual(await backlinks(USER_A, target.id), [{ pageId: source.id, title: "会进垃圾箱的甲", snippet: "" }]);

    const again = await send(USER_A, `/api/pages/${source.id}`, { method: "DELETE" });
    assert.equal(again.status, 200, again.text);
    const purged = await send(USER_A, `/api/trash/${source.id}`, { method: "DELETE" });
    assert.equal(purged.status, 200, purged.text);
    const left = await send(USER_A, `/api/pages/${target.id}/backlinks`);
    assert.equal(left.status, 200, left.text);
    assert.deepEqual(left.body.backlinks, []);
    assert.equal(left.text.includes("会进垃圾箱的甲"), false);
  });

  test("来源块进垃圾箱后消失，恢复后回来", async () => {
    const source = await createPage(USER_A, { title: "块来源甲" });
    const target = await createPage(USER_A, { title: "块目标乙" });
    const blockId = nextId("trash-block-");
    const written = await putBlocks(USER_A, source.id, [block({ id: blockId, content: mention(target.id) })]);
    assert.deepEqual(await backlinks(USER_A, target.id), [{ pageId: source.id, title: "块来源甲", snippet: "" }]);

    await putBlocks(USER_A, source.id, [], [{ id: blockId, baseVersion: written[0].version }]);
    assert.deepEqual(await backlinks(USER_A, target.id), []);

    const restored = await send(USER_A, `/api/trash/blocks/${blockId}/restore`, { method: "POST" });
    assert.equal(restored.status, 200, restored.text);
    assert.deepEqual(await backlinks(USER_A, target.id), [{ pageId: source.id, title: "块来源甲", snippet: "" }]);
  });

  test("别人读取反向链接是 404，正文没有标题", async () => {
    const source = await createPage(USER_A, { title: "甲的来源标题" });
    const target = await createPage(USER_A, { title: "甲的目标标题" });
    await putBlocks(USER_A, source.id, [block({ id: nextId("private-"), content: mention(target.id) })]);
    const hidden = await send(USER_B, `/api/pages/${target.id}/backlinks`);
    assertError(hidden, 404, "NOT_FOUND");
    assert.equal(hidden.text.includes("甲的来源标题"), false);
    assert.equal(hidden.text.includes("甲的目标标题"), false);
    assert.deepEqual(await backlinks(USER_A, target.id), [{ pageId: source.id, title: "甲的来源标题", snippet: "" }]);
  });

  test("关联列里的页不会变成反向链接", async () => {
    const hostA = await createPage(USER_A, { title: "关联库甲" });
    const hostB = await createPage(USER_A, { title: "关联库乙" });
    const { body: left } = await send(USER_A, "/api/databases", {
      method: "POST",
      body: JSON.stringify({ pageId: hostA.id, placement: "page" }),
    });
    const { body: right } = await send(USER_A, "/api/databases", {
      method: "POST",
      body: JSON.stringify({ pageId: hostB.id, placement: "page" }),
    });
    const { body: link } = await send(USER_A, `/api/databases/${left.id}/properties`, {
      method: "POST",
      body: JSON.stringify({ name: "对方", type: "relation", relation: { targetDatabaseId: right.id, twoWay: false } }),
    });
    const { body: target } = await send(USER_A, `/api/databases/${right.id}/rows`, {
      method: "POST",
      body: JSON.stringify({ title: "关联目标页" }),
    });
    const { body: source } = await send(USER_A, `/api/databases/${left.id}/rows`, {
      method: "POST",
      body: JSON.stringify({ title: "关联来源页" }),
    });
    const cell = await send(USER_A, `/api/databases/${left.id}/rows/${source.id}/cells`, {
      method: "PUT",
      body: JSON.stringify({ propertyId: link.id, value: [target.id] }),
    });
    assert.equal(cell.status, 200, cell.text);
    assert.deepEqual(cell.body.cells[link.id], [{ pageId: target.id, title: "关联目标页" }]);

    const listed = await backlinks(USER_A, target.id);
    assert.deepEqual(listed, []);
    const raw = await send(USER_A, `/api/pages/${target.id}/backlinks`);
    assert.equal(raw.text.includes("关联来源页"), false);
  });

  test("反向链接带引用原文，超长加省略号，模板页不出现", async () => {
    const target = await createPage(USER_A, { title: "被引用的页" });
    const source = await createPage(USER_A, { title: "写了引用的页" });
    await putBlocks(USER_A, source.id, [
      block({
        id: nextId("line-"),
        sortKey: "a0",
        content: [
          { type: "text", text: "第一行\n第二行\n第三行隐藏", styles: { bold: true } },
          { type: "pageMention", props: { pageId: target.id } },
        ],
      }),
    ]);
    const lines = await backlinks(USER_A, target.id);
    assert.deepEqual(lines, [{ pageId: source.id, title: "写了引用的页", snippet: "第一行\n第二行" }]);

    const longSource = await createPage(USER_A, { title: "写了长引用的页" });
    await putBlocks(USER_A, longSource.id, [
      block({
        id: nextId("long-"),
        content: [
          { type: "text", text: "可见", styles: { bold: true } },
          { type: "text", text: "字".repeat(160), styles: { italic: true } },
          { type: "pageMention", props: { pageId: target.id } },
        ],
      }),
    ]);
    const clipped = await backlinks(USER_A, target.id);
    const long = clipped.find((item) => item.pageId === longSource.id);
    assert.ok(long);
    assert.equal(long.title, "写了长引用的页");
    assert.equal(long.snippet, `可见${"字".repeat(157)}…`);
    assert.equal(long.snippet.length, 160);
    const raw = await send(USER_A, `/api/pages/${target.id}/backlinks`);
    assert.equal(raw.text.includes("bold"), false);
    assert.equal(raw.text.includes("italic"), false);
    assert.equal(raw.text.includes("第三行隐藏"), false);

    const { body: template } = await send(USER_A, "/api/templates", {
      method: "POST",
      body: JSON.stringify({ kind: "page", title: "隐藏模板标题", databaseId: null }),
    });
    const seeded = await putBlocks(USER_A, template.pageId, [
      block({
        id: nextId("hidden-mention-"),
        content: [
          { type: "text", text: "模板里这句话不该出现" },
          { type: "pageMention", props: { pageId: target.id } },
        ],
      }),
    ]);
    assert.equal(seeded.length, 1);
    const visible = await backlinks(USER_A, target.id);
    assert.equal(visible.some((item) => item.pageId === template.pageId || item.title === "隐藏模板标题"), false);
    const after = await send(USER_A, `/api/pages/${target.id}/backlinks`);
    assert.equal(after.status, 200, after.text);
    assert.equal(after.text.includes("隐藏模板标题"), false);
    assert.equal(after.text.includes("模板里这句话不该出现"), false);
    assert.equal(visible.some((item) => item.pageId === source.id), true);
  });
});
