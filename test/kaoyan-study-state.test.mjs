import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { register } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { resolveKaoyanRepo, resolvePythonBin } from "../scripts/desktop-session.mjs";
import { seedKaoyanWorkspace } from "../scripts/kaoyan-test.mjs";
import { realTmpdir } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")));
const { parseVocabLines } = await import(pathToFileURL(path.join(root, "apps", "web", "src", "kaoyan-vocab-entry.ts")).href);
const SKILLS = resolveKaoyanRepo();
const DAY = "2026-10-06";

function read(profilePath, date = DAY) {
  const stdout = execFileSync(resolvePythonBin(), ["-B", path.join(root, "apps", "desktop", "src", "kaoyan-bridge.py")], {
    input: JSON.stringify({ method: "model", profilePath }) + "\n",
    encoding: "utf8",
    env: {
      ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1",
      PYTHONPATH: path.join(SKILLS, "skills", "kaoyan-dashboard", "scripts"),
      WORKBENCH_ALLOW_TEST_CLOCK: "1", WORKBENCH_TEST_DATE: date,
    },
  });
  const result = JSON.parse(stdout);
  assert.equal(result.ok, true, result.error);
  return result.model;
}

async function workspace(t) {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-study-state-"));
  t.after(() => rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return seedKaoyanWorkspace(path.join(tmp, "ws"));
}

test("待回炉只取最后一次没掌握且没回炉过的首轮，到了复习日就不再续", async (t) => {
  const { workspace: ws, profilePath } = await workspace(t);
  const log = path.join(ws, "data", "vocab", "review_log.csv");
  const seeded = await readFile(log, "utf8");
  const repairs = async (lines, date) => {
    await writeFile(log, seeded + lines.map((line) => line + "\n").join(""), "utf8");
    return read(profilePath, date).vocab_repairs;
  };
  const missed = "2026-10-05T09:00:00,s2,resilient,meaning,first,missed,,有韧性的,搭配";
  const pending = [{ id: "vocab-2", session_id: "s2", date: "2026-10-05" }];

  assert.deepEqual(await repairs([]), [], "种子里的 yield 已经回炉过");
  assert.deepEqual(await repairs([missed]), pending);
  assert.deepEqual(await repairs([missed, "2026-10-05T09:10:00,s1,resilient,meaning,repair,mastered,,,"]), pending, "别的会话的回炉不算");
  assert.deepEqual(await repairs([missed, "2026-10-05T09:10:00,s2,resilient,meaning,repair,missed,,,"]), [], "回炉过一次就结束");
  assert.deepEqual(await repairs([missed, "2026-10-06T09:00:00,s3,resilient,meaning,first,mastered,,,"]), [], "后来的首轮已掌握");
  assert.deepEqual(await repairs([missed], "2026-10-20"), [], "已到下次复习日");
  assert.deepEqual(await repairs(["2026-10-05T09:00:00,,resilient,meaning,first,missed,,,"]),
    [{ id: "vocab-2", session_id: "2026-10-05-legacy", date: "2026-10-05" }], "旧记录沿用官方脚本补的会话编号");
});

test("薄弱点汇总首轮没掌握时选的错因，回炉、已掌握和没选错因的不算", async (t) => {
  const { workspace: ws, profilePath } = await workspace(t);
  const log = path.join(ws, "data", "vocab", "review_log.csv");
  const head = (await readFile(log, "utf8")).split(/\r?\n/)[0] + "\n";
  const causes = async (lines) => {
    await writeFile(log, head + lines.map((line) => line + "\n").join(""), "utf8");
    return read(profilePath).weaknesses.vocab.groups.find((group) => group.title === "首轮错因");
  };
  const group = await causes([
    "2026-10-03T09:00:00,s1,resilient,meaning,first,missed,,,搭配|形近词",
    "2026-10-04T09:00:00,s2,Resilient,meaning,first,uncertain,,,搭配",
    "2026-10-04T09:10:00,s2,resilient,meaning,repair,missed,,,发音",
    "2026-10-04T09:00:00,s2,yield,meaning,first,missed,,,搭配",
    "2026-10-04T09:00:00,s2,obscure,meaning,first,mastered,,,发音",
    "2026-10-04T09:00:00,s2,deleted,meaning,first,missed,,,发音",
  ]);
  assert.deepEqual(group.bars.map((bar) => [bar.label, bar.count, bar.denominator, [...bar.members].sort()]), [
    ["搭配", 2, 2, ["vocab-1", "vocab-2"]], ["形近词", 1, 2, ["vocab-2"]],
  ]);
  assert.equal(await causes(["2026-10-04T09:00:00,s2,yield,meaning,first,missed,,,"]), undefined);
});

test("当前卷种的总数、薄弱点和建议只算这张卷，未标卷种的不计入", async (t) => {
  const { workspace: ws, profilePath } = await workspace(t);
  const errors = path.join(ws, "data", "reading", "errors.csv");
  await writeFile(errors, (await readFile(errors, "utf8"))
    + "a-clean,en1,2024,阅读,Text 1,,21,细节题,词义,,做错,,,2026-10-04,未重做,,\n"
    + "a-none,,2023,阅读,Text 2,,26,细节题,推断,,做错,,,2026-10-04,未重做,,\n", "utf8");
  const model = read(profilePath);
  const scope = model.exam_scope;

  assert.deepEqual(scope.exams, { math: "数学一", reading: "英语二" });
  assert.deepEqual(scope.excluded, { math: 2, reading: 2 });
  assert.deepEqual(scope.members, { math: ["math-2"], reading: ["reading-0", "reading-1", "reading-2"] });
  assert.equal(model.tables.math.length, 3, "全库口径不变");
  assert.equal(model.tables.reading.length, 5);

  const reading = scope.cards.find((card) => card.subject === "reading");
  assert.equal(reading.headline, 3);
  assert.equal(reading.sub, "累计尝试 1 次");
  assert.equal(reading.lines.find((line) => line.k === "待重做").v, "3 条明细 / 1 个事件");
  assert.deepEqual(scope.weaknesses.reading.groups[0].bars.map((bar) => [bar.label, bar.count]), [["定位", 3]]);
  // 数学一只有一道已掌握的题，不该再建议攻克数学二的题。
  assert.ok(model.today.suggested.some((task) => task.subject === "math"));
  assert.deepEqual(scope.suggested.map((task) => task.subject), ["reading"]);
});

test("题库只有当前卷种或没设卷种时不提供切换", async (t) => {
  const { profilePath } = await workspace(t);
  const profile = JSON.parse(await readFile(profilePath, "utf8"));
  const save = (exam) => writeFile(profilePath, JSON.stringify({ ...profile, exam_profile: { ...profile.exam_profile, ...exam } }), "utf8");
  await save({ math: "", english: "en2" });
  assert.equal(read(profilePath).exam_scope, null);
  await save({ math: "数二", english: "en2" });
  assert.deepEqual(read(profilePath).exam_scope.excluded, { math: 1 }, "卷种别名按官方写法归一");
});

test("录入文本按行拆出词、词性和释义，读不懂的行报行号而不是猜", () => {
  assert.deepEqual(parseVocabLines([
    "yield v. 让步；产生", "look  forward to 期待", "Obscure\tnot clear", "well-being: n. 福祉", "", "in terms of，就…而言",
    "只有中文", "word", "abandon forsake",
  ].join("\r\n")), {
    entries: [
      { word: "yield", pos: "v.", meaning: "让步;产生" },
      { word: "look forward to", pos: "", meaning: "期待" },
      { word: "obscure", pos: "", meaning: "not clear" },
      { word: "well-being", pos: "n.", meaning: "福祉" },
      { word: "in terms of", pos: "", meaning: "就…而言" },
    ],
    invalid: [7, 8, 9],
  });
  const one = (line) => {
    const { entries: [entry] } = parseVocabLines(line);
    return entry ? [entry.word, entry.pos, entry.meaning] : null;
  };
  for (const [line, expected] of [
    ["record n 记录", ["record", "n", "记录"]],
    ["such a 这样的", ["such a", "", "这样的"]],
    ["record n./v. 记录", ["record", "n./v.", "记录"]],
    ["yield,v.,让步", ["yield", "v.", "让步"]],
    ["yield - 让步", ["yield", "", "让步"]],
    ["2. yield v. to give way", ["yield", "v.", "to give way"]],
    ["mother-in-law 岳母", ["mother-in-law", "", "岳母"]],
    ["don’t ‘不要’", ["don't", "", "‘不要’"]],
    ["vis à vis 面对", ["vis à vis", "", "面对"]],
    ["in, on 在", null],
    ["yield v.", null],
    ["yield n./v.", null],
    ["yield v", null],
    ["yield ；", null],
    ["yield /jiːld/ v. 让步", null],
  ]) assert.deepEqual(one(line), expected, line);
});
