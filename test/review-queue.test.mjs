import assert from "node:assert/strict";
import { register } from "node:module";
import path from "node:path";
import { describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
await register(pathToFileURL(path.join(root, "scripts/load-ts.mjs")).href, import.meta.url);

const { dueItems, takeQueue } = await import("@workbench/domain");

function learning(id, dueOn, createdAt) {
  return {
    id,
    kind: "card",
    source: null,
    subjectId: null,
    createdOn: "2026-10-26",
    createdAt,
    trashed: false,
    status: "learning",
    intervalDays: 1,
    dueOn,
  };
}

function ids(items) {
  return items.map((item) => item.id);
}

describe("review queue order and cap", () => {
  test("同到期日按创建毫秒，早的在前", () => {
    const items = [learning("m-late-id", "2026-10-27", 1000), learning("a-early-id", "2026-10-27", 2000)];
    assert.deepEqual(ids(dueItems(items, "2026-10-27")), ["m-late-id", "a-early-id"]);
  });

  test("同到期日同创建毫秒按 id，两次调用顺序相同", () => {
    const items = [learning("b", "2026-10-27", 1000), learning("a", "2026-10-27", 1000)];
    const first = ids(dueItems(items, "2026-10-27"));
    const second = ids(dueItems(items, "2026-10-27"));
    assert.deepEqual(first, ["a", "b"]);
    assert.deepEqual(second, first);
  });

  test("到期日更早的排在创建更早但到期更晚的前面", () => {
    const items = [learning("a", "2026-10-27", 1), learning("z", "2026-10-26", 9999)];
    assert.deepEqual(ids(dueItems(items, "2026-10-27")), ["z", "a"]);
  });

  test("takeQueue 按创建毫秒截断", () => {
    const items = [learning("m-late-id", "2026-10-27", 1000), learning("a-early-id", "2026-10-27", 2000)];
    const queue = takeQueue(items, "2026-10-27", 1, []);
    assert.deepEqual(ids(queue.items), ["m-late-id"]);
    assert.equal(queue.deferredCount, 1);
  });

  test("做满后排入 0，deferredCount 等于仍到期数", () => {
    const items = [
      learning("a", "2026-10-27", 1),
      learning("b", "2026-10-27", 2),
      learning("c", "2026-10-26", 3),
    ];
    const logs = [{ taipeiOn: "2026-10-27" }, { taipeiOn: "2026-10-27" }];
    const queue = takeQueue(items, "2026-10-27", 2, logs);
    assert.deepEqual(ids(queue.items), []);
    assert.equal(queue.deferredCount, 3);
  });

  test("已做 k 条后排入数等于上限减 k", () => {
    const items = [1, 2, 3, 4, 5].map((n) => learning(`id-${n}`, "2026-10-27", n));
    const logs = [{ taipeiOn: "2026-10-27" }];
    const queue = takeQueue(items, "2026-10-27", 4, logs);
    assert.equal(queue.items.length, 3);
    assert.equal(queue.deferredCount, 2);
    assert.deepEqual(ids(queue.items), ["id-1", "id-2", "id-3"]);
  });

  test("昨天的记录不占今天的额度", () => {
    const items = [learning("a", "2026-10-27", 1), learning("b", "2026-10-27", 2)];
    const logs = [{ taipeiOn: "2026-10-26" }, { taipeiOn: "2026-10-26" }];
    const queue = takeQueue(items, "2026-10-27", 1, logs);
    assert.deepEqual(ids(queue.items), ["a"]);
    assert.equal(queue.deferredCount, 1);
  });
});
