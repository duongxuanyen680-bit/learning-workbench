import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { after, before, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";

let server;
let browser;

async function until(check, message, ms = 12000) {
  const deadline = Date.now() + ms;
  let last = null;
  while (Date.now() < deadline) {
    try {
      if (await check()) {
        return;
      }
    } catch (error) {
      last = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(last ? `${message}: ${last}` : message);
}

async function api(path, options = {}) {
  const response = await fetch(`${server.origin}${path}`, {
    ...options,
    headers: { "content-type": "application/json", ...(options.headers ?? {}) },
  });
  const text = await response.text();
  let body = null;
  if (text) {
    body = JSON.parse(text);
  }
  return { status: response.status, text, body };
}

async function createPage(title) {
  const result = await api("/api/pages", {
    method: "POST",
    body: JSON.stringify({ title, icon: null, parentId: null }),
  });
  assert.equal(result.status, 201, result.text);
  return result.body;
}

async function createDatabase(pageId, placement) {
  const result = await api("/api/databases", {
    method: "POST",
    body: JSON.stringify({ pageId, placement }),
  });
  assert.equal(result.status, 201, result.text);
  return result.body;
}

async function addProperty(databaseId, input) {
  const result = await api(`/api/databases/${databaseId}/properties`, {
    method: "POST",
    body: JSON.stringify(input),
  });
  assert.equal(result.status, 201, result.text);
  return result.body;
}

async function addRow(databaseId, title) {
  const result = await api(`/api/databases/${databaseId}/rows`, {
    method: "POST",
    body: JSON.stringify({ title }),
  });
  assert.equal(result.status, 201, result.text);
  return result.body;
}

async function writeCell(databaseId, pageId, propertyId, value) {
  const result = await api(`/api/databases/${databaseId}/rows/${pageId}/cells`, {
    method: "PUT",
    body: JSON.stringify({ propertyId, value }),
  });
  assert.equal(result.status, 200, result.text);
  return result.body;
}

async function putBlocks(pageId, upserts) {
  const result = await api(`/api/pages/${pageId}/blocks`, {
    method: "PUT",
    body: JSON.stringify({ upserts, deletes: [] }),
  });
  assert.equal(result.status, 200, result.text);
  return result.body;
}

async function getBlocks(pageId) {
  const result = await api(`/api/pages/${pageId}/blocks?pageSize=50`);
  assert.equal(result.status, 200, result.text);
  return result.body.blocks;
}

async function openLibrary(page, id) {
  await page.goto(`${server.origin}/#/library/${encodeURIComponent(id)}`);
  await page.locator("main").waitFor();
}

before(async () => {
  server = await startLocalWorker();
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

test("资料列表的主按钮仍是新建页面", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await page.goto(`${server.origin}/#/library`);
    await page.getByRole("heading", { name: "资料", exact: true }).waitFor();
    const primary = page.locator("main .primary");
    assert.equal(await primary.count(), 1);
    assert.equal((await primary.innerText()).trim(), "新建页面");
    assert.equal(await page.getByRole("button", { name: "新建数据库" }).count(), 0);
  } finally {
    await page.close();
  }
});

test("空页变成数据库后能加列写格子，刷新后还在", async () => {
  const created = await createPage("整页表");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "变成数据库", exact: true }).click();
    await page.locator(".db-scroll, .note").first().waitFor();
    await page.getByRole("button", { name: "新建", exact: true }).waitFor();
    assert.equal(await page.locator(".bn-editor").count(), 0);
    assert.equal(await page.locator("main .primary").count(), 1);
    assert.equal((await page.locator("main .primary").innerText()).trim(), "新建");

    async function addColumn(name, type, options) {
      await page.getByRole("button", { name: "新列", exact: true }).click();
      const dialog = page.getByRole("dialog", { name: "新列" });
      await dialog.getByLabel("列名").fill(name);
      await dialog.getByLabel("列类型").selectOption({ label: type });
      if (options) {
        await dialog.getByLabel("选项").fill(options);
      }
      await dialog.getByRole("button", { name: "添加", exact: true }).click();
      await dialog.waitFor({ state: "detached" });
      await page.getByRole("columnheader", { name: new RegExp(name) }).waitFor();
    }

    await addColumn("文本", "文本");
    await addColumn("数字", "数字");
    await addColumn("单选", "单选", "红,蓝");
    await addColumn("日期", "日期");
    await addColumn("勾选", "复选框");
    await page.getByRole("button", { name: "新建", exact: true }).click();
    const rowLink = page.getByRole("link", { name: "无标题", exact: true });
    await rowLink.waitFor();

    await page.getByRole("button", { name: "文本 无标题" }).click();
    await page.getByLabel("文本 无标题").fill("留下");
    await page.keyboard.press("Enter");
    await until(async () => (await page.getByRole("button", { name: "文本 无标题" }).innerText()).includes("留下"), "text cell");

    await page.getByRole("button", { name: "数字 无标题" }).click();
    await page.getByLabel("数字 无标题").fill("12.5");
    await page.keyboard.press("Enter");
    await until(async () => (await page.getByRole("button", { name: "数字 无标题" }).innerText()).includes("12.5"), "number cell");

    await page.getByRole("button", { name: "单选 无标题" }).click();
    const choice = page.getByRole("dialog", { name: "单选" });
    await choice.getByRole("radio", { name: "红" }).check();
    await choice.getByRole("button", { name: "保存", exact: true }).click();
    await choice.waitFor({ state: "detached" });
    await until(async () => (await page.getByRole("button", { name: "单选 无标题" }).innerText()).includes("红"), "select cell");

    await page.getByRole("button", { name: "日期 无标题" }).click();
    await page.getByLabel("日期 无标题").fill("2026-10-24");
    await page.keyboard.press("Enter");
    await until(async () => (await page.getByRole("button", { name: "日期 无标题" }).innerText()).includes("2026-10-24"), "date cell");

    await page.getByRole("checkbox", { name: "勾选 无标题" }).check();
    await until(async () => page.getByRole("checkbox", { name: "勾选 无标题" }).isChecked(), "checkbox");

    await page.reload();
    await page.getByRole("button", { name: "文本 无标题" }).waitFor();
    assert.equal((await page.getByRole("button", { name: "文本 无标题" }).innerText()).includes("留下"), true);
    assert.equal((await page.getByRole("button", { name: "数字 无标题" }).innerText()).includes("12.5"), true);
    assert.equal((await page.getByRole("button", { name: "单选 无标题" }).innerText()).includes("红"), true);
    assert.equal((await page.getByRole("button", { name: "日期 无标题" }).innerText()).includes("2026-10-24"), true);
    assert.equal(await page.getByRole("checkbox", { name: "勾选 无标题" }).isChecked(), true);
    assert.equal(await page.locator(".bn-editor").count(), 0);
  } finally {
    await page.close();
  }
});

test("筛选和排序保存后，刷新菜单条件和行顺序还在", async () => {
  const created = await createPage("排序页");
  const database = await createDatabase(created.id, "page");
  const number = await addProperty(database.id, { name: "数字", type: "number" });
  const high = await addRow(database.id, "甲");
  const low = await addRow(database.id, "乙");
  await writeCell(database.id, high.id, number.id, 20);
  await writeCell(database.id, low.id, number.id, 3);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("link", { name: "甲", exact: true }).waitFor();
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "筛选和排序" });
    await dialog.getByRole("button", { name: "添加条件", exact: true }).click();
    await dialog.getByLabel("条件 1 操作").selectOption({ label: "大于" });
    await dialog.getByLabel("条件 1 值").fill("0");
    await dialog.getByRole("button", { name: "添加排序", exact: true }).click();
    await dialog.getByLabel("排序 1 方向").selectOption({ label: "降序" });
    await dialog.getByRole("button", { name: "排序 1 上移" }).waitFor();
    await dialog.getByRole("button", { name: "排序 1 下移" }).waitFor();
    await dialog.getByRole("button", { name: "保存", exact: true }).click();
    await dialog.waitFor({ state: "detached" });
    await until(async () => {
      const names = (await page.locator(".db-name").allTextContents()).map((item) => item.trim());
      return names[0] === "甲" && names[1] === "乙";
    }, "sorted rows");
    await page.reload();
    await page.getByRole("link", { name: "甲", exact: true }).waitFor();
    const names = (await page.locator(".db-name").allTextContents()).map((item) => item.trim());
    assert.deepEqual(names.slice(0, 2), ["甲", "乙"]);
    await page.getByRole("button", { name: "筛选", exact: true }).click();
    const again = page.getByRole("dialog", { name: "筛选和排序" });
    assert.equal(await again.getByLabel("条件 1 操作").inputValue(), "gt");
    assert.equal(await again.getByLabel("条件 1 值").inputValue(), "0");
    assert.equal(await again.getByLabel("排序 1 方向").inputValue(), "desc");
  } finally {
    await page.close();
  }
});

test("新建一行后能打开编辑器，返回表格回到原页", async () => {
  const created = await createPage("行页");
  await createDatabase(created.id, "page");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "新建", exact: true }).click();
    await page.getByRole("link", { name: "无标题", exact: true }).click();
    await page.locator(".bn-editor").waitFor();
    await page.getByRole("link", { name: "返回表格", exact: true }).click();
    await page.locator(".db-scroll").waitFor();
    assert.equal(new URL(page.url()).hash, `#/library/${created.id}`);
    assert.equal(await page.getByRole("link", { name: "无标题", exact: true }).count(), 1);
  } finally {
    await page.close();
  }
});

test("斜杠插入内联数据库，刷新后表格还在并能新建一行", async () => {
  const created = await createPage("内联页");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("/数据库");
    await page.locator(".bn-suggestion-menu, .bn-ak-menu").getByText("数据库", { exact: true }).click();
    await page.locator(".db-scroll").waitFor();
    await page.getByText("已保存", { exact: true }).waitFor();
    assert.equal(await page.locator("main .primary").count(), 0);
    await page.reload();
    await page.locator(".db-scroll").waitFor();
    await page.getByRole("button", { name: "新建", exact: true }).click();
    await page.getByRole("link", { name: "无标题", exact: true }).waitFor();
    const blocks = await getBlocks(created.id);
    assert.equal(blocks.some((block) => block.type === "databaseBlock"), true);
  } finally {
    await page.close();
  }
});

test("页面没保存时再试一次不会再建一个数据库", async () => {
  const created = await createPage("失败页");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let posts = 0;
  let puts = 0;
  await page.route("**/api/databases", async (route) => {
    if (route.request().method() === "POST") {
      posts += 1;
    }
    await route.continue();
  });
  await page.route("**/api/pages/*/blocks*", async (route) => {
    if (route.request().method() === "PUT" && puts === 0) {
      puts += 1;
      await route.fulfill({
        status: 500,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "SAVE_FAILED", message: "no" } }),
      });
      return;
    }
    await route.continue();
  });
  try {
    await openLibrary(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("/数据库");
    await page.locator(".bn-suggestion-menu, .bn-ak-menu").getByText("数据库", { exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "数据库已建，页面没保存" }).waitFor();
    assert.equal(posts, 1);
    await page.getByRole("button", { name: "再试一次", exact: true }).click();
    await page.getByText("已保存", { exact: true }).waitFor();
    assert.equal(posts, 1);
    assert.equal(await page.locator(".db-scroll").count(), 1);
    const blocks = await getBlocks(created.id);
    assert.equal(blocks.filter((block) => block.type === "databaseBlock").length, 1);
  } finally {
    await page.unroute("**/api/databases");
    await page.unroute("**/api/pages/*/blocks*");
    await page.close();
  }
});

test("已经保存的内联数据库块打开后是表格", async () => {
  const created = await createPage("已有块");
  const database = await createDatabase(created.id, "inline");
  await putBlocks(created.id, [
    {
      id: "dbblock1",
      parentBlockId: null,
      sortKey: "a0",
      type: "databaseBlock",
      props: { databaseId: database.id },
      content: null,
      baseVersion: null,
    },
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.locator(".db-scroll").waitFor();
    assert.equal(await page.getByRole("alert").filter({ hasText: "这一页有一块读不出来" }).count(), 0);
    assert.equal(await page.getByRole("button", { name: "变成数据库" }).count(), 0);
    await page.getByRole("button", { name: "新建", exact: true }).waitFor();
  } finally {
    await page.close();
  }
});

test("删除内联数据库块后行在垃圾箱，宿主页还在", async () => {
  const created = await createPage("删块页");
  const database = await createDatabase(created.id, "inline");
  const row = await addRow(database.id, "要丢掉");
  await putBlocks(created.id, [
    {
      id: "dbblock2",
      parentBlockId: null,
      sortKey: "a0",
      type: "databaseBlock",
      props: { databaseId: database.id },
      content: null,
      baseVersion: null,
    },
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("link", { name: "要丢掉", exact: true }).waitFor();
    await page.locator(".db-embed").hover();
    await page.getByRole("button", { name: "打开菜单" }).click();
    await page.getByRole("menuitem", { name: "删除", exact: true }).click();
    await until(async () => {
      const blocks = await getBlocks(created.id);
      return blocks.every((block) => block.type !== "databaseBlock");
    }, "block removed");
    const trash = await api("/api/trash?pageSize=50");
    assert.equal(trash.status, 200, trash.text);
    assert.equal(trash.body.pages.some((item) => item.id === row.id), true);
    assert.equal(trash.body.pages.some((item) => item.id === created.id), false);
    const host = await api(`/api/pages/${created.id}`);
    assert.equal(host.status, 200, host.text);
    await page.reload();
    await page.getByLabel("页面标题").waitFor();
    assert.equal(await page.locator(".db-scroll").count(), 0);
  } finally {
    await page.close();
  }
});

test("筛选藏起的行，删掉内联数据库块后也在垃圾箱", async () => {
  const created = await createPage("筛选删块");
  const database = await createDatabase(created.id, "inline");
  const number = await addProperty(database.id, { name: "数字", type: "number" });
  const shown = await addRow(database.id, "看得到");
  const hidden = await addRow(database.id, "看不到");
  await writeCell(database.id, shown.id, number.id, 5);
  await writeCell(database.id, hidden.id, number.id, 1);
  const saved = await api(`/api/databases/${database.id}/view`, {
    method: "PUT",
    body: JSON.stringify({ filters: [{ propertyId: number.id, operator: "gt", value: 3 }], sorts: [] }),
  });
  assert.equal(saved.status, 200, saved.text);
  await putBlocks(created.id, [
    {
      id: "dbblock3",
      parentBlockId: null,
      sortKey: "a0",
      type: "databaseBlock",
      props: { databaseId: database.id },
      content: null,
      baseVersion: null,
    },
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("link", { name: "看得到", exact: true }).waitFor();
    assert.equal(await page.getByRole("link", { name: "看不到", exact: true }).count(), 0);
    await page.locator(".db-embed").hover();
    await page.getByRole("button", { name: "打开菜单" }).click();
    await page.getByRole("menuitem", { name: "删除", exact: true }).click();
    await until(async () => {
      const blocks = await getBlocks(created.id);
      return blocks.every((block) => block.type !== "databaseBlock");
    }, "filtered block removed");
    const trash = await api("/api/trash?pageSize=50");
    assert.equal(trash.status, 200, trash.text);
    assert.equal(trash.body.pages.some((item) => item.id === shown.id), true);
    assert.equal(trash.body.pages.some((item) => item.id === hidden.id), true);
    assert.equal(trash.body.pages.some((item) => item.id === created.id), false);
  } finally {
    await page.close();
  }
});

test("一千行滚动时页面上的行不超过 40，单帧间隔不超过 100 毫秒", { timeout: 180000 }, async () => {
  const created = await createPage("千行");
  const database = await createDatabase(created.id, "page");
  for (let index = 1; index <= 1000; index += 1) {
    await addRow(database.id, `行 ${String(index).padStart(4, "0")}`);
  }
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.locator(".db-scroll").getByRole("link", { name: /^行 \d{4}$/ }).first().waitFor();
    const stats = await page.evaluate(async () => {
      const scroller = document.querySelector(".db-scroll");
      if (!(scroller instanceof HTMLElement)) {
        return { error: "no scroller", maxGap: 0, samples: 0, domRows: 0, rowCount: "" };
      }
      const frames = [];
      let running = true;
      const tick = (now) => {
        frames.push(now);
        if (running) {
          requestAnimationFrame(tick);
        }
      };
      requestAnimationFrame(tick);
      const deadline = performance.now() + 30000;
      while (scroller.dataset.rowCount !== "1000" && performance.now() < deadline) {
        scroller.scrollTop = scroller.scrollHeight;
        await new Promise((resolve) => {
          requestAnimationFrame(() => resolve());
        });
      }
      for (let step = 0; step < 12; step += 1) {
        scroller.scrollTop = step % 2 === 0 ? 0 : scroller.scrollHeight;
        await new Promise((resolve) => {
          requestAnimationFrame(() => resolve());
        });
      }
      running = false;
      let maxGap = 0;
      for (let index = 1; index < frames.length; index += 1) {
        maxGap = Math.max(maxGap, frames[index] - frames[index - 1]);
      }
      return {
        maxGap,
        samples: frames.length,
        domRows: document.querySelectorAll("[data-db-row]").length,
        rowCount: scroller.dataset.rowCount ?? "",
      };
    });
    await writeFile("/tmp/db-scroll.json", JSON.stringify(stats));
    assert.equal(stats.rowCount, "1000", JSON.stringify(stats));
    assert.equal(stats.domRows <= 40, true, JSON.stringify(stats));
    assert.equal(stats.domRows > 0, true, JSON.stringify(stats));
    assert.equal(stats.maxGap <= 100, true, JSON.stringify(stats));
    assert.equal(stats.samples > 1, true, JSON.stringify(stats));
    await page.evaluate(() => {
      const scroller = document.querySelector(".db-scroll");
      if (scroller instanceof HTMLElement) {
        scroller.scrollTop = 0;
      }
    });
    await page.locator(".db-scroll").getByRole("link", { name: /^行 \d{4}$/ }).first().waitFor();
  } finally {
    await page.close();
  }
});
