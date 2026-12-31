import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSource } from "../../scripts/repo.mjs";

const { latestWriter } = await loadSource("apps/web/src/api/latest-write.ts");
const { createOnce, createProblem } = await loadSource("apps/web/src/api/intents.ts");
const { ApiError } = await loadSource("apps/web/src/api/http.ts");
const { fileContentExists } = await loadSource("apps/web/src/api/files.ts");

/** 记下每次保存，由测试决定何时成功或失败。 */
function heldSaves() {
  const saves = [];
  const save = (value) => new Promise((resolve, reject) => saves.push({ value, resolve, reject }));
  return { saves, save };
}

const settled = () => new Promise((resolve) => setImmediate(resolve));

test("连续改动时马上显示，请求只发第一次和最后一次", async () => {
  const { saves, save } = heldSaves();
  const shown = [];
  const write = latestWriter("a", save, (value) => shown.push(value));
  const writes = [write("b")];
  await settled();
  writes.push(write("c"), write("d"));
  assert.deepEqual(shown, ["b", "c", "d"]);
  saves[0].resolve("b");
  await settled();
  assert.equal(shown.at(-1), "d", "前一次写成不能盖掉还没发出的新值");
  saves[1].resolve("d");
  await Promise.all(writes);
  assert.deepEqual(saves.map((item) => item.value), ["b", "d"]);
  assert.equal(shown.at(-1), "d");
});

test("写入失败时退回服务器最后认可的值，之后仍能再改", async () => {
  const { saves, save } = heldSaves();
  let shown = "a";
  const write = latestWriter("a", save, (value) => { shown = value; });
  const first = write("b");
  await settled();
  saves[0].resolve("b");
  await first;
  const second = write("c");
  await settled();
  saves[1].reject(new Error("offline"));
  await assert.rejects(second, /offline/);
  assert.equal(shown, "b");
  const third = write("c");
  await settled();
  saves[2].resolve("c");
  await third;
  assert.equal(shown, "c");
});

test("失败时已有更新的改动在等，不报错也不退回", async () => {
  const { saves, save } = heldSaves();
  let shown = "a";
  const write = latestWriter("a", save, (value) => { shown = value; });
  const first = write("b");
  await settled();
  const second = write("c");
  saves[0].reject(new Error("offline"));
  await first;
  await settled();
  assert.equal(shown, "c");
  saves[1].resolve("c");
  await second;
  assert.equal(shown, "c");
});

test("改回原值时不发请求；服务器改写了值就显示改写后的", async () => {
  const { saves, save } = heldSaves();
  let shown = "a";
  const write = latestWriter("a", save, (value) => { shown = value; });
  await write("a");
  assert.equal(saves.length, 0);
  const next = write("B");
  await settled();
  saves[0].resolve("b");
  await next;
  assert.equal(shown, "b");
});

test("新建还没结束时不再执行，并说明在处理", async () => {
  let finish;
  const running = createOnce("busy", () => new Promise((resolve) => { finish = resolve; }));
  let error;
  await assert.rejects(createOnce("busy", () => assert.fail("不该执行")), (reason) => { error = reason; return true; });
  assert.equal(createProblem(error, "没能新建"), "上一次还在处理，稍后再试");
  assert.equal(createProblem(new Error("offline"), "没能新建"), "没能新建");
  finish("page");
  assert.equal(await running, "page");
});

test("结果不明的失败沿用原键，明确拒绝和成功之后换新键", async () => {
  const keys = [];
  const attempt = (outcome) =>
    createOnce("keys", async (key) => {
      keys.push(key);
      if (outcome) throw outcome;
    }).catch(() => undefined);
  await attempt(new TypeError("Failed to fetch"));
  await attempt(new ApiError(500, null));
  await attempt(new ApiError(400, null));
  await attempt(null);
  await attempt(null);
  assert.equal(keys[1], keys[0]);
  assert.equal(keys[2], keys[0]);
  assert.notEqual(keys[3], keys[0]);
  assert.notEqual(keys[4], keys[3]);
});

test("只问附件在不在时立即断开，不把整个文件传完", async (t) => {
  let cancelled = 0;
  let status = 200;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({ cancel() { cancelled += 1; } }), { status }));
  assert.equal(await fileContentExists("f1"), true);
  await settled();
  assert.equal(cancelled, 1);
  t.mock.restoreAll();
  status = 404;
  t.mock.method(globalThis, "fetch", async () => new Response("", { status }));
  assert.equal(await fileContentExists("f1"), false);
});
