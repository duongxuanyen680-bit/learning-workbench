import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { collectProcessTree, launchDesktopSession, stopProcessTree } from "../../scripts/desktop-session.mjs";
import { sha256File } from "../../scripts/pack-info.mjs";
import { acceptDefaultDataDir, call, createNoteInUi, waitForShell } from "../helpers/desktop-suite.mjs";
import { until } from "../helpers/wait.mjs";
import { fileDigests } from "../helpers/files.mjs";

function assertNoBom(bytes, label) {
  assert.notEqual(bytes[0], 0xef, label + " 不应带 BOM");
}

test("桌面窗口：笔记与数据库 2 秒内镜像到 mirror/，再编辑自动更新；切目录后旧目录镜像不再变化", async () => {
  const dirA = await mkdtemp(path.join(os.tmpdir(), "workbench-mirror-desk-a-"));
  const dirB = await mkdtemp(path.join(os.tmpdir(), "workbench-mirror-desk-b-"));
  let session = null;
  try {
    session = await launchDesktopSession({ userDataDir: dirA });
    let page = session.page;
    await acceptDefaultDataDir(page);

    const noteId = await createNoteInUi(page, "镜像笔记甲", "第一版正文 MIRRORONE");
    const host = await call(page, "/api/pages", "POST", { title: "镜像库宿主", icon: null, parentId: null });
    assert.equal(host.status, 201, host.text);
    const database = await call(page, "/api/databases", "POST", { pageId: host.body.id, placement: "page" });
    assert.equal(database.status, 201, database.text);
    const dbId = database.body.id;

    const mdA = path.join(dirA, "mirror", "pages", noteId + ".md");
    const csvA = path.join(dirA, "mirror", "databases", dbId + ".csv");
    await until(async () => (await readFile(mdA, "utf8")).includes("第一版正文 MIRRORONE"), "mirror 未在 2 秒内写入笔记", 2000);
    await until(() => existsSync(csvA), "mirror 未在 2 秒内写入数据库", 2000);
    const mdBytes = await readFile(mdA);
    assertNoBom(mdBytes, "mirror md");
    assert.equal(mdBytes.toString("utf8").startsWith("# 镜像笔记甲"), true);
    assertNoBom(await readFile(csvA), "mirror csv");

    // 窗口内再次编辑正文
    await page.locator(".bn-editor").click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(" 第二版追加 MIRRORTWO");
    await until(async () => {
      const blocks = await call(page, "/api/pages/" + noteId + "/blocks");
      return blocks.status === 200 && blocks.text.includes("MIRRORTWO");
    }, "第二次编辑已保存");
    await until(async () => (await readFile(mdA, "utf8")).includes("MIRRORTWO"), "再次编辑后 mirror 未自动更新", 2000);
    assert.equal((await readFile(mdA, "utf8")).includes("MIRRORONE"), true);
    assertNoBom(await readFile(path.join(dirA, "mirror", "README.md")), "A mirror README");
    const indexA = JSON.parse(await readFile(path.join(dirA, "mirror", "index.json"), "utf8"));
    assert.ok(indexA.pages.some((entry) => entry.id === noteId && entry.path === "pages/" + noteId + ".md"), JSON.stringify(indexA));

    const manifestPathA = path.join(dirA, "mirror", ".workbench-manifest.json");
    const mdARel = "pages/" + noteId + ".md";
    const mdAHash = sha256File(mdA);
    await until(async () => {
      if (!existsSync(manifestPathA)) return false;
      const manifest = JSON.parse(await readFile(manifestPathA, "utf8"));
      return manifest.files?.[mdARel]?.sha256 === mdAHash;
    }, "A 的 mirror manifest 未提交最新正文哈希", 3000);

    // 切到目录 B
    await session.app.evaluate(({ dialog }, stub) => {
      dialog.showOpenDialog = async () => stub;
    }, { canceled: false, filePaths: [dirB] });
    await page.evaluate(() => {
      window.location.hash = "#/settings";
    });
    await page.getByRole("heading", { level: 1, name: "设置", exact: true }).waitFor({ timeout: 15000 });
    const beforeA = await fileDigests(path.join(dirA, "mirror"));
    const navigated = page.waitForEvent("framenavigated", { predicate: (frame) => frame === page.mainFrame(), timeout: 15000 });
    await page.getByText("管理目录和镜像", { exact: true }).click();
    await page.getByRole("button", { name: "更换目录", exact: true }).click();
    await navigated;
    await page.waitForLoadState("domcontentloaded");
    await waitForShell(page);
    page = session.page;

    const noteB = await createNoteInUi(page, "镜像笔记乙", "乙目录正文 MIRRORBBB");
    const mdB = path.join(dirB, "mirror", "pages", noteB + ".md");
    await until(async () => (await readFile(mdB, "utf8")).includes("MIRRORBBB"), "B 的 mirror 未写入乙目录笔记", 2000);
    assertNoBom(await readFile(mdB), "B mirror md");
    await page.waitForTimeout(1000);
    assert.deepEqual(await fileDigests(path.join(dirA, "mirror")), beforeA, "切换后 A 的 mirror 不应再变化");
    assert.equal(existsSync(path.join(dirB, "mirror", "pages", noteId + ".md")), false, "B 不应出现 A 的笔记");
  } finally {
    if (session !== null) {
      await session.close();
    }
    await rm(dirA, { recursive: true, force: true }).catch(() => undefined);
    await rm(dirB, { recursive: true, force: true }).catch(() => undefined);
  }
});

test("04 正文已保存时单独显示镜像故障，修复后解除提示，日志预览不含正文和目录", async () => {
  const { writeFile } = await import("node:fs/promises");
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "workbench-mirror-failure-"));
  const target = path.join(userDataDir, "mirror");
  const privateText = "private-note-7712";
  let session;
  try {
    await writeFile(target, "manual");
    await writeFile(path.join(userDataDir, "desktop-settings.json"), JSON.stringify({ dataDir: userDataDir }));
    session = await launchDesktopSession({ userDataDir });
    const { page } = session;
    await waitForShell(page);
    const alert = page.locator("[data-mirror-pending]");
    await alert.waitFor();
    assert.doesNotMatch(await alert.innerText(), /正文已保存/);
    const pageId = await createNoteInUi(page, "笔记", privateText);
    await until(async () => (await alert.innerText()).includes("正文已保存，镜像待更新"), "镜像失败应单独报告");
    await alert.getByRole("link").click();
    const rebuild = page.getByRole("button", { name: "重建镜像" });
    await rebuild.click();
    await page.getByText(/镜像仍待更新/).waitFor();
    assert.equal(await page.getByText(/已完成镜像检查/).count(), 0);
    assert.equal(await readFile(target, "utf8"), "manual");
    await rm(target);
    await rebuild.click();
    await alert.waitFor({ state: "detached" });
    assert.ok((await readFile(path.join(target, "pages", pageId + ".md"), "utf8")).includes(privateText));
    await page.getByText("诊断日志", { exact: true }).first().click();
    await page.getByRole("button", { name: "预览日志" }).click();
    const panel = page.locator("[data-diagnostics]");
    const preview = await panel.locator("pre").textContent();
    assert.equal(preview.includes(userDataDir), false);
    assert.equal(preview.includes(privateText), false);
    const records = preview.trim().split("\n").map(line => JSON.parse(line)).filter(line => line.phase === "mirror");
    assert.equal(records[0].status, "pending");
    assert.equal(records.at(-1).status, "recovered");
    assert.equal(records.at(-1).operationId, records[0].operationId);
    const href = await panel.locator("a[download]").getAttribute("href");
    assert.equal(decodeURIComponent(href.slice(href.indexOf(",") + 1)), preview);
  } finally {
    await session?.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});

test("06 快速关窗、重载和强制终止后重开，已确认的正文和待恢复的草稿分开处理", { timeout: 95000 }, async () => {
  const { writeFile } = await import("node:fs/promises");
  const userDataDir = await mkdtemp(path.join(os.tmpdir(), "workbench-editor-save-"));
  const otherDir = await mkdtemp(path.join(os.tmpdir(), "workbench-editor-other-"));
  let session;
  let id;
  async function open() {
    session = await launchDesktopSession({ userDataDir });
    const { page } = session;
    await waitForShell(page);
    if (!id) {
      // A rejected navigation must not unregister the still-visible editor before close.
      await session.app.evaluate(({ BrowserWindow }) => {
        BrowserWindow.getAllWindows()[0].webContents.once("did-start-navigation", (event) => {
          process.stdout.write("WO06_NAV " + event.url + "\n");
        });
      });
      await page.evaluate(() => { location.assign("https://example.com/"); });
      await until(() => session.stdoutLines.includes("WO06_NAV https://example.com/"), "已拦截外部跳转");
      assert.equal(await page.evaluate(() => location.origin), "workbench://app");
      const created = await call(page, "/api/pages", "POST", { title: "退出前" });
      assert.equal(created.status, 201, created.text);
      id = created.body.id;
    }
    await page.evaluate((key) => { location.hash = "#/library/" + key; }, id);
    return page;
  }
  async function type(page, text) {
    await page.locator(".bn-editor").click();
    await page.keyboard.press("Control+End");
    await page.keyboard.type(text);
  }
  // Playwright disposes the app handle on disconnect. Keep the child before triggering exit.
  async function waitForExit(launcher) {
    await until(() => launcher.exitCode !== null || launcher.signalCode !== null, "桌面进程应退出");
    session = undefined;
  }
  try {
    await writeFile(path.join(userDataDir, "desktop-settings.json"), JSON.stringify({ dataDir: userDataDir }));
    let page = await open();
    for (const delay of [100, 800]) {
      const text = "末字" + delay;
      await type(page, text);
      await page.waitForTimeout(delay);
      if (delay === 800) await page.getByLabel("页面标题").fill("未失焦的标题");
      const launcher = session.app.process();
      await session.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
      await waitForExit(launcher);
      page = await open();
      await page.locator(".bn-editor").filter({ hasText: text }).waitFor();
    }
    assert.equal(await page.getByLabel("页面标题").inputValue(), "未失焦的标题");
    await type(page, "快捷键末字");
    const reloaded = page.waitForEvent("load");
    await page.keyboard.press("F5");
    await reloaded;
    await page.locator(".bn-editor").filter({ hasText: "快捷键末字" }).waitFor();
    await type(page, "刷新末字");
    const loaded = page.waitForEvent("load");
    await session.app.evaluate(({ Menu }) => Menu.getApplicationMenu().items.find((item) => item.label === "视图").submenu.items[0].click());
    await loaded;
    await page.locator(".bn-editor").filter({ hasText: "刷新末字" }).waitFor();
    await page.evaluate(() => {
      const original = window.fetch;
      window.fetch = (url, init) => init?.method === "PUT" && String(url).endsWith("/blocks")
        ? Promise.resolve(new Response("{}", { status: 503 })) : original(url, init);
    });
    await type(page, "异常退出末字");
    await session.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].close());
    await page.getByRole("button", { name: "重试保存", exact: true }).waitFor();
    await page.getByText(/已保留本地草稿/).waitFor();
    assert.equal(await page.evaluate(() => document.body.inert), false);
    await session.app.evaluate(({ dialog }, dir) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [dir] });
    }, otherDir);
    const attempted = await page.evaluate(() => window.workbenchDesktop.pickDataDir());
    assert.equal(attempted.status, "rejected");
    assert.match(attempted.message, /未保存/);
    assert.equal(existsSync(path.join(otherDir, ".workbench.lock")), false);
    assert.equal(await page.evaluate(() => document.body.inert), false);
    const electronPid = await session.app.evaluate(() => process.pid);
    const launcher = session.app.process();
    if (process.platform === "win32") {
      // Playwright launches via cmd.exe on Windows. Killing only cmd leaves the profile locked.
      await stopProcessTree(launcher, () => collectProcessTree(launcher.pid));
    } else {
      launcher.kill("SIGKILL");
    }
    await waitForExit(launcher);
    assert.throws(() => process.kill(electronPid, 0), { code: "ESRCH" });
    page = await open();
    await page.getByText(/最近写入时间/).waitFor();
    const persisted = await call(page, "/api/pages/" + id + "/blocks");
    assert.match(persisted.text, /刷新末字/);
    assert.doesNotMatch(persisted.text, /异常退出末字/);
    await page.getByRole("button", { name: "恢复草稿" }).click();
    await page.getByText("已保存", { exact: true }).waitFor();
    assert.match((await call(page, "/api/pages/" + id + "/blocks")).text, /异常退出末字/);
  } finally {
    if (session) {
      await session.page.getByText("保留草稿并允许离开").click({ timeout: 500 }).catch(() => undefined);
      await session.close();
    }
    await rm(otherDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
    await rm(userDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 150 });
  }
});
