import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { assertError, openApi } from "../helpers/api-suite.mjs";
import { USER_A, USER_B } from "../helpers/records.mjs";

const { worker, send, sql } = await openApi();
const MARKER = "alpha-marker-9f3c";

/** 错误响应里没有写入过的文字。 */
function assertSafeError(result, status, code) {
  assertError(result, status, code);
  assert.equal(result.text.includes(MARKER), false);
}

describe("worker http", { concurrency: false }, () => {
  test("迁移建出业务表", () => {
    const names = new Set(sql("SELECT name FROM sqlite_master WHERE type = 'table'").map((row) => row.name));
    for (const name of [
      "users",
      "user_modules",
      "module_records",
      "files",
      "dashboard_layout",
      "pages",
      "blocks",
      "databases",
      "database_views",
    ]) {
      assert.equal(names.has(name), true, name);
    }
  });

  test("A 开启样例并写入后，B 的模块仍未开启且记录页没有 A 的文字", async () => {
    const enabled = await send(USER_A, "/api/modules/sample.ping/enable", { method: "POST" });
    assert.equal(enabled.status, 200);
    assert.equal(enabled.body.status, "enabled");

    const written = await send(USER_A, "/api/modules/sample.ping/records/note-1", {
      method: "PUT",
      body: JSON.stringify({ text: MARKER }),
    });
    assert.equal(written.status, 200);
    assert.equal(written.body.body.text, MARKER);

    const modules = await send(USER_B, "/api/modules");
    assert.equal(modules.status, 200);
    const sample = modules.body.modules.find((item) => item.id === "sample.ping");
    assert.equal(sample.title, "样例");
    assert.equal(sample.status, "absent");
    assert.equal(modules.text.includes(MARKER), false);

    const records = await send(USER_B, "/api/modules/sample.ping/records");
    assert.equal(records.status, 200);
    assert.deepEqual(records.body, { records: [], nextCursor: null });
    assert.equal(records.text.includes(MARKER), false);

    const denied = await send(USER_B, "/api/modules/sample.ping/records/note-1", {
      method: "PUT",
      body: JSON.stringify({ text: MARKER }),
    });
    assertSafeError(denied, 403, "MODULE_DISABLED");
  });

  test("B 的 GET /api/me 只有 B 的身份", async () => {
    const me = await send(USER_B, "/api/me");
    assert.equal(me.status, 200);
    assert.deepEqual(me.body, { id: USER_B });
    assert.equal(me.text.includes(USER_A), false);
    assert.equal(me.text.includes("usr_default"), false);
    assert.equal(me.text.includes(MARKER), false);
  });

  test("测试头不能指定 A 和 B 以外的用户", async () => {
    const me = await send("usr_other", "/api/me");
    assert.deepEqual(me.body, { id: "usr_default" });
    const records = await send("usr_other", "/api/modules/sample.ping/records");
    assert.equal(records.text.includes(MARKER), false);
    assert.deepEqual(records.body.records, []);
  });

  test("开关状态在新的请求里仍保持", async () => {
    await worker.resume();
    const modules = await send(USER_A, "/api/modules");
    const sample = modules.body.modules.find((item) => item.id === "sample.ping");
    assert.equal(sample.status, "enabled");
    const record = await send(USER_A, "/api/modules/sample.ping/records/note-1");
    assert.equal(record.body.body.text, MARKER);
  });

  test("关闭后写入返回 403 MODULE_DISABLED，再开启后记录还在", async () => {
    const disabled = await send(USER_A, "/api/modules/sample.ping/disable", { method: "POST" });
    assert.equal(disabled.body.status, "disabled");

    const denied = await send(USER_A, "/api/modules/sample.ping/records/note-1", {
      method: "PUT",
      body: JSON.stringify({ text: "should-not-land" }),
    });
    assertSafeError(denied, 403, "MODULE_DISABLED");

    const enabled = await send(USER_A, "/api/modules/sample.ping/enable", { method: "POST" });
    assert.equal(enabled.body.status, "enabled");
    const record = await send(USER_A, "/api/modules/sample.ping/records/note-1");
    assert.equal(record.status, 200);
    assert.equal(record.body.body.text, MARKER);
    assert.equal(record.text.includes("should-not-land"), false);
  });

  test("记录列表按游标分页并且 pageSize 超过 50 被拒绝", async () => {
    const second = await send(USER_A, "/api/modules/sample.ping/records/note-2", {
      method: "PUT",
      body: JSON.stringify({ text: "second-row" }),
    });
    assert.equal(second.status, 200);

    const firstPage = await send(USER_A, "/api/modules/sample.ping/records?pageSize=1");
    assert.equal(firstPage.body.records.length, 1);
    assert.equal(firstPage.body.records[0].id, "note-1");
    assert.equal(typeof firstPage.body.nextCursor, "string");

    const next = await send(
      USER_A,
      `/api/modules/sample.ping/records?pageSize=1&cursor=${encodeURIComponent(firstPage.body.nextCursor)}`,
    );
    assert.equal(next.body.records.length, 1);
    assert.equal(next.body.records[0].id, "note-2");
    assert.equal(next.body.nextCursor, null);

    const tooBig = await send(USER_A, "/api/modules/sample.ping/records?pageSize=51");
    assertSafeError(tooBig, 400, "VALIDATION_ERROR");
  });

  test("关闭后再开，新进程里仍是开启", async () => {
    await worker.resume();
    const modules = await send(USER_A, "/api/modules");
    const sample = modules.body.modules.find((item) => item.id === "sample.ping");
    assert.equal(sample.status, "enabled");
    const other = await send(USER_B, "/api/modules");
    assert.equal(other.body.modules.find((item) => item.id === "sample.ping").status, "absent");
  });

  test("只读列表只返回当前用户的页面、块、数据库和视图", async () => {
    await send(USER_A, "/api/me");
    await send(USER_B, "/api/me");
    sql("INSERT INTO pages (user_id, id, parent_id, position) VALUES ('usr_test_a', 'page-a', NULL, 0)");
    sql("INSERT INTO pages (user_id, id, parent_id, position) VALUES ('usr_test_b', 'page-b', NULL, 0)");
    sql("INSERT INTO blocks (user_id, id, page_id, position, type, content_json) VALUES ('usr_test_a', 'block-a', 'page-a', 0, 'paragraph', '{\"t\":\"only-a\"}')");
    sql("INSERT INTO blocks (user_id, id, page_id, position, type, content_json) VALUES ('usr_test_b', 'block-b', 'page-b', 0, 'paragraph', '{\"t\":\"only-b\"}')");
    sql("INSERT INTO databases (user_id, id) VALUES ('usr_test_a', 'db-a')");
    sql("INSERT INTO database_views (user_id, id, database_id, type, config_json) VALUES ('usr_test_a', 'view-a', 'db-a', 'table', '{\"columns\":[\"a\"]}')");

    const mine = await send(USER_A, "/api/x-workbench-test-workspace");
    assert.equal(mine.status, 200);
    assert.equal(mine.text.includes("page-a"), true);
    assert.equal(mine.text.includes("only-a"), true);
    assert.equal(mine.text.includes("db-a"), true);
    assert.equal(mine.text.includes("view-a"), true);
    assert.equal(mine.text.includes("page-b"), false);
    assert.equal(mine.text.includes("only-b"), false);

    for (const [user, own, other] of [[USER_A, "page-a", "page-b"], [USER_B, "page-b", "page-a"]]) {
      const pages = await send(user, "/api/pages");
      assert.equal(pages.text.includes(own), true);
      assert.equal(pages.text.includes(other), false);
      assertSafeError(await send(user, `/api/pages/${other}/blocks`), 404, "NOT_FOUND");
    }

    const theirs = await send(USER_B, "/api/x-workbench-test-workspace");
    assert.equal(theirs.text.includes("page-b"), true);
    assert.equal(theirs.text.includes("only-b"), true);
    assert.equal(theirs.text.includes("page-a"), false);
    assert.equal(theirs.text.includes("only-a"), false);
    assert.equal(theirs.text.includes("db-a"), false);
    assert.equal(theirs.text.includes("view-a"), false);
  });

  test("未实现的计划路径返回 404", async () => {
    const paths = [
      ["/api/auth/register", "POST"],
      ["/api/auth/login", "POST"],
      ["/api/auth/logout", "POST"],
      ["/api/account/delete", "POST"],
      ["/api/files/file-1", "GET"],
      ["/api/layout", "GET"],
      ["/api/layout", "PUT"],
      ["/api/modules/no.such/enable", "POST"],
    ];
    for (const [pathname, method] of paths) {
      const result = await send(USER_A, pathname, { method });
      assert.equal(result.status, 404, pathname);
      assert.equal(result.body.error.code, "NOT_FOUND");
    }
  });

  test("模块关闭时非法正文的写入也返回 403 MODULE_DISABLED", async () => {
    const disabled = await send(USER_A, "/api/modules/sample.ping/disable", { method: "POST" });
    assert.equal(disabled.body.status, "disabled");
    const denied = await send(USER_A, "/api/modules/sample.ping/records/note-1", {
      method: "PUT",
      body: "{",
    });
    assertSafeError(denied, 403, "MODULE_DISABLED");
    const enabled = await send(USER_A, "/api/modules/sample.ping/enable", { method: "POST" });
    assert.equal(enabled.body.status, "enabled");
    const record = await send(USER_A, "/api/modules/sample.ping/records/note-1");
    assert.equal(record.body.body.text, MARKER);
    assert.equal(record.text.includes("should-not-land"), false);
  });

  test("重点色保存后换进程仍在，且另一个用户看不到", async () => {
    const before = await send(USER_A, "/api/preferences");
    assert.equal(before.status, 200);
    assert.deepEqual(before.body, { accent: null });

    const saved = await send(USER_A, "/api/preferences", {
      method: "PUT",
      body: JSON.stringify({ accent: "#1d4e89" }),
    });
    assert.equal(saved.status, 200);
    assert.deepEqual(saved.body, { accent: "#1d4e89" });

    await worker.resume();
    const again = await send(USER_A, "/api/preferences");
    assert.deepEqual(again.body, { accent: "#1d4e89" });

    const other = await send(USER_B, "/api/preferences");
    assert.equal(other.status, 200);
    assert.deepEqual(other.body, { accent: null });
    assert.equal(other.text.includes("#1d4e89"), false);

    const repeat = await send(USER_A, "/api/preferences", {
      method: "PUT",
      body: JSON.stringify({ accent: "#1d4e89" }),
    });
    assert.deepEqual(repeat.body, { accent: "#1d4e89" });
  });

  test("非法重点色被拒绝且原值不变", async () => {
    const kept = await send(USER_A, "/api/preferences", {
      method: "PUT",
      body: JSON.stringify({ accent: "#1d4e89" }),
    });
    assert.deepEqual(kept.body, { accent: "#1d4e89" });

    const payloads = ["#fff", "#1D4E89", "1d4e89", "#1d4e89ff", "red", "", " #1d4e89", null, 0];
    for (const accent of payloads) {
      const result = await send(USER_A, "/api/preferences", {
        method: "PUT",
        body: JSON.stringify({ accent }),
      });
      assertSafeError(result, 400, "VALIDATION_ERROR");
    }
    const missing = await send(USER_A, "/api/preferences", {
      method: "PUT",
      body: JSON.stringify({}),
    });
    assertSafeError(missing, 400, "VALIDATION_ERROR");
    const broken = await send(USER_A, "/api/preferences", {
      method: "PUT",
      body: "{",
    });
    assertSafeError(broken, 400, "VALIDATION_ERROR");
    const still = await send(USER_A, "/api/preferences");
    assert.deepEqual(still.body, { accent: "#1d4e89" });
    const other = await send(USER_B, "/api/preferences");
    assert.deepEqual(other.body, { accent: null });
  });

  test("清空重点色后重启仍是默认，另一个用户的颜色还在", async () => {
    const saved = await send(USER_A, "/api/preferences", {
      method: "PUT",
      body: JSON.stringify({ accent: "#1d4e89" }),
    });
    assert.deepEqual(saved.body, { accent: "#1d4e89" });
    const otherSaved = await send(USER_B, "/api/preferences", {
      method: "PUT",
      body: JSON.stringify({ accent: "#b42318" }),
    });
    assert.deepEqual(otherSaved.body, { accent: "#b42318" });

    const cleared = await send(USER_A, "/api/preferences", { method: "DELETE" });
    assert.equal(cleared.status, 200);
    assert.deepEqual(cleared.body, { accent: null });

    await worker.resume();
    const again = await send(USER_A, "/api/preferences");
    assert.deepEqual(again.body, { accent: null });
    const still = await send(USER_B, "/api/preferences");
    assert.deepEqual(still.body, { accent: "#b42318" });

    const twice = await send(USER_A, "/api/preferences", { method: "DELETE" });
    assert.deepEqual(twice.body, { accent: null });
  });

  test("Worker 同源返回网页并且页面脚本含应用名", async () => {
    const page = await send(null, "/");
    assert.equal(page.status, 200);
    assert.match(page.text, /<div id="root"><\/div>/);
    const src = page.text.match(/src="([^"]+\.js)"/);
    assert.ok(src);
    const asset = await send(null, src[1]);
    assert.equal(asset.status, 200);
    assert.equal(asset.text.includes("学习工作台"), true);
  });
});
