import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { after, test } from "node:test";
import { launchDesktopSession, packagedApp } from "../../scripts/desktop-session.mjs";
import { textPdf } from "../../scripts/pdf-text-fixture.mjs";
import { realTmpdir } from "../../scripts/test-helpers.mjs";

const base = await mkdtemp(path.join(realTmpdir(), "workbench-desktop-backup-"));
const sessions = [];
after(async () => {
  for (const session of sessions) await session.close();
  await rm(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

async function makeDir(name) {
  const dir = path.join(base, name);
  await mkdir(dir, { recursive: true });
  return dir;
}

async function launch(userDataDir, env) {
  const session = await launchDesktopSession({ userDataDir, env });
  sessions.push(session);
  return session;
}

async function configured(name) {
  const userData = await makeDir(name + "-user");
  const data = await makeDir(name + "-data");
  await writeFile(path.join(userData, "desktop-settings.json"), JSON.stringify({ dataDir: data }));
  return { userData, data };
}

/** 依次返回每次目录选择的结果。 */
function queueDialogs(app, paths) {
  return app.evaluate(({ dialog }, queue) => {
    dialog.showOpenDialog = async () => {
      const next = queue.shift();
      return next ? { canceled: false, filePaths: [next] } : { canceled: true, filePaths: [] };
    };
  }, paths);
}

const settings = async (page) => {
  await page.locator("nav.side").waitFor({ timeout: 15000 });
  await page.evaluate(() => { window.location.hash = "#/settings"; });
  const panel = page.locator("[data-backup-settings] [data-backup-panel]");
  await panel.waitFor({ timeout: 15000 });
  await panel.getByText("备份位置和恢复记录", { exact: true }).click();
  return panel;
};

const createPage = (page, title) => page.evaluate(async (value) => {
  const response = await fetch("/api/pages", { method: "POST", body: JSON.stringify({ title: value }) });
  return response.json();
}, title);

const titleOf = (page, id) => page.evaluate(async (value) => (await (await fetch("/api/pages/" + value)).json()).title, id);

async function shot(page, name) {
  if (!process.env.WORKBENCH_SHOT_DIR) return;
  await page.locator("[data-backup-panel]").first().screenshot({ path: path.join(process.env.WORKBENCH_SHOT_DIR, name + ".png") });
}

test("设置页备份、恢复到新目录、改用后确认外部资料并重启", async () => {
  const { userData, data } = await configured("main");
  const html = path.join(await makeDir("web"), "book.html");
  await writeFile(html, "<p>网页</p>");
  const missing = path.join(base, "no-such-ledger");
  await writeFile(path.join(data, "kaoyan-config.json"), JSON.stringify({ profilePath: path.join(missing, "profile.json"), skillsRoot: missing }));
  const backups = await makeDir("main-backups");
  const target = await makeDir("main-restored");
  const inside = path.join(data, "inside");
  await mkdir(inside);

  let session = await launch(userData);
  let { page } = session;
  let panel = await settings(page);
  await panel.getByText("还没有可用的备份").waitFor();
  const note = await createPage(page, "恢复验证");
  const added = await page.evaluate(async (entry) => {
    const response = await fetch("/api/desktop/html-registry/entries", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(entry) });
    return { ok: response.ok, text: await response.text() };
  }, { kind: "file", path: html, title: "网页甲" });
  assert.ok(added.ok, added.text);
  const pdf = await page.evaluate(async (bytes) => {
    const body = new Uint8Array(bytes);
    const reserved = await (await fetch("/api/files", {
      method: "POST", body: JSON.stringify({ name: "讲义.pdf", contentType: "application/pdf", byteCount: body.length }),
    })).json();
    await fetch(reserved.uploadPath, { method: "PUT", body });
    return reserved.id;
  }, [...textPdf()]);

  await queueDialogs(session.app, [inside, backups]);
  await panel.getByRole("button", { name: "更改备份位置" }).click();
  await panel.getByRole("alert").filter({ hasText: "不能保存在数据目录里面" }).waitFor();
  await panel.getByRole("button", { name: "更改备份位置" }).click();
  await panel.locator("[data-backup-root]", { hasText: "main-backups" }).waitFor();
  await panel.getByRole("button", { name: "立即备份" }).click();
  await panel.getByText("备份完成，文件已逐个核对。").waitFor({ timeout: 20000 });
  await panel.locator("[data-backup-usable]").waitFor();
  await panel.getByText("还没有实际恢复过").waitFor();
  await panel.getByText("覆盖范围").first().click();
  await panel.locator("[data-coverage='reference']", { hasText: "考研台账" }).waitFor();
  await shot(page, "settings-light");
  await page.emulateMedia({ colorScheme: "dark" });
  await shot(page, "settings-dark");
  await page.emulateMedia({ colorScheme: "light" });

  const [name] = await readdir(backups);
  const rejected = await (async () => {
    await queueDialogs(session.app, [path.join(backups, name, "data")]);
    return page.evaluate(() => window.workbenchDesktop.pickDataDir());
  })();
  assert.equal(rejected.status, "rejected");
  assert.match(rejected.message, /备份内的数据/);

  await queueDialogs(session.app, [data, target]);
  const restore = panel.getByRole("button", { name: "恢复到新目录" }).first();
  await restore.click();
  await panel.getByRole("alert").filter({ hasText: "数据目录和备份位置之外" }).waitFor();
  await restore.click();
  await panel.locator("[data-restore-report]").waitFor({ timeout: 20000 });
  assert.equal(existsSync(path.join(target, "kaoyan-config.json")), false);
  const stored = JSON.parse(await readFile(path.join(userData, "desktop-settings.json"), "utf8"));
  assert.deepEqual(stored, { dataDir: data }, "确认前不切换");
  await panel.getByRole("button", { name: "改用恢复后的资料库" }).click();
  const htmlSection = page.locator("[data-restored-external='html']");
  await page.waitForLoadState("domcontentloaded");
  await page.waitForFunction(() => window.workbenchDesktop.getStartupState().then((state) => state.dataDir.endsWith("main-restored")));
  panel = await settings(page);
  await htmlSection.waitFor({ timeout: 15000 });
  await panel.locator("[data-last-restore]", { hasText: "最近一次实际恢复" }).waitFor();
  assert.equal(await titleOf(page, note.id), "恢复验证");
  assert.equal(await page.evaluate(async (id) => (await fetch(`/api/files/${id}/content`)).status, pdf), 200);
  await shot(page, "restored");
  await htmlSection.getByRole("button", { name: "启用原路径" }).click();
  await htmlSection.waitFor({ state: "detached" });
  assert.match(await readFile(path.join(target, "html-registry.json"), "utf8"), /网页甲/);
  await page.locator("[data-restored-external='kaoyan']").getByRole("button", { name: "不启用", exact: true }).click();
  await page.locator("[data-restored-external='kaoyan']").waitFor({ state: "detached" });
  assert.equal(existsSync(path.join(target, "kaoyan-config.json")), false);
  const edited = await createPage(page, "恢复后编辑");
  await session.close();

  session = await launch(userData);
  ({ page } = session);
  await settings(page);
  assert.equal(await titleOf(page, edited.id), "恢复后编辑");
  assert.equal(await page.locator("[data-restored-external]").count(), 0);
  await session.close();
  assert.ok(existsSync(path.join(data, "workbench.sqlite")));
  assert.ok(existsSync(path.join(data, "kaoyan-config.json")));
});

test("有改动时自动生成每日备份，同一天不重复", async () => {
  const { userData } = await configured("daily");
  // 便携包忽略测试变量，按真实的 60 秒延迟检查。
  const delay = packagedApp ? 60_000 : 1500;
  const env = { WORKBENCH_TEST_BACKUP_DELAY_MS: String(delay) };
  const daily = async () => (await readdir(path.join(userData, "backups")).catch(() => [])).filter((name) => name.includes("-daily-"));
  for (let round = 0; round < 2; round++) {
    const session = await launch(userData, env);
    await session.page.locator("nav.side").waitFor({ timeout: 15000 });
    await createPage(session.page, "第 " + round + " 次");
    const deadline = Date.now() + delay + 13500;
    while ((await daily()).length === 0 && Date.now() < deadline) await new Promise((resolve) => setTimeout(resolve, 100));
    if (round === 1) await new Promise((resolve) => setTimeout(resolve, delay + 1000));
    await session.close();
    assert.equal((await daily()).length, 1);
  }
});

test("原目录离线时可在恢复页从备份恢复并打开", async () => {
  const { userData, data } = await configured("offline");
  let session = await launch(userData);
  await session.page.locator("nav.side").waitFor({ timeout: 15000 });
  const note = await createPage(session.page, "离线前");
  assert.equal((await session.page.evaluate(() => window.workbenchDesktop.createBackup())).status, "created");
  await session.close();
  await rename(data, data + "-away");
  const target = await makeDir("offline-restored");

  session = await launch(userData);
  const { app, page } = session;
  await page.locator("[data-recovery-screen]").waitFor({ timeout: 15000 });
  await page.getByRole("button", { name: "从备份恢复", exact: true }).click();
  const panel = page.locator("[data-recovery-backup] [data-backup-panel]");
  await panel.waitFor();
  assert.equal(await panel.getByRole("button", { name: "立即备份" }).count(), 0);
  const damaged = await makeDir("not-a-backup");
  await queueDialogs(app, [damaged, target, target]);
  await panel.getByRole("button", { name: "从其他位置恢复" }).click();
  await panel.getByRole("alert").filter({ hasText: "不是工作台备份" }).waitFor();
  await panel.getByRole("button", { name: "恢复到新目录" }).click();
  await panel.locator("[data-restore-report]").waitFor({ timeout: 20000 });
  await page.setViewportSize({ width: 560, height: 800 });
  const edges = await page.locator("[data-recovery-backup]").evaluate((card) => {
    const box = card.getBoundingClientRect();
    return { left: box.left, right: document.documentElement.clientWidth - box.right };
  });
  assert.ok(edges.left >= 8 && Math.abs(edges.left - edges.right) <= 1, JSON.stringify(edges));
  await shot(page, "recovery-560");
  const opened = app.waitForEvent("window");
  await panel.getByRole("button", { name: "改用恢复后的资料库" }).click();
  const main = await opened;
  await main.locator("nav.side").waitFor({ timeout: 15000 });
  assert.equal(await titleOf(main, note.id), "离线前");
  assert.equal(JSON.parse(await readFile(path.join(userData, "desktop-settings.json"), "utf8")).dataDir, target);
});
