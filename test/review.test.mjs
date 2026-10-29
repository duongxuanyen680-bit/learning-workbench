import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath } from "node:url";
import { unstable_dev } from "wrangler";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const workerDir = path.join(root, "worker");
const wranglerBin = path.join(root, "node_modules", ".bin", "wrangler");
const USER_A = "usr_test_a";
const HEADER = "x-workbench-test-user";
const CLOCK = "x-workbench-test-now";
const OFFSET = 8 * 60 * 60 * 1000;
const wranglerEnv = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };
const FIELDS = ["kind", "intervalDays", "dueOn", "status", "source", "subjectId"];
const DEFAULT_LADDER = [1, 2, 4, 7, 15, 30];
const LABELS = {
  forgot: "想不起来",
  confused: "记混了",
  incomplete: "记不全",
  other: "其他",
  unfilled: "未填",
};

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
  assert.equal(parsed.error.message, message);
  assert.deepEqual(Object.keys(parsed.error).sort(), ["code", "message"]);
  assert.equal(Object.hasOwn(parsed, "stack"), false);
}

function atTaipei(year, month, day, hour, minute, second = 0) {
  return Date.UTC(year, month - 1, day, hour, minute, second) - OFFSET;
}

function stamp(ms) {
  return { [CLOCK]: String(ms) };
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
  return { status: response.status, text: await response.text() };
}

async function reset(user) {
  const result = await send(user, "/api/x-workbench-test-review-reset", { method: "POST" });
  assert.equal(result.status, 200, result.text);
}

async function applyLibrary(user, ms) {
  const result = await send(user, "/api/review/library", { method: "POST", headers: stamp(ms) });
  assert.ok(result.status === 200 || result.status === 201, result.text);
  return { status: result.status, library: body(result) };
}

async function patchLibrary(user, ms, patch) {
  const result = await send(user, "/api/review/library", {
    method: "PATCH",
    headers: stamp(ms),
    body: JSON.stringify(patch),
  });
  assert.equal(result.status, 200, result.text);
  return body(result);
}

function plantSeedSubjects(user) {
  execFileSync(
    wranglerBin,
    [
      "d1",
      "execute",
      "workbench",
      "--local",
      "--persist-to",
      persistDir,
      "-c",
      "wrangler.jsonc",
      "--command",
      `INSERT OR IGNORE INTO review_subjects (user_id, id, name, name_key, color_seq, color, created_at) VALUES
        ('${user}', 'subj_seed_1', '种子一', '种子一', 0, NULL, 1),
        ('${user}', 'subj_seed_2', '种子二', '种子二', 1, NULL, 2),
        ('${user}', 'subj_seed_3', '种子三', '种子三', 2, NULL, 3)`,
    ],
    { cwd: workerDir, env: wranglerEnv, stdio: "pipe" },
  );
}

async function createItem(user, ms, fields = {}) {
  if (typeof fields.subjectId === "string") {
    plantSeedSubjects(user);
  }
  const result = await send(user, "/api/review/items", {
    method: "POST",
    headers: stamp(ms),
    body: JSON.stringify({ kind: "mistake", source: null, subjectId: null, ...fields }),
  });
  assert.equal(result.status, 201, result.text);
  return body(result);
}

async function openSession(user, ms) {
  const result = await send(user, "/api/review/session", { method: "POST", headers: stamp(ms) });
  assert.equal(result.status, 201, result.text);
  return body(result).sessionId;
}

async function answer(user, id, sessionId, resultName, ms, extra) {
  const payload = { sessionId, result: resultName };
  if (extra) {
    Object.assign(payload, extra);
  }
  return send(user, `/api/review/items/${id}/answer`, {
    method: "POST",
    headers: stamp(ms),
    body: JSON.stringify(payload),
  });
}

async function answerOk(user, id, sessionId, resultName, ms, extra) {
  const result = await answer(user, id, sessionId, resultName, ms, extra);
  assert.equal(result.status, 200, result.text);
  return body(result);
}

async function undo(user, sessionId, logId, ms, extra) {
  return send(user, "/api/review/undo", {
    method: "POST",
    headers: stamp(ms),
    body: JSON.stringify({ sessionId, logId, ...extra }),
  });
}

async function logsOf(user) {
  const result = await send(user, "/api/review/logs");
  assert.equal(result.status, 200, result.text);
  return body(result).logs;
}

async function summaryOf(user, ms) {
  const result = await send(user, "/api/review/summary", { headers: stamp(ms) });
  assert.equal(result.status, 200, result.text);
  return body(result);
}

async function dueOf(user, ms) {
  const result = await send(user, "/api/review/due", { headers: stamp(ms) });
  assert.equal(result.status, 200, result.text);
  return body(result).items;
}

async function queueOf(user, ms) {
  const result = await send(user, "/api/review/queue", { headers: stamp(ms) });
  assert.equal(result.status, 200, result.text);
  return body(result);
}

describe("review", { concurrency: false }, () => {
  before(async () => {
    previousDir = process.cwd();
    process.chdir(workerDir);
    persistDir = await mkdtemp(path.join(tmpdir(), "workbench-review-"));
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

  test("UTC 15:59:59 仍是台北当天，16:00:00 变成次日", async () => {
    await reset(USER_A);
    const before = Date.parse("2026-10-27T15:59:59.000Z");
    const after = Date.parse("2026-10-27T16:00:00.000Z");
    const left = await applyLibrary(USER_A, before);
    assert.equal(left.library.today, "2026-10-27");
    const right = await applyLibrary(USER_A, after);
    assert.equal(right.library.today, "2026-10-28");
  });

  test("台北 23:59 与 00:01 跨日", async () => {
    await reset(USER_A);
    const night = await applyLibrary(USER_A, atTaipei(2026, 10, 27, 23, 59, 0));
    assert.equal(night.library.today, "2026-10-27");
    const morning = await applyLibrary(USER_A, atTaipei(2026, 10, 28, 0, 1, 0));
    assert.equal(morning.library.today, "2026-10-28");
  });

  test("新库的阶梯是 1、2、4、7、15、30，每日上限是 30", async () => {
    await reset(USER_A);
    const created = await applyLibrary(USER_A, atTaipei(2026, 10, 27, 12, 0, 0));
    assert.equal(created.status, 201);
    assert.equal(created.library.created, true);
    assert.deepEqual(created.library.ladder, DEFAULT_LADDER);
    assert.equal(created.library.dailyCap, 30);
    assert.deepEqual(created.library.fields, FIELDS);
  });

  test("改阶梯后新行用新的第一档，旧行的到期日不动", async () => {
    await reset(USER_A);
    const noon = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, noon);
    const older = await createItem(USER_A, noon);
    assert.equal(older.intervalDays, 1);
    assert.equal(older.dueOn, "2026-10-28");
    const library = await patchLibrary(USER_A, noon, { ladder: [3, 9, 20] });
    assert.deepEqual(library.ladder, [3, 9, 20]);
    const reread = await send(USER_A, `/api/review/items/${older.id}`, { headers: stamp(noon) });
    assert.equal(reread.status, 200, reread.text);
    assert.equal(body(reread).intervalDays, 1);
    assert.equal(body(reread).dueOn, "2026-10-28");
    const newer = await createItem(USER_A, noon);
    assert.equal(newer.intervalDays, 3);
    assert.equal(newer.dueOn, "2026-10-28");
    assert.equal(newer.status, "learning");
  });

  test("新复习行是学习中、第一档、明天到期", async () => {
    await reset(USER_A);
    const noon = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, noon);
    const created = await createItem(USER_A, noon, { kind: "card" });
    assert.equal(created.kind, "card");
    assert.equal(created.status, "learning");
    assert.equal(created.intervalDays, 1);
    assert.equal(created.dueOn, "2026-10-28");
    assert.equal(created.createdOn, "2026-10-27");
    assert.equal(created.source, null);
    assert.equal(created.subjectId, null);
    assert.equal(created.trashed, false);
  });

  test("记得升到下一档，到期日是作答当天加新档天数", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 31, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    const answered = await answerOk(USER_A, created.id, sessionId, "remember", day);
    assert.equal(answered.item.status, "learning");
    assert.equal(answered.item.intervalDays, 2);
    assert.equal(answered.item.dueOn, "2026-11-02");
    assert.equal(answered.log.result, "remember");
    assert.equal(answered.log.causeKey, null);
    assert.equal(answered.log.intervalBefore, 1);
    assert.equal(answered.log.intervalAfter, 2);
    assert.equal(answered.log.statusBefore, "learning");
    assert.equal(answered.log.dueBefore, "2026-11-01");
    assert.equal(answered.log.dueAfter, "2026-11-02");
    assert.equal(answered.log.taipeiOn, "2026-10-31");
    assert.equal(answered.log.createdAt, day);
    assert.equal(answered.log.subjectId, null);
    assert.equal(answered.log.itemId, created.id);
    assert.equal(answered.log.sessionId, sessionId);
  });

  test("忘了回到第一档且明天到期，今天的队列不再包含它", async () => {
    await reset(USER_A);
    const createdAt = atTaipei(2026, 10, 26, 12, 0, 0);
    const today = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, createdAt);
    const created = await createItem(USER_A, createdAt);
    const due = await dueOf(USER_A, today);
    assert.equal(due.some((item) => item.id === created.id), true);
    const sessionId = await openSession(USER_A, today);
    const answered = await answerOk(USER_A, created.id, sessionId, "forgot", today);
    assert.equal(answered.item.intervalDays, 1);
    assert.equal(answered.item.dueOn, "2026-10-28");
    assert.equal(answered.item.status, "learning");
    const queue = await queueOf(USER_A, today);
    assert.equal(queue.items.some((item) => item.id === created.id), false);
  });

  test("读取队列和读取单行都不改到期日", async () => {
    await reset(USER_A);
    const createdAt = atTaipei(2026, 10, 26, 12, 0, 0);
    const today = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, createdAt);
    const created = await createItem(USER_A, createdAt);
    await queueOf(USER_A, today);
    await dueOf(USER_A, today);
    const reread = await send(USER_A, `/api/review/items/${created.id}`, { headers: stamp(today) });
    assert.equal(reread.status, 200, reread.text);
    assert.equal(body(reread).dueOn, created.dueOn);
    assert.equal(body(reread).intervalDays, created.intervalDays);
    assert.equal(body(reread).status, "learning");
  });

  test("默认阶梯走到 30 天再记得就变成已掌握且不再到期", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    const steps = [2, 4, 7, 15, 30];
    let current = created.id;
    for (const step of steps) {
      const answered = await answerOk(USER_A, current, sessionId, "remember", day);
      assert.equal(answered.item.intervalDays, step);
      assert.equal(answered.item.status, "learning");
      assert.equal(typeof answered.item.dueOn, "string");
    }
    const graduated = await answerOk(USER_A, current, sessionId, "remember", day);
    assert.equal(graduated.item.status, "mastered");
    assert.equal(graduated.item.dueOn, null);
    assert.equal(graduated.item.intervalDays, 30);
    assert.equal(graduated.log.dueAfter, null);
    assert.equal(graduated.log.intervalBefore, 30);
    assert.equal(graduated.log.intervalAfter, 30);
    const due = await dueOf(USER_A, day);
    assert.equal(due.some((item) => item.id === current), false);
    const queue = await queueOf(USER_A, day);
    assert.equal(queue.items.some((item) => item.id === current), false);
  });

  test("自定义阶梯的最后一档再记得也毕业", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    await patchLibrary(USER_A, day, { ladder: [2, 5] });
    const created = await createItem(USER_A, day);
    assert.equal(created.intervalDays, 2);
    const sessionId = await openSession(USER_A, day);
    const advanced = await answerOk(USER_A, created.id, sessionId, "remember", day);
    assert.equal(advanced.item.intervalDays, 5);
    assert.equal(advanced.item.status, "learning");
    const graduated = await answerOk(USER_A, created.id, sessionId, "remember", day);
    assert.equal(graduated.item.status, "mastered");
    assert.equal(graduated.item.dueOn, null);
    assert.equal(graduated.item.intervalDays, 5);
  });

  test("已掌握的行重新加入后回到第一档、学习中、明天到期", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    const next = atTaipei(2026, 11, 2, 12, 0, 0);
    await applyLibrary(USER_A, day);
    await patchLibrary(USER_A, day, { ladder: [2, 5] });
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    await answerOk(USER_A, created.id, sessionId, "remember", day);
    await answerOk(USER_A, created.id, sessionId, "remember", day);
    const rejoined = await send(USER_A, `/api/review/items/${created.id}/rejoin`, {
      method: "POST",
      headers: stamp(next),
    });
    assert.equal(rejoined.status, 200, rejoined.text);
    const item = body(rejoined);
    assert.equal(item.status, "learning");
    assert.equal(item.intervalDays, 2);
    assert.equal(item.dueOn, "2026-11-03");
    const due = await dueOf(USER_A, next);
    assert.equal(due.some((row) => row.id === created.id), false);
  });

  test("阶梯改完，已排好的到期日和档位保持不变，下一次记得才用新阶梯", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    const advanced = await answerOk(USER_A, created.id, sessionId, "remember", day);
    assert.equal(advanced.item.intervalDays, 2);
    assert.equal(advanced.item.dueOn, "2026-10-29");
    await patchLibrary(USER_A, day, { ladder: [3, 9, 20] });
    const reread = await send(USER_A, `/api/review/items/${created.id}`);
    assert.equal(body(reread).intervalDays, 2);
    assert.equal(body(reread).dueOn, "2026-10-29");
    const again = await answerOk(USER_A, created.id, sessionId, "remember", day);
    assert.equal(again.item.intervalDays, 3);
    assert.equal(again.item.dueOn, "2026-10-30");
    assert.equal(again.log.intervalBefore, 2);
  });

  test("到期含逾期，学习中且到期日不晚于今天，逾期天数多的在前", async () => {
    await reset(USER_A);
    const today = atTaipei(2026, 10, 10, 12, 0, 0);
    await applyLibrary(USER_A, today);
    const older = await createItem(USER_A, atTaipei(2026, 10, 1, 12, 0, 0));
    const newer = await createItem(USER_A, atTaipei(2026, 10, 5, 12, 0, 0));
    const future = await createItem(USER_A, today);
    const due = await dueOf(USER_A, today);
    const ids = due.map((item) => item.id);
    assert.deepEqual(ids, [older.id, newer.id]);
    assert.equal(ids.includes(future.id), false);
    const sameDayA = await createItem(USER_A, atTaipei(2026, 10, 8, 8, 0, 0));
    const sameDayB = await createItem(USER_A, atTaipei(2026, 10, 8, 9, 0, 0));
    const tied = (await dueOf(USER_A, today)).map((item) => item.id);
    const pair = [sameDayA.id, sameDayB.id].sort();
    assert.deepEqual(
      tied.filter((id) => pair.includes(id)),
      pair,
    );
  });

  test("已掌握、垃圾箱、未到期都不进到期列表", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    const yesterday = atTaipei(2026, 10, 26, 12, 0, 0);
    await applyLibrary(USER_A, yesterday);
    await patchLibrary(USER_A, yesterday, { ladder: [1, 2] });
    const pending = await createItem(USER_A, yesterday);
    const later = await createItem(USER_A, day);
    const graduated = await createItem(USER_A, yesterday);
    const sessionId = await openSession(USER_A, day);
    await answerOk(USER_A, graduated.id, sessionId, "remember", day);
    const mastered = await answerOk(USER_A, graduated.id, sessionId, "remember", day);
    assert.equal(mastered.item.status, "mastered");
    const trashed = await createItem(USER_A, yesterday);
    const trash = await send(USER_A, `/api/review/items/${trashed.id}/trash`, { method: "POST" });
    assert.equal(trash.status, 200, trash.text);
    assert.equal(body(trash).trashed, true);
    const due = await dueOf(USER_A, day);
    const ids = due.map((item) => item.id);
    assert.deepEqual(ids, [pending.id]);
    assert.equal(ids.includes(later.id), false);
    assert.equal(ids.includes(graduated.id), false);
    assert.equal(ids.includes(trashed.id), false);
  });

  test("每日上限截断队列，被截下的行第二天仍在，并和新到期的行一起排序", async () => {
    await reset(USER_A);
    const first = atTaipei(2026, 10, 2, 12, 0, 0);
    const second = atTaipei(2026, 10, 3, 12, 0, 0);
    await applyLibrary(USER_A, atTaipei(2026, 10, 1, 12, 0, 0));
    await patchLibrary(USER_A, first, { dailyCap: 2 });
    const made = [];
    for (let index = 0; index < 3; index += 1) {
      made.push(await createItem(USER_A, atTaipei(2026, 10, 1, 12, index, 0)));
    }
    const born = await createItem(USER_A, first);
    const firstQueue = await queueOf(USER_A, first);
    const ordered = [...made].sort((left, right) => (left.id < right.id ? -1 : 1));
    assert.deepEqual(
      firstQueue.items.map((item) => item.id),
      ordered.slice(0, 2).map((item) => item.id),
    );
    assert.equal(firstQueue.deferredCount, 1);
    const held = ordered[2];
    const firstDue = await dueOf(USER_A, first);
    assert.deepEqual(
      firstDue.map((item) => item.id),
      ordered.map((item) => item.id),
    );
    const secondDue = await dueOf(USER_A, second);
    const secondIds = secondDue.map((item) => item.id);
    assert.deepEqual(secondIds, [...ordered.map((item) => item.id), born.id]);
    assert.ok(secondIds.indexOf(held.id) < secondIds.indexOf(born.id));
    const secondQueue = await queueOf(USER_A, second);
    assert.equal(secondQueue.deferredCount, 2);
    assert.equal(secondQueue.items.some((item) => item.id === held.id) || secondIds.includes(held.id), true);
    assert.equal(secondIds.includes(held.id), true);
    assert.equal(secondIds.includes(born.id), true);
  });

  test("复习库套用两次还是同一份设置和同一组字段", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    const first = await applyLibrary(USER_A, day);
    assert.equal(first.status, 201);
    await patchLibrary(USER_A, day, { ladder: [4, 11], dailyCap: 4 });
    const second = await applyLibrary(USER_A, day);
    assert.equal(second.status, 200);
    assert.equal(second.library.created, false);
    assert.deepEqual(second.library.ladder, [4, 11]);
    assert.equal(second.library.dailyCap, 4);
    assert.deepEqual(second.library.fields, FIELDS);
    const listed = await send(USER_A, "/api/review/library", { headers: stamp(day) });
    assert.equal(listed.status, 200, listed.text);
    assert.equal(body(listed).dailyCap, 4);
  });

  test("复习行带类型、档位、到期日、状态、可空来源、可空科目", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const filled = await createItem(USER_A, day, { kind: "mistake", source: "页-1", subjectId: "subj_seed_1" });
    assert.equal(filled.kind, "mistake");
    assert.equal(filled.source, "页-1");
    assert.equal(filled.subjectId, "subj_seed_1");
    assert.equal(filled.status, "learning");
    assert.equal(typeof filled.intervalDays, "number");
    assert.equal(typeof filled.dueOn, "string");
    const empty = await createItem(USER_A, day, { kind: "card", source: null, subjectId: null });
    assert.equal(empty.source, null);
    assert.equal(empty.subjectId, null);
    const moved = await send(USER_A, `/api/review/items/${filled.id}`, {
      method: "PATCH",
      headers: stamp(day),
      body: JSON.stringify({ subjectId: "subj_seed_2" }),
    });
    assert.equal(moved.status, 200, moved.text);
    assert.equal(body(moved).subjectId, "subj_seed_2");
    assert.equal(body(moved).dueOn, filled.dueOn);
    assert.equal(body(moved).intervalDays, filled.intervalDays);
    const listed = await send(USER_A, "/api/review/items");
    assert.equal(listed.status, 200, listed.text);
    assert.equal(body(listed).items.length, 2);
  });

  test("复习记录含第 12 条的全部字段", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day, { subjectId: "subj_seed_1" });
    const sessionId = await openSession(USER_A, day);
    await answerOk(USER_A, created.id, sessionId, "forgot", day, { causeKey: "confused" });
    const logs = await logsOf(USER_A);
    assert.equal(logs.length, 1);
    const log = logs[0];
    assert.deepEqual(Object.keys(log).sort(), [
      "causeKey",
      "createdAt",
      "dueAfter",
      "dueBefore",
      "id",
      "intervalAfter",
      "intervalBefore",
      "itemId",
      "result",
      "sessionId",
      "statusBefore",
      "subjectId",
      "taipeiOn",
    ]);
    assert.equal(log.itemId, created.id);
    assert.equal(log.subjectId, "subj_seed_1");
    assert.equal(log.createdAt, day);
    assert.equal(log.taipeiOn, "2026-10-27");
    assert.equal(log.result, "forgot");
    assert.equal(log.intervalBefore, 1);
    assert.equal(log.intervalAfter, 1);
    assert.equal(log.statusBefore, "learning");
    assert.equal(log.dueBefore, "2026-10-28");
    assert.equal(log.dueAfter, "2026-10-28");
    assert.equal(log.causeKey, "confused");
    assert.equal(log.sessionId, sessionId);
  });

  test("改复习记录被拒绝", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    const answered = await answerOk(USER_A, created.id, sessionId, "remember", day);
    const patched = await send(USER_A, `/api/review/logs/${answered.log.id}`, {
      method: "PATCH",
      body: JSON.stringify({ result: "forgot" }),
    });
    assertError(patched, 405, "APPEND_ONLY", "Review log is append-only");
    const replaced = await send(USER_A, `/api/review/logs/${answered.log.id}`, {
      method: "PUT",
      body: JSON.stringify({ result: "forgot" }),
    });
    assertError(replaced, 405, "APPEND_ONLY", "Review log is append-only");
    const logs = await logsOf(USER_A);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].result, "remember");
  });

  test("删复习记录被拒绝", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    const answered = await answerOk(USER_A, created.id, sessionId, "remember", day);
    const removed = await send(USER_A, `/api/review/logs/${answered.log.id}`, { method: "DELETE" });
    assertError(removed, 405, "APPEND_ONLY", "Review log is append-only");
    const collection = await send(USER_A, "/api/review/logs", { method: "DELETE" });
    assertError(collection, 405, "APPEND_ONLY", "Review log is append-only");
    const logs = await logsOf(USER_A);
    assert.equal(logs.length, 1);
  });

  test("错因只接受四个键或空", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    for (const causeKey of ["forgot", "confused", "incomplete", "other"]) {
      const created = await createItem(USER_A, day);
      const answered = await answerOk(USER_A, created.id, sessionId, "forgot", day, { causeKey });
      assert.equal(answered.log.causeKey, causeKey);
    }
    const blank = await createItem(USER_A, day);
    const empty = await answerOk(USER_A, blank.id, sessionId, "forgot", day, { causeKey: null });
    assert.equal(empty.log.causeKey, null);
    const bad = await createItem(USER_A, day);
    assertError(
      await answer(USER_A, bad.id, sessionId, "forgot", day, { causeKey: "sleepy" }),
      400,
      "VALIDATION_ERROR",
      "Invalid cause",
    );
  });

  test("记得带错因被拒绝", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    assertError(
      await answer(USER_A, created.id, sessionId, "remember", day, { causeKey: "other" }),
      400,
      "VALIDATION_ERROR",
      "Cause requires forgot",
    );
    assert.equal((await logsOf(USER_A)).length, 0);
    const kept = await send(USER_A, `/api/review/items/${created.id}`);
    assert.equal(body(kept).intervalDays, 1);
  });

  test("忘了带自由文本被拒绝", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    assertError(
      await answer(USER_A, created.id, sessionId, "forgot", day, { causeKey: "other", note: "自己写的" }),
      400,
      "VALIDATION_ERROR",
      "Invalid review answer",
    );
    assert.equal((await logsOf(USER_A)).length, 0);
  });

  test("对照表是想不起来、记混了、记不全、其他，空值分组是未填", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const library = body(await send(USER_A, "/api/review/library", { headers: stamp(day) }));
    assert.deepEqual(library.causeLabels, LABELS);
    const sessionId = await openSession(USER_A, day);
    const forgot = await createItem(USER_A, day);
    await answerOk(USER_A, forgot.id, sessionId, "forgot", day, { causeKey: "forgot" });
    const again = await createItem(USER_A, day);
    await answerOk(USER_A, again.id, sessionId, "forgot", day, { causeKey: "forgot" });
    const blank = await createItem(USER_A, day);
    await answerOk(USER_A, blank.id, sessionId, "forgot", day, { causeKey: null });
    const summary = await summaryOf(USER_A, day);
    assert.deepEqual(summary.causeGroups, [
      { key: "forgot", label: "想不起来", count: 2 },
      { key: "unfilled", label: "未填", count: 1 },
    ]);
  });

  test("REVIEW.md 写有四条定义", async () => {
    const text = await readFile(path.join(root, "REVIEW.md"), "utf8");
    assert.equal(text.includes("想不起来 = 完全没印象"), true);
    assert.equal(text.includes("记混了 = 和另一个知识点弄混"), true);
    assert.equal(text.includes("记不全 = 记得一部分但缺关键点"), true);
    assert.equal(text.includes("其他 = 以上都不是"), true);
  });

  test("换掉对照表措辞后，旧记录仍按键分组", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    const created = await createItem(USER_A, day);
    await answerOk(USER_A, created.id, sessionId, "forgot", day, { causeKey: "confused" });
    const summary = await summaryOf(USER_A, day);
    const group = summary.causeGroups.find((entry) => entry.count === 1);
    assert.ok(group);
    assert.equal(group.key, "confused");
    assert.equal(group.key === group.label, false);
    assert.equal((await logsOf(USER_A))[0].causeKey, group.key);
  });

  test("每次进队列都发新会话，旧会话不能作答也不能撤销", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const first = await openSession(USER_A, day);
    const second = await openSession(USER_A, day);
    assert.notEqual(first, second);
    assertError(
      await answer(USER_A, created.id, first, "remember", day),
      409,
      "CONFLICT",
      "Review session is stale",
    );
    const answered = await answerOk(USER_A, created.id, second, "remember", day);
    assertError(
      await undo(USER_A, first, answered.log.id, day),
      409,
      "CONFLICT",
      "Review session is stale",
    );
    const logs = await logsOf(USER_A);
    assert.equal(logs.length, 1);
  });

  test("用旧会话 id 撤销被拒绝", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const first = await openSession(USER_A, day);
    const answered = await answerOk(USER_A, created.id, first, "remember", day);
    const second = await openSession(USER_A, day);
    assert.notEqual(second, first);
    assertError(
      await undo(USER_A, first, answered.log.id, day),
      409,
      "CONFLICT",
      "Review session is stale",
    );
    assert.equal((await logsOf(USER_A)).length, 1);
    const item = body(await send(USER_A, `/api/review/items/${created.id}`));
    assert.equal(item.intervalDays, 2);
  });

  test("新作答之后再用上一条记录 id 撤销被拒绝", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    const first = await answerOk(USER_A, created.id, sessionId, "remember", day);
    const second = await answerOk(USER_A, created.id, sessionId, "remember", day);
    assertError(
      await undo(USER_A, sessionId, first.log.id, day),
      409,
      "CONFLICT",
      "Review undo is not the last answer",
    );
    const undone = await undo(USER_A, sessionId, second.log.id, day);
    assert.equal(undone.status, 200, undone.text);
    assert.equal(body(undone).item.intervalDays, first.item.intervalDays);
    assert.equal((await logsOf(USER_A)).some((log) => log.id === second.log.id), false);
    assert.equal((await logsOf(USER_A)).some((log) => log.id === first.log.id), true);
  });

  test("连撤第二次被拒绝", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    const answered = await answerOk(USER_A, created.id, sessionId, "remember", day);
    const undone = await undo(USER_A, sessionId, answered.log.id, day);
    assert.equal(undone.status, 200, undone.text);
    assertError(
      await undo(USER_A, sessionId, answered.log.id, day),
      409,
      "CONFLICT",
      "Review undo is not the last answer",
    );
    assert.equal((await logsOf(USER_A)).length, 0);
    assert.equal(body(await send(USER_A, `/api/review/items/${created.id}`)).intervalDays, 1);
  });

  test("复习行进垃圾箱后撤销被拒绝", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    const answered = await answerOk(USER_A, created.id, sessionId, "remember", day);
    const trash = await send(USER_A, `/api/review/items/${created.id}/trash`, { method: "POST" });
    assert.equal(trash.status, 200, trash.text);
    assertError(
      await undo(USER_A, sessionId, answered.log.id, day),
      409,
      "CONFLICT",
      "Review item is not active",
    );
    assert.equal((await logsOf(USER_A)).length, 1);
    const restored = await send(USER_A, `/api/review/items/${created.id}/restore`, { method: "POST" });
    assert.equal(restored.status, 200, restored.text);
    assert.equal(body(restored).trashed, false);
    assert.equal(body(restored).intervalDays, 2);
  });

  test("复习行永久删除后撤销被拒绝", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    const answered = await answerOk(USER_A, created.id, sessionId, "forgot", day);
    const removed = await send(USER_A, `/api/review/items/${created.id}`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
    assertError(
      await undo(USER_A, sessionId, answered.log.id, day),
      409,
      "CONFLICT",
      "Review item is not active",
    );
    assert.equal((await logsOf(USER_A)).length, 1);
    const missing = await send(USER_A, `/api/review/items/${created.id}`);
    assert.equal(missing.status, 404, missing.text);
  });

  test("撤销按记录里的作答前档位、应复习日期、作答前状态回滚，请求体里的状态被忽略", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    const answered = await answerOk(USER_A, created.id, sessionId, "remember", day);
    const undone = await undo(USER_A, sessionId, answered.log.id, day, {
      status: "mastered",
      intervalDays: 30,
      dueOn: "1999-01-01",
      statusBefore: "mastered",
    });
    assert.equal(undone.status, 200, undone.text);
    const item = body(undone).item;
    assert.equal(item.intervalDays, answered.log.intervalBefore);
    assert.equal(item.dueOn, answered.log.dueBefore);
    assert.equal(item.status, answered.log.statusBefore);
    assert.equal(item.intervalDays, 1);
    assert.equal(item.dueOn, "2026-10-28");
    assert.equal(item.status, "learning");
  });

  test("撤销只删那一行记录，不新增记录", async () => {
    await reset(USER_A);
    const day = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day);
    const created = await createItem(USER_A, day);
    const sessionId = await openSession(USER_A, day);
    const first = await answerOk(USER_A, created.id, sessionId, "remember", day);
    const second = await answerOk(USER_A, created.id, sessionId, "forgot", day);
    const before = await logsOf(USER_A);
    assert.equal(before.length, 2);
    const undone = await undo(USER_A, sessionId, second.log.id, day);
    assert.equal(undone.status, 200, undone.text);
    const after = await logsOf(USER_A);
    assert.equal(after.length, 1);
    assert.equal(after[0].id, first.log.id);
    assert.equal(after.some((log) => log.id !== first.log.id && log.id !== second.log.id), false);
  });

  test("activity 按台北日汇总，streaks 在今天还没记录时不断，dueBySubject 不受每日上限影响", async () => {
    await reset(USER_A);
    const day25 = atTaipei(2026, 10, 25, 12, 0, 0);
    const day26 = atTaipei(2026, 10, 26, 12, 0, 0);
    const day27 = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, day25);
    await patchLibrary(USER_A, day25, { dailyCap: 1 });
    const sessionId = await openSession(USER_A, day25);
    const one = await createItem(USER_A, atTaipei(2026, 10, 24, 12, 0, 0), { subjectId: "subj_seed_1" });
    const two = await createItem(USER_A, atTaipei(2026, 10, 24, 13, 0, 0), { subjectId: "subj_seed_1" });
    const bare = await createItem(USER_A, atTaipei(2026, 10, 24, 14, 0, 0), { subjectId: null });
    const ahead = await createItem(USER_A, day27, { subjectId: "subj_seed_1" });
    await answerOk(USER_A, one.id, sessionId, "remember", day25);
    await answerOk(USER_A, two.id, sessionId, "forgot", day26);
    const summary = await summaryOf(USER_A, day27);
    assert.deepEqual(summary.activity, [
      { date: "2026-10-25", remember: 1, forgot: 0 },
      { date: "2026-10-26", remember: 0, forgot: 1 },
    ]);
    assert.deepEqual(summary.streaks, { current: 2, longest: 2 });
    assert.deepEqual(summary.dueBySubject, [
      { subjectId: "subj_seed_1", due: 2 },
      { subjectId: null, due: 1 },
    ]);
    const queue = await queueOf(USER_A, day27);
    assert.equal(queue.items.length, 1);
    assert.equal(queue.deferredCount, 2);
    assert.equal(ahead.dueOn > "2026-10-27", true);
    const gapped = await summaryOf(USER_A, atTaipei(2026, 10, 28, 12, 0, 0));
    assert.deepEqual(gapped.streaks, { current: 0, longest: 2 });
  });

  test("撤销后 activity、streaks、dueBySubject 回到作答前", async () => {
    await reset(USER_A);
    const yesterday = atTaipei(2026, 10, 26, 12, 0, 0);
    const today = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, yesterday);
    const created = await createItem(USER_A, yesterday, { subjectId: "subj_seed_2" });
    const sessionId = await openSession(USER_A, today);
    const before = await summaryOf(USER_A, today);
    const answered = await answerOk(USER_A, created.id, sessionId, "remember", today);
    const during = await summaryOf(USER_A, today);
    assert.equal(during.activity.some((row) => row.date === "2026-10-27" && row.remember === 1), true);
    assert.equal(during.dueBySubject.some((row) => row.subjectId === "subj_seed_2"), false);
    const undone = await undo(USER_A, sessionId, answered.log.id, today);
    assert.equal(undone.status, 200, undone.text);
    const after = await summaryOf(USER_A, today);
    assert.deepEqual(after.activity, before.activity);
    assert.deepEqual(after.streaks, before.streaks);
    assert.deepEqual(after.dueBySubject, before.dueBySubject);
  });

  test("种子覆盖 60 个台北日和 3 个科目，并包含计划里的九种情况", async () => {
    const result = await send(USER_A, "/api/x-workbench-test-review-seed");
    assert.equal(result.status, 200, result.text);
    const seed = body(result);
    assert.equal(seed.today, "2026-10-27");
    assert.equal(seed.firstDay, "2026-08-29");
    assert.equal(seed.dayCount, 60);
    assert.deepEqual(seed.subjects, ["subj_seed_1", "subj_seed_2", "subj_seed_3"]);
    assert.equal(seed.boundaries.utc155959.at, Date.parse("2026-10-27T15:59:59.000Z"));
    assert.equal(seed.boundaries.utc155959.taipei, "2026-10-27");
    assert.equal(seed.boundaries.utc160000.at, Date.parse("2026-10-27T16:00:00.000Z"));
    assert.equal(seed.boundaries.utc160000.taipei, "2026-10-28");

    const same = seed.logs.filter((log) => log.itemId === "item_same_day");
    assert.equal(same.length >= 2, true);
    assert.equal(new Set(same.map((log) => log.taipeiOn)).size, 1);

    const blank = seed.logs.find((log) => log.itemId === "item_blank_cause");
    assert.ok(blank);
    assert.equal(blank.result, "forgot");
    assert.equal(blank.causeKey, null);

    const moved = seed.items.find((item) => item.id === "item_moved_subject");
    assert.ok(moved);
    assert.equal(moved.subjectId, "subj_seed_2");
    const oldLog = seed.logs.find((log) => log.itemId === "item_moved_subject" && log.result === "forgot");
    assert.ok(oldLog);
    assert.equal(oldLog.subjectId, "subj_seed_1");

    const trashed = seed.items.find((item) => item.id === "item_trashed");
    assert.ok(trashed);
    assert.equal(trashed.trashed, false);
    assert.equal(seed.events.some((event) => event.type === "trash" && event.itemId === "item_trashed"), true);
    assert.equal(seed.events.some((event) => event.type === "restore" && event.itemId === "item_trashed"), true);
    assert.equal(seed.logs.some((log) => log.itemId === "item_trashed"), true);

    assert.equal(seed.items.some((item) => item.id === "item_purged"), false);
    const purgedLog = seed.logs.find((log) => log.itemId === "item_purged");
    assert.ok(purgedLog);
    assert.equal(typeof purgedLog.subjectId, "string");
    assert.equal(seed.events.filter((event) => event.type === "purge").length, 1);

    const undone = seed.items.find((item) => item.id === "item_undone");
    assert.ok(undone);
    assert.equal(undone.status, "learning");
    assert.equal(undone.intervalDays, 1);
    assert.equal(seed.logs.some((log) => log.itemId === "item_undone"), false);
    assert.equal(seed.events.filter((event) => event.type === "undo").length, 1);

    const bare = seed.items.find((item) => item.id === "item_uncategorized");
    assert.ok(bare);
    assert.equal(bare.subjectId, null);

    const third = seed.items.filter((item) => item.subjectId === "subj_seed_3");
    assert.equal(third.length > 0, true);
    assert.equal(third.every((item) => item.status === "mastered"), true);

    const overdue = seed.items.find((item) => item.id === "item_overdue");
    assert.ok(overdue);
    assert.equal(overdue.status, "learning");
    assert.equal(overdue.dueOn < "2026-10-27", true);

    assert.equal(seed.logs.some((log) => log.taipeiOn === "2026-08-29"), true);
    assert.equal(seed.logs.some((log) => log.taipeiOn === "2026-10-27"), true);
  });

  test("做满每日上限后再取队列不再补入", async () => {
    await reset(USER_A);
    const today = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, today);
    await patchLibrary(USER_A, today, { dailyCap: 2 });
    const made = [];
    for (let index = 0; index < 4; index += 1) {
      made.push(await createItem(USER_A, atTaipei(2026, 10, 26, 12, index, 0)));
    }
    const sessionId = await openSession(USER_A, today);
    await answerOk(USER_A, made[0].id, sessionId, "forgot", today);
    await answerOk(USER_A, made[1].id, sessionId, "forgot", today);
    const queue = await queueOf(USER_A, today);
    assert.equal(queue.items.length, 0);
    assert.equal(queue.deferredCount, 2);
    const dueIds = (await dueOf(USER_A, today)).map((item) => item.id).sort();
    assert.deepEqual(dueIds, [made[2].id, made[3].id].sort());
  });

  test("已做 k 条后只再排入上限减 k", async () => {
    await reset(USER_A);
    const today = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, today);
    await patchLibrary(USER_A, today, { dailyCap: 4 });
    const made = [];
    for (let index = 0; index < 6; index += 1) {
      made.push(await createItem(USER_A, atTaipei(2026, 10, 26, 8, index, 0)));
    }
    const sessionId = await openSession(USER_A, today);
    await answerOk(USER_A, made[5].id, sessionId, "forgot", today);
    const queue = await queueOf(USER_A, today);
    assert.equal(queue.items.length, 3);
    assert.equal(queue.deferredCount, 2);
  });

  test("撤销一条后额度加一，条目回到创建时间的位置", async () => {
    await reset(USER_A);
    const today = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, today);
    await patchLibrary(USER_A, today, { dailyCap: 2 });
    const early = await createItem(USER_A, atTaipei(2026, 10, 26, 8, 0, 0));
    const mid = await createItem(USER_A, atTaipei(2026, 10, 26, 11, 0, 0));
    const late = await createItem(USER_A, atTaipei(2026, 10, 26, 15, 0, 0));
    const sessionId = await openSession(USER_A, today);
    const answered = await answerOk(USER_A, early.id, sessionId, "forgot", today);
    const held = await queueOf(USER_A, today);
    assert.equal(held.items.length, 1);
    assert.deepEqual(
      held.items.map((item) => item.id),
      [mid.id],
    );
    assert.equal(held.deferredCount, 1);
    assert.equal((await logsOf(USER_A)).length, 1);
    const undone = await undo(USER_A, sessionId, answered.log.id, today);
    assert.equal(undone.status, 200, undone.text);
    assert.equal((await logsOf(USER_A)).length, 0);
    const queue = await queueOf(USER_A, today);
    assert.deepEqual(
      queue.items.map((item) => item.id),
      [early.id, mid.id],
    );
    assert.equal(queue.deferredCount, 1);
    assert.equal(
      queue.items.some((item) => item.id === late.id),
      false,
    );
  });

  test("改小上限到已做条数以下则排入 0，改大后接着排", async () => {
    await reset(USER_A);
    const today = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, today);
    await patchLibrary(USER_A, today, { dailyCap: 2 });
    const made = [];
    for (let index = 0; index < 5; index += 1) {
      made.push(await createItem(USER_A, atTaipei(2026, 10, 26, 9, index, 0)));
    }
    const sessionId = await openSession(USER_A, today);
    await answerOk(USER_A, made[0].id, sessionId, "forgot", today);
    await answerOk(USER_A, made[1].id, sessionId, "forgot", today);
    const full = await queueOf(USER_A, today);
    assert.equal(full.items.length, 0);
    assert.equal(full.deferredCount, 3);
    const shrunk = await patchLibrary(USER_A, today, { dailyCap: 1 });
    assert.equal(shrunk.dailyCap, 1);
    const afterShrink = await queueOf(USER_A, today);
    assert.equal(afterShrink.items.length, 0);
    assert.equal(afterShrink.deferredCount, 3);
    const grown = await patchLibrary(USER_A, today, { dailyCap: 4 });
    assert.equal(grown.dailyCap, 4);
    const afterGrow = await queueOf(USER_A, today);
    assert.equal(afterGrow.items.length, 2);
    assert.equal(afterGrow.deferredCount, 1);
    assert.deepEqual(
      afterGrow.items.map((item) => item.id),
      [made[2].id, made[3].id],
    );
  });

  test("台北 23:59 的作答算当天，00:01 起不再占下一天的额度", async () => {
    await reset(USER_A);
    const todayLate = atTaipei(2026, 10, 27, 23, 59, 0);
    const nextEarly = atTaipei(2026, 10, 28, 0, 1, 0);
    await applyLibrary(USER_A, atTaipei(2026, 10, 26, 8, 0, 0));
    await patchLibrary(USER_A, todayLate, { dailyCap: 1 });
    const first = await createItem(USER_A, atTaipei(2026, 10, 26, 8, 0, 0));
    const second = await createItem(USER_A, atTaipei(2026, 10, 26, 9, 0, 0));
    const sessionId = await openSession(USER_A, todayLate);
    const answered = await answerOk(USER_A, second.id, sessionId, "forgot", todayLate);
    assert.equal(answered.log.taipeiOn, "2026-10-27");
    assert.equal(answered.item.dueOn, "2026-10-28");
    const tonight = await queueOf(USER_A, todayLate);
    assert.equal(tonight.items.length, 0);
    assert.equal(tonight.deferredCount, 1);
    const morning = await queueOf(USER_A, nextEarly);
    assert.equal(morning.items.length, 1);
    assert.equal(morning.deferredCount, 1);
    assert.equal(morning.items[0].id, first.id);
  });

  test("昨天的作答记录不占今天的额度", async () => {
    await reset(USER_A);
    const yesterday = atTaipei(2026, 10, 26, 12, 0, 0);
    const today = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, atTaipei(2026, 10, 25, 12, 0, 0));
    await patchLibrary(USER_A, yesterday, { dailyCap: 1 });
    const older = await createItem(USER_A, atTaipei(2026, 10, 25, 8, 0, 0));
    const newer = await createItem(USER_A, atTaipei(2026, 10, 25, 9, 0, 0));
    const sessionId = await openSession(USER_A, yesterday);
    const answered = await answerOk(USER_A, older.id, sessionId, "remember", yesterday);
    assert.equal(answered.log.taipeiOn, "2026-10-26");
    assert.equal(answered.item.dueOn, "2026-10-28");
    const also = await createItem(USER_A, atTaipei(2026, 10, 26, 10, 0, 0));
    const queue = await queueOf(USER_A, today);
    assert.equal(queue.items.length, 1);
    assert.equal(queue.deferredCount, 1);
    assert.equal(queue.items[0].id, newer.id);
    assert.equal(
      queue.items.some((item) => item.id === also.id),
      false,
    );
  });

  test("今天的额度按全部作答记录计，不分会话", async () => {
    await reset(USER_A);
    const today = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, today);
    await patchLibrary(USER_A, today, { dailyCap: 3 });
    const made = [];
    for (let index = 0; index < 4; index += 1) {
      made.push(await createItem(USER_A, atTaipei(2026, 10, 26, 8, index, 0)));
    }
    const first = await openSession(USER_A, today);
    await answerOk(USER_A, made[0].id, first, "forgot", today);
    const second = await openSession(USER_A, today);
    await answerOk(USER_A, made[1].id, second, "forgot", today);
    const queue = await queueOf(USER_A, today);
    assert.equal((await logsOf(USER_A)).length, 2);
    assert.equal(queue.items.length, 1);
    assert.equal(queue.deferredCount, 1);
  });

  test("同到期日按创建时间排，连取两次顺序相同", async () => {
    await reset(USER_A);
    const today = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, today);
    const early = await createItem(USER_A, atTaipei(2026, 10, 26, 8, 0, 0));
    const late = await createItem(USER_A, atTaipei(2026, 10, 26, 9, 0, 0));
    const first = (await dueOf(USER_A, today)).map((item) => item.id);
    const second = (await dueOf(USER_A, today)).map((item) => item.id);
    assert.deepEqual(first, [early.id, late.id]);
    assert.deepEqual(second, first);
    const queue = await queueOf(USER_A, today);
    assert.deepEqual(
      queue.items.map((item) => item.id),
      [early.id, late.id],
    );
  });

  test("同到期日同创建毫秒按 id 稳定", async () => {
    await reset(USER_A);
    const stampMs = atTaipei(2026, 10, 26, 8, 0, 0);
    const today = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, today);
    const left = await createItem(USER_A, stampMs);
    const right = await createItem(USER_A, stampMs);
    const expected = [left.id, right.id].sort();
    const first = (await dueOf(USER_A, today)).map((item) => item.id);
    const second = (await dueOf(USER_A, today)).map((item) => item.id);
    assert.deepEqual(first, expected);
    assert.deepEqual(second, first);
    const queue = await queueOf(USER_A, today);
    assert.deepEqual(
      queue.items.map((item) => item.id),
      expected,
    );
  });

  test("忘了的下次到期是明天", async () => {
    await reset(USER_A);
    const createdAt = atTaipei(2026, 10, 26, 12, 0, 0);
    const today = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, createdAt);
    const created = await createItem(USER_A, createdAt);
    const sessionId = await openSession(USER_A, today);
    const answered = await answerOk(USER_A, created.id, sessionId, "forgot", today);
    assert.equal(answered.item.dueOn, "2026-10-28");
    assert.equal(answered.item.intervalDays, 1);
    const due = await dueOf(USER_A, today);
    assert.equal(
      due.some((item) => item.id === created.id),
      false,
    );
  });

  test("旧会话作答或撤销被拒时记录数和到期集合不变", async () => {
    await reset(USER_A);
    const today = atTaipei(2026, 10, 27, 12, 0, 0);
    await applyLibrary(USER_A, atTaipei(2026, 10, 26, 12, 0, 0));
    const first = await createItem(USER_A, atTaipei(2026, 10, 26, 8, 0, 0));
    const second = await createItem(USER_A, atTaipei(2026, 10, 26, 9, 0, 0));
    const dueBefore = (await dueOf(USER_A, today)).map((item) => item.id);
    const stale = await openSession(USER_A, today);
    const current = await openSession(USER_A, today);
    assertError(await answer(USER_A, first.id, stale, "forgot", today), 409, "CONFLICT", "Review session is stale");
    assert.equal((await logsOf(USER_A)).length, 0);
    assert.deepEqual(
      (await dueOf(USER_A, today)).map((item) => item.id),
      dueBefore,
    );
    const answered = await answerOk(USER_A, first.id, current, "forgot", today);
    const dueAfter = (await dueOf(USER_A, today)).map((item) => item.id);
    assert.deepEqual(dueAfter, [second.id]);
    assert.equal((await logsOf(USER_A)).length, 1);
    const newer = await openSession(USER_A, today);
    assert.notEqual(newer, current);
    assertError(await undo(USER_A, current, answered.log.id, today), 409, "CONFLICT", "Review session is stale");
    assert.equal((await logsOf(USER_A)).length, 1);
    assert.equal((await logsOf(USER_A))[0].id, answered.log.id);
    assert.deepEqual(
      (await dueOf(USER_A, today)).map((item) => item.id),
      dueAfter,
    );
  });
});
