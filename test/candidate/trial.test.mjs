// 只对解压后的便携包运行，见 scripts/test-candidate.mjs。
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { cp, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { assertReleased, candidateSandbox, pageTitles, pointerOf, pointTo, recovery, retryOpen } from "../helpers/candidate-suite.mjs";
import { call, recordsIn, waitForShell } from "../helpers/desktop-suite.mjs";
import { fileDigests } from "../helpers/files.mjs";
import { packagedApp } from "../../scripts/desktop-session.mjs";
import { bindKaoyan, boundBody, seedKaoyanWorkspace, verifyFixture } from "../helpers/kaoyan.mjs";
import { textPdf } from "../../scripts/pdf-text-fixture.mjs";

assert.ok(packagedApp, "请通过 npm run test:candidate 运行");
const box = await candidateSandbox("trial");

function pick(digests, names) {
  return Object.fromEntries(names.map((name) => [name, digests[name]]));
}

test("A1 陌生目录：打开、重建镜像、关闭和重开后手工文件不变", async () => {
  const userData = await box.dir("a1-user");
  const data = await box.dir("a1 我的 资料");
  const manual = ["mirror/pages/手记.md", "mirror/databases/旧表.csv", "mirror/databases/photos/keep.txt", "说明.txt"];
  for (const name of manual) {
    await mkdir(path.dirname(path.join(data, name)), { recursive: true });
    await writeFile(path.join(data, name), "手工内容 " + name);
  }
  const before = await fileDigests(data);
  assert.deepEqual(Object.keys(before).sort(), [...manual].sort());
  await pointTo(userData, data);

  for (let round = 0; round < 2; round++) {
    const session = await box.launch(userData);
    await waitForShell(session.page);
    await recordsIn(session.page).createPage({ title: "镜像页 " + round });
    const rebuilt = await call(session.page, "/api/desktop/workspace/mirror/rebuild", "POST", {});
    assert.equal(rebuilt.status, 200, rebuilt.text);
    await session.close();
    const files = await fileDigests(data);
    assert.deepEqual(pick(files, manual), before);
    assert.ok(Object.keys(files).some((name) => name.endsWith(".md") && !manual.includes(name)), "应生成新镜像");
  }
  await assertReleased(data);
});

test("A1 盘符移除后保留原指针，盘符恢复后可重试打开", async (t) => {
  const letter = [..."ZYXWVUTSRQP"].find((item) => !existsSync(item + ":\\"));
  assert.ok(letter, "没有空闲盘符");
  const drive = letter + ":";
  const backing = await box.dir("a1-drive");
  const userData = await box.dir("a1-drive-user");
  const connect = () => execFileSync("subst.exe", [drive, backing]);
  const disconnect = () => execFileSync("subst.exe", [drive, "/D"]);
  connect();
  t.after(() => { if (existsSync(drive + "\\")) disconnect(); });
  const data = drive + "\\资料库";
  await mkdir(data);
  await pointTo(userData, data);

  let session = await box.launch(userData);
  await waitForShell(session.page);
  await recordsIn(session.page).createPage({ title: "移动盘笔记" });
  await session.close();

  disconnect();
  session = await box.launch(userData);
  await recovery(session.page, ["missing-offline"]);
  assert.equal(await pointerOf(userData), data);
  assert.equal(existsSync(path.join(userData, "workbench.sqlite")), false, "不得另建空库");
  connect();
  const page = await retryOpen(session);
  assert.ok((await pageTitles(page)).includes("移动盘笔记"));
  assert.equal(await pointerOf(userData), data);
  await session.close();
  await assertReleased(data);
});

/** 另一进程独占文件，直到调用返回的函数。 */
async function holdExclusively(file) {
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "$f=[IO.File]::Open($env:WB_HOLD,'Open','ReadWrite','None');[Console]::Out.WriteLine('held');[void][Console]::In.ReadLine();$f.Dispose()",
  ], { env: { ...process.env, WB_HOLD: file }, stdio: ["pipe", "pipe", "inherit"] });
  const exited = new Promise((resolve) => child.once("exit", resolve));
  await Promise.race([
    new Promise((resolve) => child.stdout.once("data", resolve)),
    exited.then((code) => { throw new Error("占用进程提前退出 " + code); }),
  ]);
  return async () => { child.stdin.end("\n"); await exited; };
}

test("A3 数据库被独占或目录不可写时进入恢复窗口，原件不变，解除后可打开", async (t) => {
  const userData = await box.dir("a3-user");
  const data = await box.dir("a3-data");
  const database = path.join(data, "workbench.sqlite");
  await pointTo(userData, data);
  let session = await box.launch(userData);
  await waitForShell(session.page);
  await recordsIn(session.page).createPage({ title: "占用前笔记" });
  await session.close();
  await assertReleased(data);
  const before = await fileDigests(data);

  const release = await holdExclusively(database);
  try {
    session = await box.launch(userData);
    await recovery(session.page, ["locked", "open-failed"]);
    assert.equal(await pointerOf(userData), data);
  } finally {
    await release();
  }
  assert.deepEqual(pick(await fileDigests(data), Object.keys(before)), before);
  let page = await retryOpen(session);
  assert.ok((await pageTitles(page)).includes("占用前笔记"));
  await session.close();
  await assertReleased(data);

  const settled = await fileDigests(data);
  const allow = () => execFileSync("icacls.exe", [data, "/remove:d", "*S-1-1-0"], { stdio: "ignore" });
  execFileSync("icacls.exe", [data, "/deny", "*S-1-1-0:(OI)(CI)(WD,AD)"], { stdio: "ignore" });
  t.after(allow);
  session = await box.launch(userData);
  await recovery(session.page, ["permission-denied"]);
  assert.deepEqual(await fileDigests(data), settled);
  allow();
  page = await retryOpen(session);
  assert.ok((await pageTitles(page)).includes("占用前笔记"));
  await session.close();
  await assertReleased(data);
});

test("A3 损坏的数据库进入恢复窗口，退出后无残留进程和写锁", async () => {
  const userData = await box.dir("a3-bad-user");
  const data = await box.dir("a3-bad-data");
  await writeFile(path.join(data, "workbench.sqlite"), "NOT_A_VALID_SQLITE_FILE");
  const before = await fileDigests(data);
  await pointTo(userData, data);
  const session = await box.launch(userData);
  await recovery(session.page, ["corrupt-db"]);
  await session.close();
  assert.deepEqual(await fileDigests(data), before);
  await assertReleased(data);
});

function stubFolder(app, folder) {
  return app.evaluate(({ dialog }, filePath) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [filePath] });
  }, folder);
}

test("A4 超过 200 页和 20 MiB 附件：备份、恢复到新目录、编辑、重启，损坏备份被拒绝", async (t) => {
  const userData = await box.dir("a4-user");
  const data = await box.dir("a4-data");
  const target = await box.dir("a4 恢复后");
  const missingLedger = path.join(box.base, "no-ledger");
  await pointTo(userData, data);
  await bindKaoyan(data, { profilePath: path.join(missingLedger, "profile.json"), skillsRoot: missingLedger });

  let session = await box.launch(userData);
  let { page } = session;
  await waitForShell(page);
  const fileId = await page.evaluate(async (head) => {
    for (let index = 0; index < 205; index++) {
      const made = await fetch("/api/pages", { method: "POST", body: JSON.stringify({ title: "页 " + index }) });
      if (made.status !== 201) throw new Error("创建页面失败 " + made.status);
    }
    const bytes = new Uint8Array(21 * 1024 * 1024);
    for (let index = 0; index < bytes.length; index += 4096) bytes[index] = index / 4096 % 251;
    bytes.set(head);
    const reserved = await (await fetch("/api/files", {
      method: "POST", body: JSON.stringify({ name: "大附件.pdf", contentType: "application/pdf", byteCount: bytes.length }),
    })).json();
    const saved = await fetch(reserved.uploadPath, { method: "PUT", body: bytes });
    if (!saved.ok) throw new Error("上传失败 " + saved.status);
    return reserved.id;
  }, [...textPdf()]);
  const digest = (target) => target.evaluate(async (id) => {
    const bytes = await (await fetch(`/api/files/${id}/content`)).arrayBuffer();
    return { size: bytes.byteLength, sha: [...new Uint8Array(await crypto.subtle.digest("SHA-256", bytes))].join(",") };
  }, fileId);
  const attachment = await digest(page);
  assert.equal(attachment.size, 21 * 1024 * 1024);

  const backupStarted = performance.now();
  const created = await page.evaluate(() => window.workbenchDesktop.createBackup());
  const backupMs = Math.round(performance.now() - backupStarted);
  assert.equal(created.status, "created", JSON.stringify(created));
  const backupDir = created.backup.path;

  const damaged = path.join(await box.dir("a4-damaged"), path.basename(backupDir));
  await cp(backupDir, damaged, { recursive: true });
  const database = path.join(damaged, "data", "workbench.sqlite");
  const bytes = await readFile(database);
  bytes[bytes.length >> 1] ^= 0xff;
  await writeFile(database, bytes);
  const refusedTarget = await box.dir("a4-refused");
  await session.app.evaluate(({ dialog }, queue) => {
    dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [queue.shift()] });
  }, [damaged, refusedTarget]);
  const refused = await page.evaluate(() => window.workbenchDesktop.restoreBackup(null));
  assert.equal(refused.status, "rejected", JSON.stringify(refused));
  assert.deepEqual(await readdir(refusedTarget), []);

  await stubFolder(session.app, target);
  const started = performance.now();
  const restored = await page.evaluate((id) => window.workbenchDesktop.restoreBackup(id), created.backup.id);
  const elapsed = performance.now() - started;
  assert.equal(restored.status, "restored", JSON.stringify(restored));
  t.diagnostic(`恢复点 ${created.backup.createdAt}，备份 ${backupMs} ms，恢复 ${restored.report.durationMs} ms，界面等待 ${Math.round(elapsed)} ms`);
  const report = await readFile(path.join(target, "restore-report.md"), "utf8");
  assert.match(report, /考研台账/);
  assert.equal(await pointerOf(userData), data, "确认前不切换");
  await page.evaluate(() => { void window.workbenchDesktop.openRestored(); });
  await page.waitForFunction((name) => window.workbenchDesktop.getStartupState().then((state) => state.dataDir?.endsWith(name)), path.basename(target));
  await page.waitForLoadState("domcontentloaded");
  await waitForShell(page);
  assert.equal((await pageTitles(page)).filter((title) => /^页 \d+$/.test(title)).length, 205);
  assert.deepEqual(await digest(page), attachment);
  await recordsIn(page).createPage({ title: "恢复后编辑" });
  await session.close();

  session = await box.launch(userData);
  ({ page } = session);
  await waitForShell(page);
  assert.ok((await pageTitles(page)).includes("恢复后编辑"));
  assert.deepEqual(await digest(page), attachment);
  await session.close();

  // 回退：改回原目录，原库仍可打开，且不含恢复后的编辑。
  await pointTo(userData, data);
  session = await box.launch(userData);
  await waitForShell(session.page);
  const original = await pageTitles(session.page);
  assert.equal(original.length, 205);
  assert.ok(!original.includes("恢复后编辑"));
  await session.close();
});

test("B1 宿主环境指向 B、设置选 A：查看、写回、重复提交、重启只影响 A", async () => {
  const { workspace: a, profilePath: profileA } = await seedKaoyanWorkspace(await box.dir("b1 台账A/ws"));
  const { workspace: b, profilePath: profileB } = await seedKaoyanWorkspace(await box.dir("b1 台账B/ws"));
  const vocabB = path.join(b, "data/vocab/vocab.csv");
  await writeFile(vocabB, (await readFile(vocabB, "utf8")).replace("obscure", "other"));
  const beforeB = await fileDigests(b);

  const userData = await box.dir("b1-user");
  const data = await box.dir("b1-data");
  await pointTo(userData, data);
  await bindKaoyan(data, { profilePath: profileA });
  const env = { KAOYAN_PROFILE: profileB, KAOYAN_VOCAB_DATA_DIR: path.dirname(vocabB) };
  const words = (model) => model.tables.vocab.map((row) => row.title);
  const grade = { records: [{ word: "obscure", result: "uncertain", session_id: "wo08", phase: "first", quiz_type: "meaning", answer: "", expected: "", error_type: "" }] };

  let session = await box.launch(userData, env);
  let { page } = session;
  await waitForShell(page);
  let model = (await call(page, "/api/kaoyan/model")).body;
  assert.ok(words(model).includes("obscure") && !words(model).includes("other"));
  const readOnly = await call(page, "/api/kaoyan/actions/vocab-grade", "POST", await boundBody(page, grade));
  assert.equal(readOnly.body.error.code, "READ_ONLY");
  await verifyFixture(page, a);
  const request = await boundBody(page, grade);
  const [first, second] = await Promise.all([1, 2].map(() => call(page, "/api/kaoyan/actions/vocab-grade", "POST", request)));
  assert.deepEqual([first.body.outcome, second.body.outcome].sort(), ["already_processed", "written"], first.text + second.text);
  model = (await call(page, "/api/kaoyan/model")).body;
  await session.close();

  session = await box.launch(userData, env);
  ({ page } = session);
  await waitForShell(page);
  const reopened = (await call(page, "/api/kaoyan/model")).body;
  assert.equal(reopened.input_hash, model.input_hash);
  assert.equal(reopened.binding.writable, false, "重启后默认只读");
  await session.close();
  const log = await readFile(path.join(a, "data/vocab/review_log.csv"), "utf8");
  assert.equal(log.split("wo08").length, 2);
  assert.deepEqual(await fileDigests(b), beforeB);
});
