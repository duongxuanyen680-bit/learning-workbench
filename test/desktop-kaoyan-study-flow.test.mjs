import assert from "node:assert/strict";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { launchDesktopSession, resolveKaoyanRepo } from "../scripts/desktop-session.mjs";
import { seedKaoyanWorkspace, verifyFixture } from "../scripts/kaoyan-test.mjs";
import { realTmpdir } from "../scripts/test-helpers.mjs";

async function csv(file) {
  const [head, ...lines] = (await readFile(file, "utf8")).trim().split(/\r?\n/).map((line) => line.split(","));
  return lines.map((line) => Object.fromEntries(head.map((key, index) => [key, line[index]])));
}

async function setup(t, prepare) {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-study-flow-"));
  const sessions = [];
  t.after(async () => {
    for (const session of sessions) await session.close().catch(() => undefined);
    await rm(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const { workspace, profilePath } = await seedKaoyanWorkspace(path.join(tmp, "ws"));
  await prepare?.(workspace);
  const skillsRoot = path.join(tmp, "skills");
  await cp(resolveKaoyanRepo(), skillsRoot, { recursive: true });
  const user = path.join(tmp, "user");
  await mkdir(user);
  await writeFile(path.join(user, "desktop-settings.json"), JSON.stringify({ dataDir: user }), "utf8");
  await writeFile(path.join(user, "kaoyan-config.json"), JSON.stringify({ profilePath, skillsRoot }), "utf8");
  const open = async () => {
    const session = await launchDesktopSession({ userDataDir: user });
    sessions.push(session);
    await session.page.locator("nav.side").waitFor();
    return session;
  };
  return { workspace, open };
}

const go = (page, hash) => page.evaluate((value) => { window.location.hash = value; }, hash);

async function openWord(page, id) {
  await go(page, "#/skills");
  await page.locator('[data-ky-tabs] [data-ky-subject="vocab"]').click();
  await page.locator('[data-ky-row="' + id + '"] .ky-row-button').click();
  const drawer = page.locator("[data-ky-drawer]");
  await drawer.waitFor();
  return drawer;
}

test("首轮没掌握后切到别的词再重启，回炉接着原来那一轮，首轮次数和排期不变", async (t) => {
  const { workspace, open } = await setup(t);
  const vocab = path.join(workspace, "data", "vocab", "vocab.csv");
  const word = async () => (await csv(vocab)).find((row) => row.word === "obscure");

  const first = await open();
  await verifyFixture(first.page, workspace);
  let drawer = await openWord(first.page, "vocab-0");
  await drawer.locator('[data-ky-write-vocab="uncertain"]').click();
  await drawer.locator("[data-ky-write-done]").waitFor();
  const graded = await word();
  assert.equal(graded.review_count, "1");
  await drawer.getByRole("button", { name: "关闭", exact: true }).click();
  drawer = await openWord(first.page, "vocab-1");
  assert.equal(await drawer.locator("[data-ky-vocab-phase]").count(), 0, "别的词仍是首轮");
  await first.close();

  const { page } = await open();
  await page.locator("[data-ky-priority]").waitFor();
  assert.match(await page.locator('[data-ky-overview="repair"]').innerText(), /1/);
  assert.match(await page.locator('[data-ky-overview="answered"]').innerText(), /1/);
  await verifyFixture(page, workspace);
  await page.reload();
  await page.locator(".study-plans").getByText("难词待回炉 1 个").click();
  await page.locator('[data-ky-row="vocab-0"] .ky-row-button').click();
  drawer = page.locator("[data-ky-drawer]");
  await drawer.locator("[data-ky-answer-toggle]").click();
  await drawer.locator('[data-ky-vocab-phase="repair"]').waitFor();
  await drawer.locator('[data-ky-write-vocab="mastered"]').click();
  await drawer.locator("[data-ky-write-done]").waitFor();
  assert.equal(await drawer.locator("[data-ky-vocab-phase]").count(), 0);

  const logs = (await csv(path.join(workspace, "data", "vocab", "review_log.csv"))).filter((row) => row.word === "obscure");
  assert.deepEqual(logs.map((row) => [row.phase, row.result]), [["first", "uncertain"], ["repair", "mastered"]]);
  assert.equal(logs[0].session_id, logs[1].session_id);
  const repaired = await word();
  assert.deepEqual([repaired.review_count, repaired.next_review, repaired.level], [graded.review_count, graded.next_review, graded.level]);
});

test("切换卷种后总数、薄弱点、建议和题库一起变，重启后保持，趋势仍是全库", async (t) => {
  const { open } = await setup(t);
  const first = await open();
  const { page } = first;
  const total = page.locator('[data-ky-card="math"] .subject-total');
  const suggestions = page.locator(".study-suggestions");
  await total.waitFor();
  assert.match(await total.innerText(), /3 题/);
  assert.match(await page.locator('[data-ky-card="math"]').innerText(), /全部卷种/);
  assert.match(await suggestions.locator("[data-ky-exam-mix]").first().innerText(), /数学二 2/);

  await page.locator('[data-ky-scope-set="current"]').click();
  await total.getByText("已收录 1 题", { exact: true }).waitFor();
  assert.equal(await suggestions.getByText(/数学/).count(), 0);

  await go(page, "#/weak");
  await page.locator('[data-ky-scope="current"]').waitFor();
  assert.equal(await page.getByText("共 0 题").count() > 0, true);
  await go(page, "#/trend");
  await page.locator('[data-ky-view="趋势"]').waitFor();
  assert.equal(await page.locator("[data-ky-scope]").count(), 0);
  await first.close();

  const again = (await open()).page;
  await go(again, "#/skills");
  await again.locator('[data-ky-tabs] [data-ky-subject="math"]').click();
  await again.locator('[data-ky-scope="current"]').waitFor();
  assert.deepEqual(await again.locator("[data-ky-row]").evaluateAll((rows) => rows.map((row) => row.dataset.kyRow)), ["math-2"]);
  await again.locator('[data-ky-scope-set="all"]').click();
  await again.locator('[data-ky-row="math-0"]').waitFor();
  assert.equal(await again.locator("[data-ky-row]").count(), 3);
  assert.match(await again.locator('[data-ky-row="math-0"]').innerText(), /数学二/);
});

test("空词库从批量录入开始，能作答、回炉并看到复盘；再次录入只补充释义", async (t) => {
  const { workspace, open } = await setup(t, (ws) => rm(path.join(ws, "data", "vocab"), { recursive: true }));
  const vocab = path.join(workspace, "data", "vocab", "vocab.csv");
  const { page } = await open();
  await verifyFixture(page, workspace);
  await page.reload();
  await page.locator('[data-ky-overview="due"]').waitFor();
  await go(page, "#/skills?subject=vocab");
  const form = page.locator("[data-ky-vocab-form]");
  await form.locator("[data-ky-vocab-lines]").fill("yield v. 让步\n看不懂的一行");
  assert.match(await form.locator("[data-ky-vocab-invalid]").innerText(), /第 2 行/);
  assert.equal(await form.locator("[data-ky-vocab-submit]").isDisabled(), true);
  await form.locator("[data-ky-vocab-lines]").fill("yield v. 让步\nobscure adj. 晦涩的");
  await form.locator("[data-ky-vocab-source]").fill("2024 Text 1");
  await form.locator("[data-ky-vocab-submit]").click();
  await form.locator("[data-ky-write-done]").waitFor();
  const added = await csv(vocab);
  assert.deepEqual(added.map((row) => [row.word, row.pos, row.meaning, row.source, row.level, row.review_count]), [
    ["yield", "v.", "让步", "2024 Text 1", "新词", "0"], ["obscure", "adj.", "晦涩的", "2024 Text 1", "新词", "0"],
  ]);

  await go(page, "#/today");
  await page.getByText("2 个词待复习", { exact: true }).waitFor();
  await page.locator("[data-ky-priority] .primary").click();
  const drawer = page.locator("[data-ky-drawer]");
  await drawer.locator("[data-ky-answer-toggle]").click();
  await drawer.locator("[data-ky-vocab-error-type]").selectOption("一词多义");
  await drawer.locator('[data-ky-write-vocab="missed"]').click();
  await drawer.getByText("回炉重测", { exact: true }).click();
  await drawer.locator("[data-ky-answer-toggle]").click();
  await drawer.locator('[data-ky-write-vocab="mastered"]').click();
  await drawer.getByText("下一个词", { exact: true }).waitFor();
  const graded = (await csv(vocab)).find((row) => row.word === "yield");
  assert.equal(graded.review_count, "1");
  await go(page, "#/weak");
  await page.locator("[data-ky-weak-bar]").filter({ hasText: "一词多义" }).waitFor();

  await go(page, "#/skills?subject=vocab");
  await form.locator("[data-ky-vocab-lines]").fill("yield 让步；产生");
  assert.match(await form.locator("[data-ky-vocab-preview]").innerText(), /已有，只补充/);
  await form.locator("[data-ky-vocab-submit]").click();
  await form.locator("[data-ky-write-done]").waitFor();
  const merged = (await csv(vocab)).find((row) => row.word === "yield");
  assert.deepEqual(merged, { ...graded, meaning: "让步;产生" });
});
