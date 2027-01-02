import assert from "node:assert/strict";
import { test } from "node:test";
import { openUi } from "../helpers/ui-suite.mjs";
import { until } from "../helpers/wait.mjs";

const { server, browser, api, openPage, openDatabasePage, createPage, createDatabase, addProperty, addRow, writeCell } = await openUi("large-data");

/** 一个有 120 行的看板，要分三批才读得完。 */
async function longBoard(title) {
  const created = await createPage(title);
  const database = await createDatabase(created.id, "page");
  const state = await addProperty(database.id, { name: "状态", type: "status", options: [{ name: "待办", group: "todo" }] });
  for (let index = 0; index < 120; index += 1) {
    const row = await addRow(database.id, `行${index}`);
    await writeCell(database.id, row.id, state.id, state.options[0].id);
  }
  const saved = await api(`/api/databases/${database.id}/view`, {
    method: "PUT",
    body: JSON.stringify({ filters: [], sorts: [], type: "board", groupPropertyId: state.id, coverPropertyId: null, datePropertyId: null, filter: null }),
  });
  assert.equal(saved.status, 200, saved.text);
  return created;
}

/** 后续批次里从第 from 个请求起连着失败 times 次，返回已经发出的后续请求数。 */
async function failRows(page, from, times) {
  let asked = 0;
  await page.route(/\/api\/databases\/[^/]+\/rows\?.*cursor=/, (route) => {
    asked += 1;
    return asked >= from && asked < from + times ? route.fulfill({ status: 500, body: "{}" }) : route.continue();
  });
  return () => asked;
}

test("看板的行读到一半断了一次，会从断处接着读完，不报错", async () => {
  const created = await longBoard("断一次");
  const page = await browser.newPage();
  try {
    const asked = await failRows(page, 2, 1);
    await openDatabasePage(page, created.id);
    await page.getByRole("region", { name: "待办" }).getByText("120", { exact: true }).waitFor();
    assert.equal(asked(), 3);
    assert.equal(await page.getByText("没能读取更多行").count(), 0);
  } finally {
    await page.close();
  }
});

test("看板后面的行一直读不到时，显示已经读到的行并提示，不再反复请求", async () => {
  const created = await longBoard("一直断");
  const page = await browser.newPage();
  try {
    const asked = await failRows(page, 2, Infinity);
    await openDatabasePage(page, created.id);
    await page.getByText("没能读取更多行").waitFor();
    await page.getByRole("region", { name: "待办" }).getByText("100", { exact: true }).waitFor();
    const before = asked();
    await page.waitForTimeout(500);
    assert.equal(asked(), before);
  } finally {
    await page.close();
  }
});

test("看板读到一半时别处改了排序，同一行出现在两批里也只显示一次", async () => {
  const created = await longBoard("两批重复");
  const page = await browser.newPage();
  try {
    let moved = null;
    await page.route(/\/api\/databases\/[^/]+\/rows\?.*cursor=/, async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      if (moved) body.rows.unshift(moved);
      moved = body.rows[0];
      await route.fulfill({ response, json: body });
    });
    await openDatabasePage(page, created.id);
    await page.getByRole("region", { name: "待办" }).getByText("120", { exact: true }).waitFor();
    assert.equal(await page.getByText("行50", { exact: true }).count(), 1);
  } finally {
    await page.close();
  }
});

test("页面很多时，方向键能走到屏幕外的行，行菜单完整显示并能用", async () => {
  const pages = [];
  for (let index = 0; index < 60; index += 1) {
    pages.push(await createPage(`长栏${String(index).padStart(2, "0")}`));
  }
  const page = await browser.newPage({ viewport: { width: 1280, height: 600 } });
  try {
    await openPage(page, pages[0].id);
    const tree = page.getByRole("tree", { name: "页面树" });
    const row = (index) => tree.getByRole("treeitem", { name: `长栏${String(index).padStart(2, "0")}`, exact: true });
    await row(0).focus();
    for (let index = 1; index <= 50; index += 1) {
      await page.keyboard.press("ArrowDown");
      await until(() => row(index).evaluate((node) => node === document.activeElement), `走到第 ${index} 行`);
    }
    const box = await row(50).boundingBox();
    assert.ok(box && box.y >= 0 && box.y + box.height <= 600, "走到的行在屏幕里");
    // 没显示过的行也占一样的高度，滚动条才不会跳。
    const heights = await tree.getByRole("treeitem").evaluateAll((rows) => [...new Set(rows.map((node) => node.offsetHeight))]);
    assert.deepEqual(heights, [32]);

    await row(50).hover();
    await page.getByRole("button", { name: "长栏50的菜单", exact: true }).click();
    await page.getByRole("menuitem", { name: "收藏", exact: true }).click();
    await until(async () => (await api(`/api/pages/${pages[50].id}`)).body.isFavorite === true, "已收藏");
  } finally {
    await page.close();
  }
});

test("页面代码没读到时只坏这一页，离开再回来能打开", async () => {
  const created = await createPage("代码晚到");
  const page = await browser.newPage();
  let broken = true;
  await page.route(/\/assets\/library-[^/]+\.js$/, (route) => (broken ? route.abort() : route.continue()));
  try {
    await page.goto(`${server.origin}/#/library/${created.id}`);
    await page.locator("main").getByRole("alert").getByText("这一页出错了").waitFor();
    broken = false;
    await page.evaluate(() => {
      window.location.hash = "#/";
    });
    await until(async () => (await page.locator("main").getByText("这一页出错了").count()) === 0, "首页正常");
    await openPage(page, created.id);
  } finally {
    await page.close();
  }
});
