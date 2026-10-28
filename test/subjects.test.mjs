import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { unstable_dev } from "wrangler";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
await register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")).href, import.meta.url);
const workerDir = path.join(root, "worker");
const wranglerBin = path.join(root, "node_modules", ".bin", "wrangler");
const migrationPath = path.join(workerDir, "migrations", "0016_subjects.sql");
const USER_A = "usr_test_a";
const USER_B = "usr_test_b";
const HEADER = "x-workbench-test-user";
const CLOCK = "x-workbench-test-now";
const wranglerEnv = { ...process.env, CI: "1", WRANGLER_SEND_METRICS: "false" };
const COLOR_KEYS = ["brown", "red", "orange", "yellow", "green", "blue"];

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

async function domain() {
  return import("@workbench/domain");
}

async function expectCode(run, code) {
  const { ValidationError } = await domain();
  await assert.rejects(
    async () => {
      run();
    },
    (error) => {
      assert.ok(error instanceof ValidationError);
      assert.equal(error.code, code);
      return true;
    },
  );
}

function applyMigrations(persistDir) {
  execFileSync(
    wranglerBin,
    ["d1", "migrations", "apply", "workbench", "--local", "--persist-to", persistDir, "-c", "wrangler.jsonc"],
    { cwd: workerDir, env: wranglerEnv, stdio: "pipe" },
  );
}

function sql(persistDir, command) {
  const out = execFileSync(
    wranglerBin,
    ["d1", "execute", "workbench", "--local", "--persist-to", persistDir, "-c", "wrangler.jsonc", "--json", "--command", command],
    { cwd: workerDir, env: wranglerEnv, encoding: "utf8" },
  );
  const parsed = JSON.parse(out);
  const entry = Array.isArray(parsed) ? parsed[0] : parsed;
  return entry.results ?? [];
}

async function sqlFile(persistDir, text) {
  const file = path.join(persistDir, "statement.sql");
  await writeFile(file, text);
  execFileSync(
    wranglerBin,
    ["d1", "execute", "workbench", "--local", "--persist-to", persistDir, "-c", "wrangler.jsonc", "--file", file],
    { cwd: workerDir, env: wranglerEnv, stdio: "pipe" },
  );
}

describe("subject domain", { concurrency: false }, () => {
  test("序号对 6 取余得到棕红橙黄绿蓝，第 7 个等于第 1 个", async () => {
    const { swatchFor } = await domain();
    for (let seq = 0; seq < 7; seq += 1) {
      assert.deepEqual(swatchFor(seq, null), { mode: "auto", swatch: COLOR_KEYS[seq % 6] });
    }
    assert.deepEqual(swatchFor(0, null), swatchFor(6, null));
  });

  test("空颜色用序号色，灰色是灰，未知值和空串是默认", async () => {
    const { swatchFor } = await domain();
    assert.deepEqual(swatchFor(3, null), { mode: "auto", swatch: "yellow" });
    assert.deepEqual(swatchFor(3, "gray"), { mode: "manual", swatch: "gray" });
    assert.deepEqual(swatchFor(3, "blue"), { mode: "manual", swatch: "blue" });
    assert.deepEqual(swatchFor(3, ""), { mode: "default" });
    assert.deepEqual(swatchFor(3, "default"), { mode: "default" });
    assert.deepEqual(swatchFor(3, "purple"), { mode: "default" });
  });

  test("空名称、中间换行、制表符、DEL、C1 被拒绝，首尾换行修剪后通过", async () => {
    const { nameOf } = await domain();
    await expectCode(() => nameOf(""), "name_required");
    await expectCode(() => nameOf("  \n"), "name_required");
    await expectCode(() => nameOf("数\n学"), "name_invalid_chars");
    await expectCode(() => nameOf("数\t学"), "name_invalid_chars");
    await expectCode(() => nameOf("数\u007F学"), "name_invalid_chars");
    await expectCode(() => nameOf("数\u009F学"), "name_invalid_chars");
    const trimmed = nameOf("\n数学\n");
    assert.equal(trimmed.name, "数学");
  });

  test("41 个码点过长，40 个通过，组合表情通过", async () => {
    const { nameOf } = await domain();
    await expectCode(() => nameOf("a".repeat(41)), "name_too_long");
    assert.equal(nameOf("a".repeat(40)).name, "a".repeat(40));
    assert.equal(nameOf("👨‍👩‍👧‍👦").name, "👨‍👩‍👧‍👦");
  });

  test("全角字母和全角空格与半角重名，数学和數學不重名，只差零宽不重名", async () => {
    const { nameOf } = await domain();
    assert.equal(nameOf("Ａ").nameKey, nameOf("a").nameKey);
    assert.equal(nameOf("数\u3000学").nameKey, nameOf("数 学").nameKey);
    assert.notEqual(nameOf("数学").nameKey, nameOf("數學").nameKey);
    assert.notEqual(nameOf("数学").nameKey, nameOf("数\u200B学").nameKey);
  });

  test("空科目和未知科目都是不归类", async () => {
    const { isUncategorized } = await domain();
    const known = new Set(["subj_a"]);
    assert.equal(isUncategorized(null, known), true);
    assert.equal(isUncategorized("", known), true);
    assert.equal(isUncategorized("subj_missing", known), true);
    assert.equal(isUncategorized("subj_a", known), false);
  });

  test("目标日期按缺字段、双空、一空一有、坏日期、控制字符、超长的顺序拒绝", async () => {
    const { parseGoal } = await domain();
    await expectCode(() => parseGoal({}), "goal_incomplete");
    await expectCode(() => parseGoal({ goal_name: "甲" }), "goal_incomplete");
    await expectCode(() => parseGoal({ goal_on: "2026-01-02" }), "goal_incomplete");
    await expectCode(() => parseGoal({ goal_on: "2026-02-30" }), "goal_incomplete");
    assert.deepEqual(parseGoal({ goal_name: "", goal_on: "" }), { kind: "unset" });
    assert.deepEqual(parseGoal({ goal_name: "   ", goal_on: "" }), { kind: "unset" });
    await expectCode(() => parseGoal({ goal_name: "甲", goal_on: "" }), "goal_incomplete");
    await expectCode(() => parseGoal({ goal_name: "", goal_on: "2026-01-02" }), "goal_incomplete");
    await expectCode(() => parseGoal({ goal_name: "   ", goal_on: "2026-01-02" }), "goal_incomplete");
    await expectCode(() => parseGoal({ goal_name: "甲", goal_on: "2026-02-30" }), "goal_date_invalid");
    await expectCode(() => parseGoal({ goal_name: "甲", goal_on: "2026-2-1" }), "goal_date_invalid");
    await expectCode(() => parseGoal({ goal_name: "甲\n乙", goal_on: "2026-01-02" }), "name_invalid_chars");
    await expectCode(() => parseGoal({ goal_name: "a".repeat(41), goal_on: "2026-01-02" }), "name_too_long");
    assert.deepEqual(parseGoal({ goal_name: "  甲  ", goal_on: "1999-12-31" }), {
      kind: "set",
      name: "甲",
      on: "1999-12-31",
    });
  });

  test("种子先有科目行，悬空行数是 0", async () => {
    const { buildReviewSeed } = await domain();
    const seed = buildReviewSeed();
    assert.deepEqual(seed.subjects, ["subj_seed_1", "subj_seed_2", "subj_seed_3"]);
    const ids = new Set(seed.subjectRows.map((row) => row.id));
    assert.deepEqual([...ids].sort(), ["subj_seed_1", "subj_seed_2", "subj_seed_3"]);
    const danglingItems = seed.items.filter((item) => item.subjectId !== null && !ids.has(item.subjectId));
    const danglingLogs = seed.logs.filter((log) => log.subjectId !== null && !ids.has(log.subjectId));
    assert.equal(danglingItems.length, 0);
    assert.equal(danglingLogs.length, 0);
  });

  test("深浅两套主题下六色、逾期红和灰达到对比度", () => {
    execFileSync(process.execPath, ["scripts/check-subject-contrast.mjs"], { cwd: root, stdio: "pipe" });
  });
});

describe("subject migration", { concurrency: false }, () => {
  test("没有科目时颜色计数是 0", async () => {
    const persistDir = await mkdtemp(path.join(tmpdir(), "workbench-subject-seq-"));
    try {
      applyMigrations(persistDir);
      const rows = sql(persistDir, "SELECT next_subject_color_seq AS seq FROM users WHERE id = 'usr_default'");
      assert.equal(rows[0].seq, 0);
    } finally {
      await rm(persistDir, { recursive: true, force: true });
    }
  });

  test("三行旧科目按创建时间再按 id 补成 0、1、2，计数变成 3，下一科拿到 3", async () => {
    const persistDir = await mkdtemp(path.join(tmpdir(), "workbench-subject-backfill-"));
    const previous = process.cwd();
    let worker;
    try {
      applyMigrations(persistDir);
      await sqlFile(
        persistDir,
        `INSERT INTO review_subjects (user_id, id, name, name_key, color_seq, color, created_at) VALUES
          ('usr_default', 'id_b', '乙', '乙', NULL, NULL, 20),
          ('usr_default', 'id_a', '甲', '甲', NULL, NULL, 10),
          ('usr_default', 'id_c', '丙', '丙', NULL, NULL, 20);`,
      );
      const source = await readFile(migrationPath, "utf8");
      const backfill = source.split("-- backfill")[1]?.split("-- end backfill")[0];
      assert.equal(typeof backfill, "string");
      await sqlFile(persistDir, backfill);
      const rows = sql(
        persistDir,
        "SELECT id, color_seq AS seq FROM review_subjects WHERE user_id = 'usr_default' ORDER BY color_seq",
      );
      assert.deepEqual(
        rows.map((row) => [row.id, row.seq]),
        [
          ["id_a", 0],
          ["id_b", 1],
          ["id_c", 2],
        ],
      );
      const counter = sql(persistDir, "SELECT next_subject_color_seq AS seq FROM users WHERE id = 'usr_default'");
      assert.equal(counter[0].seq, 3);
      process.chdir(workerDir);
      worker = await unstable_dev("src/test-main.ts", {
        config: "wrangler.jsonc",
        local: true,
        persistTo: persistDir,
        ip: "127.0.0.1",
        inspectorPort: 0,
        logLevel: "error",
        experimental: { disableExperimentalWarning: true, testMode: true, disableDevRegistry: true },
      });
      const response = await worker.fetch("http://127.0.0.1/api/review/subjects", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: "丁" }),
      });
      const text = await response.text();
      assert.equal(response.status, 201, text);
      assert.equal(JSON.parse(text).colorSeq, 3);
    } finally {
      if (worker) {
        await worker.stop();
      }
      process.chdir(previous);
      await rm(persistDir, { recursive: true, force: true });
    }
  });

  test("迁移报告记下复习行和复习记录的悬空数，且不改这两张表", async () => {
    const persistDir = await mkdtemp(path.join(tmpdir(), "workbench-subject-dangle-"));
    const held = path.join(persistDir, "0016_subjects.sql");
    let moved = false;
    try {
      await rename(migrationPath, held);
      moved = true;
      applyMigrations(persistDir);
      await sqlFile(
        persistDir,
        `INSERT INTO review_items (
           user_id, id, kind, interval_days, due_on, status, source, subject_id, created_on, trashed_at
         ) VALUES
           ('usr_default', 'item_a', 'mistake', 1, '2026-10-28', 'learning', NULL, 'subj_old', '2026-10-27', NULL),
           ('usr_default', 'item_b', 'card', 2, '2026-11-01', 'learning', NULL, 'subj_old', '2026-10-27', NULL),
           ('usr_default', 'item_empty', 'card', 1, '2026-10-28', 'learning', NULL, NULL, '2026-10-27', NULL);
         INSERT INTO review_logs (
           user_id, id, item_id, subject_id, created_at, taipei_on, result,
           interval_before, interval_after, status_before, due_before, due_after, cause_key, session_id
         ) VALUES (
           'usr_default', 'log_old', 'item_a', 'subj_old', 1, '2026-10-27', 'remember',
           1, 2, 'learning', '2026-10-27', '2026-10-28', NULL, 'sess_old'
         );`,
      );
      await rename(held, migrationPath);
      moved = false;
      applyMigrations(persistDir);
      const report = sql(persistDir, "SELECT dangling_items, dangling_logs FROM review_subject_migration_report");
      assert.deepEqual(report, [{ dangling_items: 2, dangling_logs: 1 }]);
      const items = sql(
        persistDir,
        `SELECT id,
                CASE WHEN subject_id IS NULL THEN 'sql-null' ELSE subject_id END AS subject_id,
                due_on, interval_days
         FROM review_items ORDER BY id`,
      );
      assert.deepEqual(items, [
        { id: "item_a", subject_id: "subj_old", due_on: "2026-10-28", interval_days: 1 },
        { id: "item_b", subject_id: "subj_old", due_on: "2026-11-01", interval_days: 2 },
        { id: "item_empty", subject_id: "sql-null", due_on: "2026-10-28", interval_days: 1 },
      ]);
      const logs = sql(persistDir, "SELECT id, subject_id FROM review_logs");
      assert.deepEqual(logs, [{ id: "log_old", subject_id: "subj_old" }]);
    } finally {
      if (moved) {
        await rename(held, migrationPath).catch(() => undefined);
      }
      await rm(persistDir, { recursive: true, force: true });
    }
  });
});

describe("subject api", { concurrency: false }, () => {
  let persistDir;
  let worker;
  let previousDir;
  let clock = 1_700_000_000_000;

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
      },
    });
  }

  async function send(user, pathname, options = {}) {
    const headers = new Headers(options.headers);
    if (user) {
      headers.set(HEADER, user);
    }
    if (options.body) {
      headers.set("content-type", "application/json");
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

  async function createSubject(user, name, ms = clock) {
    const result = await send(user, "/api/review/subjects", {
      method: "POST",
      headers: stamp(ms),
      body: JSON.stringify({ name }),
    });
    assert.equal(result.status, 201, result.text);
    return body(result);
  }

  async function listSubjects(user) {
    const result = await send(user, "/api/review/subjects");
    assert.equal(result.status, 200, result.text);
    return body(result);
  }

  async function applyLibrary(user, ms) {
    const result = await send(user, "/api/review/library", { method: "POST", headers: stamp(ms) });
    assert.ok(result.status === 200 || result.status === 201, result.text);
  }

  async function createItem(user, ms, fields = {}) {
    const result = await send(user, "/api/review/items", {
      method: "POST",
      headers: stamp(ms),
      body: JSON.stringify({ kind: "mistake", source: null, subjectId: null, ...fields }),
    });
    assert.equal(result.status, 201, result.text);
    return body(result);
  }

  before(async () => {
    previousDir = process.cwd();
    process.chdir(workerDir);
    persistDir = await mkdtemp(path.join(tmpdir(), "workbench-subject-api-"));
    applyMigrations(persistDir);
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

  test("建科目、列表、改名、改色、删除", async () => {
    await reset(USER_A);
    clock += 1000;
    const created = await createSubject(USER_A, " 数学 ", clock);
    assert.equal(created.name, "数学");
    assert.equal(created.colorSeq, 0);
    assert.deepEqual(created.paint, { mode: "auto", swatch: "brown" });
    assert.equal(created.itemCount, 0);
    assert.equal(Object.hasOwn(created, "nameKey"), false);
    const renamed = await send(USER_A, `/api/review/subjects/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "英语" }),
    });
    assert.equal(renamed.status, 200, renamed.text);
    assert.equal(body(renamed).name, "英语");
    const colored = await send(USER_A, `/api/review/subjects/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ color: "green" }),
    });
    assert.equal(colored.status, 200, colored.text);
    assert.deepEqual(body(colored).paint, { mode: "manual", swatch: "green" });
    const removed = await send(USER_A, `/api/review/subjects/${created.id}`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
    assert.equal(body(removed).movedCount, 0);
    const listed = await listSubjects(USER_A);
    assert.deepEqual(listed.subjects, []);
  });

  test("列表按颜色序号、创建时间、id 排列，并带行数，响应里没有 nameKey", async () => {
    await reset(USER_A);
    clock += 1000;
    const first = await createSubject(USER_A, "数学", clock);
    clock += 1000;
    const second = await createSubject(USER_A, "英语", clock);
    await applyLibrary(USER_A, clock);
    await createItem(USER_A, clock, { subjectId: second.id });
    const listed = await listSubjects(USER_A);
    assert.deepEqual(
      listed.subjects.map((item) => item.name),
      ["数学", "英语"],
    );
    assert.deepEqual(
      listed.subjects.map((item) => item.colorSeq),
      [first.colorSeq, second.colorSeq],
    );
    assert.equal(listed.subjects[1].itemCount, 1);
    assert.equal(JSON.stringify(listed).includes("nameKey"), false);
    assert.equal(JSON.stringify(listed).includes("name_key"), false);
  });

  test("重名建科目返回 409 且下一科序号紧接上一科", async () => {
    await reset(USER_A);
    clock += 1000;
    const math = await createSubject(USER_A, "数学", clock);
    const again = await send(USER_A, "/api/review/subjects", {
      method: "POST",
      headers: stamp(clock + 1),
      body: JSON.stringify({ name: "数学" }),
    });
    assertError(again, 409, "CONFLICT", "Subject name is taken");
    const english = await createSubject(USER_A, "英语", clock + 2);
    assert.equal(english.colorSeq, math.colorSeq + 1);
  });

  test("同时建同一个名字，一个 201 一个 409", async () => {
    await reset(USER_A);
    clock += 1000;
    const [left, right] = await Promise.all([
      send(USER_A, "/api/review/subjects", {
        method: "POST",
        headers: stamp(clock),
        body: JSON.stringify({ name: "物理" }),
      }),
      send(USER_A, "/api/review/subjects", {
        method: "POST",
        headers: stamp(clock),
        body: JSON.stringify({ name: "物理" }),
      }),
    ]);
    const statuses = [left.status, right.status].sort();
    assert.deepEqual(statuses, [201, 409]);
    const listed = await listSubjects(USER_A);
    assert.equal(listed.subjects.length, 1);
  });

  test("只改大小写或只改色不返回 409", async () => {
    await reset(USER_A);
    clock += 1000;
    const created = await createSubject(USER_A, "Math", clock);
    const cased = await send(USER_A, `/api/review/subjects/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "math" }),
    });
    assert.equal(cased.status, 200, cased.text);
    assert.equal(body(cased).name, "math");
    const colored = await send(USER_A, `/api/review/subjects/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ color: "red" }),
    });
    assert.equal(colored.status, 200, colored.text);
    assert.equal(body(colored).name, "math");
  });

  test("改名修剪后为空返回 name_required", async () => {
    await reset(USER_A);
    clock += 1000;
    const created = await createSubject(USER_A, "数学", clock);
    const emptied = await send(USER_A, `/api/review/subjects/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "   " }),
    });
    assertError(emptied, 400, "name_required", "Name is required");
  });

  test("改成同用户另一个科目的名字返回 409", async () => {
    await reset(USER_A);
    clock += 1000;
    await createSubject(USER_A, "数学", clock);
    const english = await createSubject(USER_A, "英语", clock + 1);
    const collided = await send(USER_A, `/api/review/subjects/${english.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "数学" }),
    });
    assertError(collided, 409, "CONFLICT", "Subject name is taken");
    const listed = await listSubjects(USER_A);
    assert.deepEqual(listed.subjects.map((item) => item.name).sort(), ["数学", "英语"]);
  });

  test("六色和灰可以写入，default 和其他值返回 400，缺省颜色表示不改，null 恢复自动", async () => {
    await reset(USER_A);
    clock += 1000;
    const created = await createSubject(USER_A, "数学", clock);
    for (const color of [...COLOR_KEYS, "gray"]) {
      const painted = await send(USER_A, `/api/review/subjects/${created.id}`, {
        method: "PATCH",
        body: JSON.stringify({ color }),
      });
      assert.equal(painted.status, 200, painted.text);
      assert.deepEqual(body(painted).paint, { mode: "manual", swatch: color });
    }
    const invalid = await send(USER_A, `/api/review/subjects/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ color: "default" }),
    });
    assertError(invalid, 400, "color_invalid", "Color is invalid");
    const other = await send(USER_A, `/api/review/subjects/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ color: "purple" }),
    });
    assertError(other, 400, "color_invalid", "Color is invalid");
    const kept = await send(USER_A, `/api/review/subjects/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "数学" }),
    });
    assert.equal(kept.status, 200, kept.text);
    assert.equal(body(kept).paint.swatch, "gray");
    const restored = await send(USER_A, `/api/review/subjects/${created.id}`, {
      method: "PATCH",
      body: JSON.stringify({ color: null }),
    });
    assert.equal(restored.status, 200, restored.text);
    assert.deepEqual(body(restored).paint, { mode: "auto", swatch: "brown" });
  });

  test("有复习行时删除返回 409 和 itemCount", async () => {
    await reset(USER_A);
    clock += 1000;
    const subject = await createSubject(USER_A, "数学", clock);
    await applyLibrary(USER_A, clock);
    const item = await createItem(USER_A, clock, { subjectId: subject.id, source: "一行" });
    const denied = await send(USER_A, `/api/review/subjects/${subject.id}`, { method: "DELETE" });
    assert.equal(denied.status, 409, denied.text);
    assert.equal(body(denied).itemCount, 1);
    assert.equal(body(denied).error.code, "subject_has_items");
    const still = await send(USER_A, `/api/review/items/${item.id}`);
    assert.equal(still.status, 200, still.text);
    assert.equal(body(still).subjectId, subject.id);
  });

  test("moveTo=none 把行移到不归类再删除，movedCount 等于本次更新行数", async () => {
    await reset(USER_A);
    clock += 1000;
    const subject = await createSubject(USER_A, "数学", clock);
    await applyLibrary(USER_A, clock);
    const item = await createItem(USER_A, clock, { subjectId: subject.id });
    const dueOn = item.dueOn;
    const intervalDays = item.intervalDays;
    const removed = await send(USER_A, `/api/review/subjects/${subject.id}?moveTo=none`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
    assert.equal(body(removed).movedCount, 1);
    const reread = await send(USER_A, `/api/review/items/${item.id}`);
    assert.equal(reread.status, 200, reread.text);
    assert.equal(body(reread).subjectId, null);
    assert.equal(body(reread).dueOn, dueOn);
    assert.equal(body(reread).intervalDays, intervalDays);
    assert.equal(body(reread).status, "learning");
  });

  test("对话框打开后另一边又加一行，movedCount 多 1", async () => {
    await reset(USER_A);
    clock += 1000;
    const subject = await createSubject(USER_A, "数学", clock);
    await applyLibrary(USER_A, clock);
    await createItem(USER_A, clock, { subjectId: subject.id });
    const opened = await listSubjects(USER_A);
    assert.equal(opened.subjects[0].itemCount, 1);
    await createItem(USER_A, clock, { subjectId: subject.id });
    const removed = await send(USER_A, `/api/review/subjects/${subject.id}?moveTo=none`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
    assert.equal(body(removed).movedCount, 2);
  });

  test("另一边先移走，movedCount 为 0 且不报错", async () => {
    await reset(USER_A);
    clock += 1000;
    const subject = await createSubject(USER_A, "数学", clock);
    await applyLibrary(USER_A, clock);
    const item = await createItem(USER_A, clock, { subjectId: subject.id });
    const moved = await send(USER_A, `/api/review/items/${item.id}`, {
      method: "PATCH",
      body: JSON.stringify({ subjectId: null }),
    });
    assert.equal(moved.status, 200, moved.text);
    const removed = await send(USER_A, `/api/review/subjects/${subject.id}?moveTo=none`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
    assert.equal(body(removed).movedCount, 0);
  });

  test("再删一次返回 404", async () => {
    await reset(USER_A);
    clock += 1000;
    const subject = await createSubject(USER_A, "数学", clock);
    const removed = await send(USER_A, `/api/review/subjects/${subject.id}`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
    const again = await send(USER_A, `/api/review/subjects/${subject.id}`, { method: "DELETE" });
    assertError(again, 404, "NOT_FOUND", "Not found");
  });

  test("删除后不归类行数、各科行数、到期日、档位不变，复习行还在", async () => {
    await reset(USER_A);
    clock += 1000;
    const math = await createSubject(USER_A, "数学", clock);
    const english = await createSubject(USER_A, "英语", clock + 1);
    await applyLibrary(USER_A, clock);
    const kept = await createItem(USER_A, clock, { subjectId: english.id });
    const moving = await createItem(USER_A, clock, { subjectId: math.id });
    const bare = await createItem(USER_A, clock, { subjectId: null });
    const before = await listSubjects(USER_A);
    assert.equal(before.uncategorizedCount, 1);
    const removed = await send(USER_A, `/api/review/subjects/${math.id}?moveTo=none`, { method: "DELETE" });
    assert.equal(removed.status, 200, removed.text);
    const after = await listSubjects(USER_A);
    assert.equal(after.uncategorizedCount, 2);
    assert.equal(after.subjects.length, 1);
    assert.equal(after.subjects[0].itemCount, 1);
    const rereadKept = body(await send(USER_A, `/api/review/items/${kept.id}`));
    const rereadMoved = body(await send(USER_A, `/api/review/items/${moving.id}`));
    const rereadBare = body(await send(USER_A, `/api/review/items/${bare.id}`));
    assert.equal(rereadKept.subjectId, english.id);
    assert.equal(rereadKept.dueOn, kept.dueOn);
    assert.equal(rereadKept.intervalDays, kept.intervalDays);
    assert.equal(rereadMoved.subjectId, null);
    assert.equal(rereadMoved.dueOn, moving.dueOn);
    assert.equal(rereadMoved.intervalDays, moving.intervalDays);
    assert.equal(rereadBare.id, bare.id);
  });

  test("引用不存在、已删或别人的科目返回 subject_not_found", async () => {
    await reset(USER_A);
    await reset(USER_B);
    clock += 1000;
    const subject = await createSubject(USER_A, "数学", clock);
    const foreign = await createSubject(USER_B, "英语", clock);
    await applyLibrary(USER_A, clock);
    const created = await send(USER_A, "/api/review/items", {
      method: "POST",
      headers: stamp(clock),
      body: JSON.stringify({ kind: "mistake", source: null, subjectId: "subj_missing" }),
    });
    assertError(created, 400, "subject_not_found", "Subject was not found");
    await send(USER_A, `/api/review/subjects/${subject.id}`, { method: "DELETE" });
    const deleted = await send(USER_A, "/api/review/items", {
      method: "POST",
      headers: stamp(clock),
      body: JSON.stringify({ kind: "card", source: null, subjectId: subject.id }),
    });
    assertError(deleted, 400, "subject_not_found", "Subject was not found");
    const other = await send(USER_A, "/api/review/items", {
      method: "POST",
      headers: stamp(clock),
      body: JSON.stringify({ kind: "card", source: null, subjectId: foreign.id }),
    });
    assertError(other, 400, "subject_not_found", "Subject was not found");
    const item = await createItem(USER_A, clock);
    const patched = await send(USER_A, `/api/review/items/${item.id}`, {
      method: "PATCH",
      body: JSON.stringify({ subjectId: foreign.id }),
    });
    assertError(patched, 400, "subject_not_found", "Subject was not found");
  });

  test("网址上的科目找不到或属于别人时返回 404", async () => {
    await reset(USER_A);
    await reset(USER_B);
    clock += 1000;
    const foreign = await createSubject(USER_B, "英语", clock);
    const missing = await send(USER_A, "/api/review/subjects/subj_missing");
    assertError(missing, 404, "NOT_FOUND", "Not found");
    const hidden = await send(USER_A, `/api/review/subjects/${foreign.id}`);
    assertError(hidden, 404, "NOT_FOUND", "Not found");
    const renamed = await send(USER_A, `/api/review/subjects/${foreign.id}`, {
      method: "PATCH",
      body: JSON.stringify({ name: "偷看" }),
    });
    assertError(renamed, 404, "NOT_FOUND", "Not found");
  });

  test("悬空行按不归类读出，不返回别人的科目名，行不丢", async () => {
    await reset(USER_A);
    await reset(USER_B);
    clock += 1000;
    const secret = await createSubject(USER_B, "机密科目", clock);
    await applyLibrary(USER_A, clock);
    const item = await createItem(USER_A, clock, { source: "悬空行" });
    const dangled = await send(USER_A, "/api/x-workbench-test-review-dangle", {
      method: "POST",
      body: JSON.stringify({ itemId: item.id, subjectId: secret.id }),
    });
    assert.equal(dangled.status, 200, dangled.text);
    const reread = await send(USER_A, `/api/review/items/${item.id}`);
    assert.equal(reread.status, 200, reread.text);
    assert.equal(body(reread).id, item.id);
    assert.equal(JSON.stringify(body(reread)).includes("机密科目"), false);
    const filtered = await send(USER_A, "/api/review/items?subject=none");
    assert.equal(filtered.status, 200, filtered.text);
    assert.equal(body(filtered).items.some((row) => row.id === item.id), true);
    const listed = await listSubjects(USER_A);
    assert.equal(listed.uncategorizedCount, 1);
    assert.equal(JSON.stringify(listed).includes("机密科目"), false);
  });

  test("切换用户后科目列表不变，科目写入落在自己的用户上", async () => {
    await reset(USER_A);
    await reset(USER_B);
    clock += 1000;
    await applyLibrary(USER_A, clock);
    const subject = await createSubject(USER_A, "数学", clock);
    const patched = await send(USER_A, "/api/review/library", {
      method: "PATCH",
      headers: stamp(clock),
      body: JSON.stringify({ dailyCap: 12 }),
    });
    assert.equal(patched.status, 200, patched.text);
    const mine = await listSubjects(USER_A);
    assert.deepEqual(mine.subjects.map((item) => item.id), [subject.id]);
    const theirs = await listSubjects(USER_B);
    assert.deepEqual(theirs.subjects, []);
    const copied = await createSubject(USER_B, "数学", clock);
    assert.notEqual(copied.id, subject.id);
    const still = await listSubjects(USER_A);
    assert.deepEqual(still.subjects.map((item) => item.name), ["数学"]);
    assert.equal(still.subjects[0].id, subject.id);
  });

  test("目标日期两项合法则保存，只传一半、一空一有、全空格加合法日期返回 goal_incomplete", async () => {
    await reset(USER_A);
    const saved = await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_name: "初试", goal_on: "2027-12-20" }),
    });
    assert.equal(saved.status, 200, saved.text);
    assert.deepEqual(body(saved).goal, { name: "初试", on: "2027-12-20" });
    const onlyDate = await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_on: "2027-12-20" }),
    });
    assertError(onlyDate, 400, "goal_incomplete", "Goal needs both fields");
    const onlyName = await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_name: "初试" }),
    });
    assertError(onlyName, 400, "goal_incomplete", "Goal needs both fields");
    const half = await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_name: "初试", goal_on: "" }),
    });
    assertError(half, 400, "goal_incomplete", "Goal needs both fields");
    const spaces = await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_name: "   ", goal_on: "2027-12-20" }),
    });
    assertError(spaces, 400, "goal_incomplete", "Goal needs both fields");
    const reread = await send(USER_A, "/api/settings/goal");
    assert.deepEqual(body(reread).goal, { name: "初试", on: "2027-12-20" });
  });

  test("两项空串清空", async () => {
    await reset(USER_A);
    await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_name: "初试", goal_on: "2027-12-20" }),
    });
    const cleared = await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_name: "", goal_on: "" }),
    });
    assert.equal(cleared.status, 200, cleared.text);
    assert.equal(body(cleared).goal, null);
  });

  test("非法格式和 2026-02-30 返回 goal_date_invalid，缺字段加坏日期仍是 goal_incomplete", async () => {
    await reset(USER_A);
    const format = await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_name: "初试", goal_on: "2027/12/20" }),
    });
    assertError(format, 400, "goal_date_invalid", "Goal date is invalid");
    const calendar = await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_name: "初试", goal_on: "2026-02-30" }),
    });
    assertError(calendar, 400, "goal_date_invalid", "Goal date is invalid");
    const missing = await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_on: "2026-02-30" }),
    });
    assertError(missing, 400, "goal_incomplete", "Goal needs both fields");
  });

  test("过去日期可以保存，名称存修剪后的值，控制字符和超长走名称校验", async () => {
    await reset(USER_A);
    const past = await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_name: "  初试  ", goal_on: "1999-12-31" }),
    });
    assert.equal(past.status, 200, past.text);
    assert.deepEqual(body(past).goal, { name: "初试", on: "1999-12-31" });
    const controls = await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_name: "初\n试", goal_on: "2027-01-01" }),
    });
    assertError(controls, 400, "name_invalid_chars", "Name has control characters");
    const long = await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_name: "a".repeat(41), goal_on: "2027-01-01" }),
    });
    assertError(long, 400, "name_too_long", "Name is too long");
    const reread = await send(USER_A, "/api/settings/goal");
    assert.deepEqual(body(reread).goal, { name: "初试", on: "1999-12-31" });
  });

  test("DELETE /api/settings/goal 返回 404，目标日期仍在", async () => {
    await reset(USER_A);
    await send(USER_A, "/api/settings/goal", {
      method: "PUT",
      body: JSON.stringify({ goal_name: "初试", goal_on: "2027-12-20" }),
    });
    const removed = await send(USER_A, "/api/settings/goal", { method: "DELETE" });
    assertError(removed, 404, "NOT_FOUND", "Not found");
    const reread = await send(USER_A, "/api/settings/goal");
    assert.deepEqual(body(reread).goal, { name: "初试", on: "2027-12-20" });
  });
});
