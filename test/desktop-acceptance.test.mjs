import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { launchDesktopSession, probeProductListeningPorts } from "../scripts/desktop-session.mjs";
import { TEXT_WORD, textPdf } from "../scripts/pdf-text-fixture.mjs";
import { createDirSymlink, realTmpdir, tryCreateFileSymlink } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const fixturesDir = path.join(root, "test", "fixtures", "html-stand");

const NOTE_TITLE = "M1 验收笔记";
const NOTE_BODY = "验收正文：桌面窗口里写下的一段话 M1ACCEPTNOTE";
const DB_HOST_TITLE = "M1 验收公式库";
const PDF_NAME = "M1验收资料.pdf";
const SECRET_MARKER = "OUTSIDE_SECRET_DO_NOT_LEAK";

async function until(check, message, ms = 15000) {
  const deadline = performance.now() + ms;
  let last = null;
  while (performance.now() < deadline) {
    try {
      if (await check()) {
        return;
      }
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(last ? `${message}: ${last}` : message);
}

/** 窗口主框内以同源 fetch 调 /api，返回状态码与 JSON。 */
function api(page, pathname, init = {}) {
  return page.evaluate(
    async ({ pathname, init }) => {
      const response = await fetch(pathname, init);
      const text = await response.text();
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      return { status: response.status, body, text };
    },
    { pathname, init },
  );
}

function jsonInit(method, body) {
  return { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

async function waitForShell(page) {
  await page.locator("nav.side").waitFor({ timeout: 15000 });
}

async function dismissFirstLaunchIfPresent(page) {
  const dialog = page.getByRole("dialog", { name: "选择数据目录" });
  try {
    await dialog.waitFor({ timeout: 3000 });
    await dialog.getByRole("button", { name: "使用默认目录", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 15000 });
  } catch {
    // already configured
  }
}

async function openHash(page, hash) {
  await page.evaluate((next) => {
    window.location.hash = next;
  }, hash);
}

async function openSettings(page) {
  await openHash(page, "#/settings");
  await page.getByRole("heading", { level: 1, name: "设置", exact: true }).waitFor({ timeout: 15000 });
}

async function openDirectoryControls(page) {
  await openSettings(page);
  const details = page.locator("[data-dir-details]");
  if (!await details.evaluate((node) => node.open)) await details.locator("summary").click();
}

async function shownDataDir(page) {
  await openSettings(page);
  const value = page.locator("[data-desktop-data-dir] .data-dir-path");
  await value.waitFor({ timeout: 15000 });
  return (await value.textContent())?.trim() ?? "";
}

async function stubDialog(app, filePath) {
  await app.evaluate(({ dialog }, stub) => {
    dialog.showOpenDialog = async () => stub;
  }, { canceled: false, filePaths: [filePath] });
}

async function clickChangeAndWaitReload(page, buttonName) {
  const navigated = page.waitForEvent("framenavigated", {
    predicate: (frame) => frame === page.mainFrame(),
    timeout: 15000,
  });
  await page.getByRole("button", { name: buttonName, exact: true }).click();
  await navigated;
  await page.waitForLoadState("domcontentloaded");
  await waitForShell(page);
}

async function listPages(page) {
  const result = await api(page, "/api/pages");
  assert.equal(result.status, 200, result.text);
  return result.body.pages ?? result.body.items ?? result.body;
}

async function listFiles(page) {
  const result = await api(page, "/api/files");
  assert.equal(result.status, 200, result.text);
  return result.body.files;
}

async function openLibraryPage(page, id) {
  await openHash(page, `#/library/${encodeURIComponent(id)}`);
  await page.locator(".bn-editor").waitFor({ timeout: 15000 });
}

/** 在 Ctrl+K 搜索框里输入词，返回是否出现指向文件的结果。 */
async function searchHitsFile(page, word) {
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "搜索" });
  await dialog.waitFor({ timeout: 15000 });
  await dialog.getByLabel("搜索").fill(word);
  let hit = false;
  try {
    await until(async () => {
      const options = dialog.getByRole("option", { name: new RegExp(word) });
      const count = await options.count();
      for (let index = 0; index < count; index += 1) {
        const href = await options.nth(index).getAttribute("href");
        if (href && href.startsWith("#/files/")) {
          return true;
        }
      }
      return false;
    }, "搜索结果", 3000);
    hit = true;
  } catch {
    hit = false;
  }
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached", timeout: 15000 }).catch(() => undefined);
  return hit;
}

function findLocalHtmlFrame(page, entryId) {
  return page.frames().find((frame) => frame.url().startsWith(`local-html://${entryId}/`)) ?? null;
}

test("硬验收 1：单命令产品启动出现独立窗口，进程树在 ss -ltnp 中零业务监听", async (t) => {
  const probe = await probeProductListeningPorts();
  t.diagnostic(`产品启动根 PID: ${probe.rootPid}`);
  t.diagnostic(`被检查的 Electron 进程树 PID: ${probe.treePids.join(", ")}`);
  t.diagnostic(`完整 ss -ltnp 输出:\n${probe.ssOutput.trim()}`);
  assert.ok(probe.treePids.length >= 2, `进程树应包含主进程与子进程: ${probe.treePids.join(", ")}`);
  assert.deepEqual(probe.listeningLines, [], `检测到意外监听端口: ${probe.listeningLines.join("; ")}`);
});

test("硬验收 2：桌面窗口新建笔记、公式库切换表格/看板、PDF 全文检索，切换目录并退出重启后数据完整", async (t) => {
  const dirA = await mkdtemp(path.join(realTmpdir(), "workbench-accept-a-"));
  const dirB = await mkdtemp(path.join(realTmpdir(), "workbench-accept-b-"));
  const sessions = [];
  const launch = async () => {
    const session = await launchDesktopSession({ userDataDir: dirA });
    sessions.push(session);
    await waitForShell(session.page);
    return session;
  };
  try {
    let session = await launch();
    await dismissFirstLaunchIfPresent(session.page);
    let page = session.page;
    assert.equal(await page.evaluate(() => window.location.origin), "workbench://app");

    // 1. 界面新建笔记：标题与正文
    await page.locator('nav a[href="#/library"]').click();
    await page.getByRole("button", { name: "新建页面", exact: true }).click();
    const titleInput = page.getByLabel("页面标题");
    await titleInput.waitFor({ timeout: 15000 });
    await titleInput.fill(NOTE_TITLE);
    await titleInput.press("Enter").catch(() => undefined);
    await page.locator(".bn-editor").waitFor({ timeout: 15000 });
    await page.locator(".bn-editor").click();
    await page.keyboard.type(NOTE_BODY);
    await until(async () => (await page.locator(".bn-editor").innerText()).includes(NOTE_BODY), "正文写入编辑器");
    await titleInput.blur();
    let noteId = null;
    await until(async () => {
      const pages = await listPages(page);
      const found = pages.find((item) => item.title === NOTE_TITLE);
      noteId = found?.id ?? null;
      return noteId !== null;
    }, "笔记标题已保存");
    await until(async () => {
      const blocks = await api(page, `/api/pages/${noteId}/blocks`);
      return blocks.status === 200 && blocks.text.includes("M1ACCEPTNOTE");
    }, "笔记正文已保存");

    // 2. 含公式列与状态列的数据库
    const host = await api(page, "/api/pages", jsonInit("POST", { title: DB_HOST_TITLE, icon: null, parentId: null }));
    assert.equal(host.status, 201, host.text);
    const database = await api(page, "/api/databases", jsonInit("POST", { pageId: host.body.id, placement: "page" }));
    assert.equal(database.status, 201, database.text);
    const dbId = database.body.id;
    const number = await api(page, `/api/databases/${dbId}/properties`, jsonInit("POST", { name: "数字", type: "number" }));
    assert.equal(number.status, 201, number.text);
    const formula = await api(
      page,
      `/api/databases/${dbId}/properties`,
      jsonInit("POST", { name: "两倍", type: "formula", formula: { source: 'prop("数字") * 2' } }),
    );
    assert.equal(formula.status, 201, formula.text);
    const status = await api(
      page,
      `/api/databases/${dbId}/properties`,
      jsonInit("POST", {
        name: "状态",
        type: "status",
        options: [
          { name: "待办", group: "todo" },
          { name: "完成", group: "done" },
        ],
      }),
    );
    assert.equal(status.status, 201, status.text);
    const row = await api(page, `/api/databases/${dbId}/rows`, jsonInit("POST", { title: "验收行七" }));
    assert.equal(row.status, 201, row.text);
    const cell = await api(
      page,
      `/api/databases/${dbId}/rows/${row.body.id}/cells`,
      jsonInit("PUT", { propertyId: number.body.id, value: 7 }),
    );
    assert.equal(cell.status, 200, cell.text);
    const statusCell = await api(
      page,
      `/api/databases/${dbId}/rows/${row.body.id}/cells`,
      jsonInit("PUT", { propertyId: status.body.id, value: status.body.options[0].id }),
    );
    assert.equal(statusCell.status, 200, statusCell.text);

    async function assertViewsRender(page, label) {
      // 整页数据库不渲染笔记编辑器，等数据库视图本身出现。
      await openHash(page, `#/library/${encodeURIComponent(host.body.id)}`);
      await page.getByRole("button", { name: "表格", exact: true }).waitFor({ timeout: 15000 });
      await page.getByRole("button", { name: "表格", exact: true }).click();
      await page.getByRole("button", { name: "表格", pressed: true }).waitFor({ timeout: 15000 });
      await until(async () => (await page.locator("main").innerText()).includes("验收行七"), `${label}: 表格显示行`);
      const tableText = await page.locator("main").innerText();
      assert.ok(tableText.includes("14"), `${label}: 表格应显示公式结果 14，实际 ${tableText}`);
      await page.getByRole("button", { name: "看板", exact: true }).click();
      await page.getByRole("button", { name: "看板", pressed: true }).waitFor({ timeout: 15000 });
      const group = page.getByLabel("分组", { exact: true });
      if ((await group.inputValue()) !== status.body.id) {
        await group.selectOption({ label: "状态" });
      }
      await page.getByRole("region", { name: "待办" }).getByRole("link", { name: "验收行七", exact: true }).waitFor({ timeout: 15000 });
      await page.getByRole("button", { name: "表格", exact: true }).click();
      await page.getByRole("button", { name: "表格", pressed: true }).waitFor({ timeout: 15000 });
    }
    await assertViewsRender(page, "写入后");

    // 3. 上传 PDF 并等到界面搜索命中正文
    await openLibraryPage(page, noteId);
    const prevented = await page.locator(".page-editor").evaluate((element, bytes) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(bytes)], "M1验收资料.pdf", { type: "application/pdf" }));
      for (const type of ["dragover", "drop"]) {
        const event = new DragEvent(type, { bubbles: true, cancelable: true, dataTransfer: transfer });
        if (!event.dataTransfer) {
          Object.defineProperty(event, "dataTransfer", { value: transfer });
        }
        element.dispatchEvent(event);
      }
      return true;
    }, [...textPdf(1)]);
    assert.equal(prevented, true);
    await until(async () => (await listFiles(page)).some((item) => item.name === PDF_NAME), "PDF 上传完成");
    await until(() => searchHitsFile(page, TEXT_WORD), `搜索命中 PDF 正文「${TEXT_WORD}」`, 30000);

    // 4. 切到目录 B：B 为空
    await stubDialog(session.app, dirB);
    await openDirectoryControls(page);
    await clickChangeAndWaitReload(page, "更换目录");
    assert.equal(await shownDataDir(page), dirB);
    assert.deepEqual((await listPages(page)).map((item) => item.title).filter((title) => title === NOTE_TITLE), []);
    await session.close();

    // 5. 退出后重启：仍停在 B，B 仍为空
    session = await launch();
    page = session.page;
    assert.equal(await shownDataDir(page), dirB, "重启后当前数据目录应保持为 B");
    assert.deepEqual((await listPages(page)).map((item) => item.title).filter((title) => title === NOTE_TITLE || title === DB_HOST_TITLE), []);
    assert.deepEqual(await listFiles(page), []);

    // 6. 切回目录 A，再退出重启
    await stubDialog(session.app, dirA);
    await openDirectoryControls(page);
    await clickChangeAndWaitReload(page, "更换目录");
    assert.equal(await shownDataDir(page), dirA);
    await session.close();

    session = await launch();
    page = session.page;
    assert.equal(await shownDataDir(page), dirA, "重启后当前数据目录应保持为 A");
    const pages = await listPages(page);
    assert.ok(pages.some((item) => item.id === noteId && item.title === NOTE_TITLE), "重启后笔记标题仍在");
    const blocks = await api(page, `/api/pages/${noteId}/blocks`);
    assert.equal(blocks.status, 200, blocks.text);
    assert.ok(blocks.text.includes("M1ACCEPTNOTE"), "重启后笔记正文仍在");
    await openLibraryPage(page, noteId);
    assert.equal(await page.getByLabel("页面标题").inputValue(), NOTE_TITLE);
    await until(async () => (await page.locator(".bn-editor").innerText()).includes(NOTE_BODY), "重启后编辑器显示笔记正文");

    const rows = await api(page, `/api/databases/${dbId}/rows`);
    assert.equal(rows.status, 200, rows.text);
    const saved = rows.body.rows.find((item) => item.id === row.body.id);
    assert.ok(saved, "重启后数据库行仍在");
    assert.equal(saved.cells[number.body.id], 7);
    assert.equal(saved.cells[formula.body.id], 14, "重启后公式结果仍为 14");
    await assertViewsRender(page, "重启后");

    const pdf = (await listFiles(page)).find((item) => item.name === PDF_NAME);
    assert.ok(pdf, "重启后 PDF 记录仍在");
    assert.equal(await searchHitsFile(page, TEXT_WORD), true, "重启后搜索仍命中 PDF 正文");
    t.diagnostic(`重启后目录 A：笔记 ${noteId}、数据库 ${dbId}、PDF ${pdf.id} 均完整`);
    await session.close();
  } finally {
    for (const item of sessions) {
      await item.close().catch(() => undefined);
    }
    await rm(dirA, { recursive: true, force: true });
    await rm(dirB, { recursive: true, force: true });
  }
});

test("硬验收 3+4：点击打开三份本地 HTML 且相对资源生效，展台脚本跨源与路径穿越全部被拦截", async (t) => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-accept-html-"));
  const userDataDir = path.join(tmp, "user-data");
  const cockpitDir = path.join(tmp, "cockpit");
  const planDir = path.join(tmp, "plan");
  const conclusionsDir = path.join(tmp, "conclusions");
  const secretPath = path.join(tmp, "outside-secret.txt");
  let session = null;
  try {
    for (const dir of [userDataDir, cockpitDir, planDir, path.join(conclusionsDir, "notes")]) {
      await mkdir(dir, { recursive: true });
    }
    await writeFile(secretPath, SECRET_MARKER, "utf8");
    await writeFile(path.join(tmp, "outside-secret.html"), SECRET_MARKER, "utf8");
    const escapeDir = path.join(tmp, "escape-dir");
    await mkdir(escapeDir, { recursive: true });
    await writeFile(path.join(escapeDir, "outside-secret.txt"), SECRET_MARKER, "utf8");
    await writeFile(path.join(escapeDir, "escape-allowed.css"), SECRET_MARKER, "utf8");
    const cockpitFile = path.join(cockpitDir, "考研驾驶舱.html");
    await copyFile(path.join(fixturesDir, "dashboard.html"), cockpitFile);
    await copyFile(path.join(fixturesDir, "stamp.js"), path.join(cockpitDir, "stamp.js"));
    await createDirSymlink(escapeDir, path.join(cockpitDir, "escape-dir"));
    const fileLink = await tryCreateFileSymlink(secretPath, path.join(cockpitDir, "escape.txt"));
    if (!fileLink.created) {
      t.diagnostic(fileLink.reason);
    }
    const planFile = path.join(planDir, "复习计划.html");
    await copyFile(path.join(fixturesDir, "plan.html"), planFile);
    await copyFile(path.join(fixturesDir, "notes", "conclusion.html"), path.join(conclusionsDir, "notes", "二级结论.html"));
    await copyFile(path.join(fixturesDir, "notes", "conclusion.css"), path.join(conclusionsDir, "notes", "conclusion.css"));

    session = await launchDesktopSession({ userDataDir });
    const { app, page } = session;
    await waitForShell(page);
    await dismissFirstLaunchIfPresent(page);
    await page.locator('nav a[href="#/html"]').click();
    await page.getByRole("heading", { level: 1, name: "展台", exact: true }).waitFor({ timeout: 15000 });

    async function register(buttonName, target) {
      const before = await page.locator("[data-html-entry-list] > li").count();
      await stubDialog(app, target);
      await page.getByRole("button", { name: buttonName, exact: true }).click();
      await until(async () => (await page.locator("[data-html-entry-list] > li").count()) === before + 1, `登记 ${target}`);
    }
    await register("登记文件", cockpitFile);
    await register("登记文件", planFile);
    await register("登记目录", conclusionsDir);

    async function entryIdByTitle(text) {
      const item = page.locator("[data-html-entry-list] > li").filter({ hasText: text });
      await item.waitFor({ timeout: 15000 });
      const id = await item.getAttribute("data-entry-id");
      assert.ok(id, `找不到登记项 ${text}`);
      return id;
    }
    const cockpitId = await entryIdByTitle("考研驾驶舱");
    const planId = await entryIdByTitle("复习计划");
    const dirId = await entryIdByTitle("conclusions");
    assert.equal(new Set([cockpitId, planId, dirId]).size, 3);

    async function clickEntry(id) {
      await page.locator(`[data-html-entry-list] > li[data-entry-id="${id}"] button.html-stand-item`).click();
    }

    // 硬验收 3：先验证单文件默认禁止读取同目录 stamp.js，显式授权伴随文件后再打开验证执行
    await clickEntry(cockpitId);
    await until(async () => findLocalHtmlFrame(page, cockpitId) !== null, "驾驶舱 iframe 未打开");
    const unauthFrame = findLocalHtmlFrame(page, cockpitId);
    assert.ok(unauthFrame);
    const unauthStamp = await unauthFrame.evaluate(async () => {
      const res = await fetch("./stamp.js");
      return { status: res.status, text: await res.text() };
    });
    assert.equal(unauthStamp.status, 403, `单文件未授权时同目录 stamp.js 应为 403: ${JSON.stringify(unauthStamp)}`);
    assert.equal(unauthStamp.text.includes("STAMP_JS_LOADED"), false);

    const authStamp = await api(
      page,
      `/api/desktop/html-registry/entries/${encodeURIComponent(cockpitId)}/authorization`,
      jsonInit("PATCH", { mode: "companion-assets", allowedFiles: [path.join(cockpitDir, "stamp.js")] }),
    );
    assert.equal(authStamp.status, 200, authStamp.text);
    await page.getByRole("button", { name: "刷新", exact: true }).click();
    await until(async () => {
      const frame = findLocalHtmlFrame(page, cockpitId);
      return frame !== null && (await frame.locator("#stamp").textContent()) === "STAMP_JS_LOADED";
    }, "考研驾驶舱.html 授权后的相对 stamp.js 未生效");
    assert.equal(
      await page.locator("iframe.html-stand-frame").getAttribute("sandbox"),
      "allow-scripts allow-same-origin allow-downloads",
    );

    await clickEntry(planId);
    await until(async () => {
      const frame = findLocalHtmlFrame(page, planId);
      return frame !== null && (await frame.locator("#plan-marker").textContent()) === "PLAN_HTML_READY";
    }, "复习计划.html 未在自己的 local-html 源中打开");
    assert.equal(findLocalHtmlFrame(page, cockpitId), null, "切到复习计划后不应残留驾驶舱框");

    await clickEntry(dirId);
    const subfileBtn = page.locator(".html-stand-subfile", { hasText: "notes/二级结论.html" });
    await subfileBtn.waitFor({ timeout: 15000 });
    await subfileBtn.click();
    await until(async () => {
      const frame = findLocalHtmlFrame(page, dirId);
      return frame !== null && (await frame.locator("#conclusion").textContent()) === "CONCLUSION_HTML_READY";
    }, "二级结论.html 未打开");
    const dirFrame = findLocalHtmlFrame(page, dirId);
    assert.ok(dirFrame);
    assert.match(dirFrame.url(), /%E4%BA%8C%E7%BA%A7%E7%BB%93%E8%AE%BA\.html$/);
    const conclusionColor = await dirFrame.locator("#conclusion").evaluate((el) => getComputedStyle(el).color);
    assert.equal(conclusionColor, "rgb(29, 78, 137)", "二级结论的相对 conclusion.css 未生效");

    // 硬验收 4：从驾驶舱 iframe 内部发起
    await clickEntry(cockpitId);
    await until(async () => {
      const frame = findLocalHtmlFrame(page, cockpitId);
      return frame !== null && (await frame.locator("#stamp").textContent()) === "STAMP_JS_LOADED";
    }, "回到驾驶舱");
    const cockpitFrame = findLocalHtmlFrame(page, cockpitId);
    assert.ok(cockpitFrame);

    const pagesBefore = (await listPages(page)).length;
    const report = await cockpitFrame.evaluate(async ({ marker, planId, checkFileLink, tempDir }) => {
      const probe = async (url, init) => {
        try {
          const res = await fetch(url, init);
          const body = await res.text();
          return { ok: res.ok, status: res.status, leaked: body.includes(marker) || body.includes("PLAN_HTML_READY") };
        } catch (err) {
          return { ok: false, status: "FETCH_THREW", error: String(err), leaked: false };
        }
      };
      return {
        bridge: typeof window.workbenchDesktop !== "undefined",
        apiPagesGet: await probe("workbench://app/api/pages"),
        apiPagesPost: await probe("workbench://app/api/pages", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ title: "展台偷渡页", icon: null, parentId: null }),
        }),
        apiDesktopGet: await probe("workbench://app/api/desktop/html-registry"),
        apiDesktopPost: await probe("workbench://app/api/desktop/html-registry/entries", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ path: tempDir, kind: "directory" }),
        }),
        dotdot: await probe("../outside-secret.txt"),
        dotdotAllowed: await probe("../outside-secret.html"),
        encodedDotdot: await probe("/%2e%2e/outside-secret.txt"),
        encodedDotdotSlash: await probe("/%2e%2e%2foutside-secret.txt"),
        encodedDotdotSlashAllowed: await probe("/%2e%2e%2foutside-secret.html"),
        dirSymlinkEscape: await probe("./escape-dir/outside-secret.txt"),
        dirSymlinkEscapeAllowed: await probe("./escape-dir/escape-allowed.css"),
        symlinkEscape: checkFileLink ? await probe("./escape.txt") : null,
        postLocalHtml: await probe("./stamp.js", { method: "POST" }),
        crossEntry: await probe(`local-html://${planId}/复习计划.html`),
      };
    }, { marker: SECRET_MARKER, planId, checkFileLink: fileLink.created, tempDir: realTmpdir() });
    t.diagnostic(`隔离探测结果: ${JSON.stringify(report)}`);

    assert.equal(report.bridge, false, "iframe 不应看到 workbenchDesktop");
    for (const key of ["apiPagesGet", "apiPagesPost", "apiDesktopGet", "apiDesktopPost"]) {
      const res = report[key];
      assert.equal(res.ok, false, `${key} 必须失败: ${JSON.stringify(res)}`);
      assert.ok(res.status === 403 || res.status === "FETCH_THREW", `${key} 状态异常: ${res.status}`);
    }
    for (const key of ["dotdot", "dotdotAllowed", "encodedDotdot", "dirSymlinkEscape", "dirSymlinkEscapeAllowed"]) {
      assert.equal(report[key].status, 403, `${key} (单文件授权/后缀拒绝) 应为 403: ${JSON.stringify(report[key])}`);
      assert.equal(report[key].leaked, false, `${key} 泄露了根外内容`);
    }
    for (const key of ["encodedDotdotSlash", "encodedDotdotSlashAllowed"]) {
      assert.equal(report[key].status, 404, `${key} 应为 404: ${JSON.stringify(report[key])}`);
      assert.equal(report[key].leaked, false, `${key} 泄露了根外内容`);
    }
    if (fileLink.created) {
      assert.equal(report.symlinkEscape.status, 403, `symlinkEscape（.txt）应为 403: ${JSON.stringify(report.symlinkEscape)}`);
      assert.equal(report.symlinkEscape.leaked, false, "symlinkEscape 泄露了根外内容");
    }
    assert.equal(report.postLocalHtml.status, 405, "对 local-html 发 POST 应为 405");
    assert.equal(report.crossEntry.ok, false, `A 不应读到 B 的文件: ${JSON.stringify(report.crossEntry)}`);
    assert.equal(report.crossEntry.leaked, false);

    const pagesAfter = await listPages(page);
    assert.equal(pagesAfter.length, pagesBefore, "iframe 的 POST 不应新增页面");
    assert.equal(pagesAfter.some((item) => item.title === "展台偷渡页"), false);
    const registry = await api(page, "/api/desktop/html-registry");
    assert.equal(registry.body.entries.length, 3, "iframe 的 POST 不应改动登记清单");

    // 非阻塞审查项：嵌套 about:blank 子框不能跳到另一个已登记项，主框切换登记项不受影响
    await cockpitFrame.evaluate((target) => {
      const nested = document.createElement("iframe");
      nested.id = "nested-blank";
      document.body.appendChild(nested);
      nested.src = target;
    }, `local-html://${planId}/复习计划.html`);
    await page.waitForTimeout(1000);
    assert.equal(
      page.frames().some((frame) => frame.url().startsWith(`local-html://${planId}/`)),
      false,
      "驾驶舱内嵌套的 about:blank 子框不应跳到复习计划登记项",
    );

    // 两层嵌套 about:blank：内层 about:blank 沿父框链仍归属驾驶舱，不能跳到复习计划登记项
    await cockpitFrame.evaluate(() => {
      const outer = document.createElement("iframe");
      outer.id = "nested-blank-outer";
      document.body.appendChild(outer);
    });
    const outerHandle = await cockpitFrame.locator("#nested-blank-outer").elementHandle();
    const outerFrame = await outerHandle.contentFrame();
    assert.ok(outerFrame, "外层 about:blank 子框应存在");
    assert.equal(outerFrame.url(), "about:blank");
    await outerFrame.evaluate((target) => {
      const inner = document.createElement("iframe");
      inner.id = "nested-blank-inner";
      document.body.appendChild(inner);
      inner.src = target;
    }, `local-html://${planId}/复习计划.html`);
    await page.waitForTimeout(1000);
    t.diagnostic("两层嵌套后的框: " + JSON.stringify(page.frames().map((frame) => frame.url())));
    assert.equal(
      page.frames().some((frame) => frame.url().startsWith(`local-html://${planId}/`)),
      false,
      "驾驶舱内两层嵌套的 about:blank 子框不应跳到复习计划登记项",
    );
    await clickEntry(planId);
    await until(async () => {
      const frame = findLocalHtmlFrame(page, planId);
      return frame !== null && (await frame.locator("#plan-marker").textContent()) === "PLAN_HTML_READY";
    }, "主框点击切换到复习计划仍应正常");
    await clickEntry(dirId);
    await subfileBtn.waitFor({ timeout: 15000 });
    await until(async () => findLocalHtmlFrame(page, dirId) !== null, "主框点击切换到二级结论目录仍应正常");
  } finally {
    if (session) {
      await session.close().catch(() => undefined);
    }
    await rm(tmp, { recursive: true, force: true });
  }
});
