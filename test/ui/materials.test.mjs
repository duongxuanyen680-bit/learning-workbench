import assert from "node:assert/strict";
import { test } from "node:test";
import { openUi } from "../helpers/ui-suite.mjs";
import { until } from "../helpers/wait.mjs";

const { server, browser, openLibrary, createPage } = await openUi("materials");

async function tabTo(page, locator) {
  for (let step = 0; step < 200; step += 1) {
    const focused = await locator.evaluate((element) => element === document.activeElement).catch(() => false);
    if (focused) {
      return;
    }
    await page.keyboard.press("Tab");
  }
  assert.equal(await locator.evaluate((element) => element === document.activeElement), true);
}

async function treeLabels(page) {
  return page.getByRole("treeitem").evaluateAll((nodes) => nodes.map((node) => node.getAttribute("aria-label")));
}

async function parentOf(page, label) {
  return page.getByRole("treeitem", { name: label, exact: true }).evaluate((element) => {
    const group = element.closest("[role=group]");
    return group?.previousElementSibling?.getAttribute("aria-label") ?? "";
  });
}

async function keyboardGrab(page, label, key) {
  const handle = page.getByRole("button", { name: `拖动${label}`, exact: true });
  const row = page.getByRole("treeitem", { name: label, exact: true });
  await row.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await handle.focus();
  await page.keyboard.press("Space");
  await until(() => handle.getAttribute("aria-pressed").then((value) => value === "true"), "picked up");
  // 拿起时 transform 会从 none 变成零位移，只有真的挪开才算动了。
  const moved = () => row.evaluate((element) => !new DOMMatrix(getComputedStyle(element).transform).isIdentity);
  let dragged = false;
  for (let attempt = 0; attempt < 4 && !dragged; attempt += 1) {
    await page.keyboard.press(key);
    const deadline = performance.now() + 800;
    while (performance.now() < deadline) {
      if (await moved()) {
        dragged = true;
        break;
      }
      await new Promise((resolve) => setTimeout(resolve, 30));
    }
  }
  if (!dragged) {
    throw new Error("dragged");
  }
  await page.keyboard.press("Space");
  await until(() => handle.getAttribute("aria-pressed").then((value) => value !== "true"), "dropped");
}

test("新建页面后重命名，刷新仍然在", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  await tabTo(page, page.getByRole("button", { name: "新建页面", exact: true }));
  await page.keyboard.press("Enter");
  const title = page.locator("main").getByRole("textbox", { name: "页面标题", exact: true });
  await until(() => title.evaluate((element) => element === document.activeElement), "title focused");
  await page.keyboard.type("持久笔记");
  await page.keyboard.press("Enter");
  await until(() => page.getByRole("treeitem", { name: "持久笔记", exact: true }).isVisible(), "created");
  await title.focus();
  await page.keyboard.press("Control+A");
  await page.keyboard.type("持久笔记改");
  await page.keyboard.press("Enter");
  await until(() => page.getByRole("treeitem", { name: "持久笔记改", exact: true }).isVisible(), "renamed");
  await page.reload();
  await until(() => page.getByRole("treeitem", { name: "持久笔记改", exact: true }).isVisible(), "kept");
  await until(() => title.inputValue().then((value) => value === "持久笔记改"), "title kept");
  await page.close();
});

test("建子页后可以折叠和展开", async () => {
  await createPage("折叠父");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  await page.locator("nav").getByRole("button", { name: "在折叠父下新建子页面", exact: true }).click();
  const rename = page.locator("nav").getByRole("textbox", { name: "页面标题", exact: true });
  await until(() => rename.evaluate((element) => element === document.activeElement), "rename");
  await page.keyboard.type("折叠子");
  await page.keyboard.press("Enter");
  const child = page.getByRole("treeitem", { name: "折叠子", exact: true });
  await until(() => child.isVisible(), "child");
  assert.equal(await page.getByRole("treeitem", { name: "折叠父", exact: true }).getAttribute("aria-expanded"), "true");
  await page.locator("nav").getByRole("button", { name: "折叠折叠父", exact: true }).click();
  await until(async () => !(await child.isVisible()), "folded");
  assert.equal(await page.getByRole("treeitem", { name: "折叠父", exact: true }).getAttribute("aria-expanded"), "false");
  await page.locator("nav").getByRole("button", { name: "展开折叠父", exact: true }).click();
  await until(() => child.isVisible(), "opened");
  await page.reload();
  await until(() => page.getByRole("treeitem", { name: "折叠子", exact: true }).isVisible(), "child kept");
  await page.close();
});

test("键盘拖动调整顺序后刷新不变", async () => {
  await createPage("排序甲");
  await createPage("排序乙");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  await until(async () => {
    const labels = await treeLabels(page);
    return labels.indexOf("排序甲") >= 0 && labels.indexOf("排序甲") < labels.indexOf("排序乙");
  }, "initial order");
  await keyboardGrab(page, "排序乙", "ArrowUp");
  await until(async () => {
    const labels = await treeLabels(page);
    return labels.indexOf("排序乙") >= 0 && labels.indexOf("排序乙") < labels.indexOf("排序甲");
  }, "moved");
  await page.reload();
  await until(async () => {
    const labels = await treeLabels(page);
    return labels.indexOf("排序乙") < labels.indexOf("排序甲");
  }, "order kept");
  await page.close();
});

test("侧栏里拖动、改名和移到垃圾箱都能撤销和重做，拖动退回原来的位置", async () => {
  for (const title of ["退回甲", "退回乙", "退回丙"]) await createPage(title);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  const mine = async () => (await treeLabels(page)).filter((label) => /^退回|^改过的乙/.test(label)).join();
  const settled = (expected, message) => until(async () => (await mine()) === expected, message);
  await settled("退回甲,退回乙,退回丙", "初始顺序");

  await keyboardGrab(page, "退回乙", "ArrowUp");
  await settled("退回乙,退回甲,退回丙", "拖动后的顺序");
  await page.keyboard.press("Control+z");
  await settled("退回甲,退回乙,退回丙", "撤销拖动");
  await page.keyboard.press("Control+y");
  await settled("退回乙,退回甲,退回丙", "重做拖动");
  await page.keyboard.press("Control+z");
  await settled("退回甲,退回乙,退回丙", "再撤销拖动");

  await page.getByRole("button", { name: "退回乙的菜单", exact: true }).click();
  await page.getByRole("menuitem", { name: "重命名", exact: true }).click();
  await page.keyboard.type("改过的乙");
  await page.keyboard.press("Enter");
  await settled("退回甲,改过的乙,退回丙", "改名");
  await until(() => page.evaluate(() => document.activeElement?.getAttribute("role") === "treeitem"), "焦点回到这一行");
  await page.keyboard.press("Control+z");
  await settled("退回甲,退回乙,退回丙", "撤销改名");

  await page.getByRole("treeitem", { name: "退回乙", exact: true }).getByRole("link").click();
  await page.locator("main .bn-editor").waitFor();
  await page.getByRole("button", { name: "退回乙的菜单", exact: true }).click();
  await page.getByRole("menuitem", { name: "移到垃圾箱", exact: true }).click();
  await settled("退回甲,退回丙", "移到垃圾箱");
  await until(() => page.evaluate(() => window.location.hash === "#/library"), "离开已删除的页面");
  await page.keyboard.press("Control+z");
  await settled("退回甲,退回乙,退回丙", "撤销移到垃圾箱");

  await page.reload();
  await settled("退回甲,退回乙,退回丙", "刷新后不变");
  await page.close();
});

/**
 * 拦下第一次把标题写成 title 的响应：服务器已经写好，页面要等 release 才知道。
 * 要在操作页面之前调用。刚装上时浏览器还没开始拦截，紧接着发的请求会漏过去。
 */
async function holdRename(page, title) {
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  let caught;
  const written = new Promise((resolve) => { caught = resolve; });
  let waiting = true;
  await page.route(/\/api\/pages\/[^/]+$/, async (route) => {
    const request = route.request();
    if (!waiting || request.method() !== "PATCH" || request.postDataJSON().title !== title) return route.fallback();
    waiting = false;
    const response = await route.fetch();
    caught();
    await held;
    await route.fulfill({ response });
  });
  return { release, written };
}

async function renameInSidebar(page, from, to) {
  await page.getByRole("button", { name: `${from}的菜单`, exact: true }).click();
  await page.getByRole("menuitem", { name: "重命名", exact: true }).click();
  await page.keyboard.type(to);
  await page.keyboard.press("Enter");
}

/** 改名存完，焦点才从输入框回到这一行。 */
async function renamed(page, title) {
  await page.getByRole("treeitem", { name: title, exact: true }).waitFor();
  await until(() => page.evaluate(() => document.activeElement?.getAttribute("role") === "treeitem"), "焦点回到这一行");
}

const titleOf = async (id) => (await (await fetch(`${server.origin}/api/pages/${id}`)).json()).title;

test("撤销还没存完时按重做再改名，最后留下的是新名字", async () => {
  const created = await createPage("抢先甲");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  const undo = await holdRename(page, "抢先甲");
  await renameInSidebar(page, "抢先甲", "抢先乙");
  await renamed(page, "抢先乙");

  await page.keyboard.press("Control+z");
  await undo.written;
  await page.keyboard.press("Control+y");
  await renameInSidebar(page, "抢先乙", "抢先丙");
  undo.release();
  await renamed(page, "抢先丙");
  await page.waitForLoadState("networkidle");
  assert.equal(await titleOf(created.id), "抢先丙");

  await page.keyboard.press("Control+z");
  await until(async () => (await titleOf(created.id)) === "抢先乙", "撤销最后一次改名");
  await page.close();
});

test("撤销还没存完时直接改名，再撤销退回撤销之后的名字", async () => {
  const created = await createPage("原名甲");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  const undo = await holdRename(page, "原名甲");
  await renameInSidebar(page, "原名甲", "原名乙");
  await renamed(page, "原名乙");

  await page.keyboard.press("Control+z");
  await undo.written;
  await renameInSidebar(page, "原名乙", "原名丙");
  undo.release();
  await renamed(page, "原名丙");
  await page.keyboard.press("Control+z");
  await until(async () => (await titleOf(created.id)) !== "原名丙", "撤销改名");
  assert.equal(await titleOf(created.id), "原名甲");
  await page.close();
});

test("模板页不在页面列表里，撤销还没存完时改名也退回撤销之后的名字", async () => {
  const response = await fetch(`${server.origin}/api/templates`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ kind: "page", title: "模板甲", databaseId: null }),
  });
  assert.equal(response.status, 201);
  const { pageId } = await response.json();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/library/${pageId}`);
  const title = page.locator("main").getByRole("textbox", { name: "页面标题", exact: true });
  await until(async () => (await title.inputValue()) === "模板甲", "打开模板页");
  const undo = await holdRename(page, "模板甲");
  await title.fill("模板乙");
  await title.blur();
  await until(async () => (await titleOf(pageId)) === "模板乙", "第一次改名");
  await page.waitForLoadState("networkidle");

  await page.keyboard.press("Control+z");
  await undo.written;
  await title.fill("模板丙");
  await title.blur();
  undo.release();
  await until(async () => (await titleOf(pageId)) === "模板丙", "第二次改名");
  await page.waitForLoadState("networkidle");
  await page.keyboard.press("Control+z");
  await until(async () => (await titleOf(pageId)) !== "模板丙", "撤销改名");
  assert.equal(await titleOf(pageId), "模板甲");
  await page.close();
});

test("第一次没存上、重做才存上的操作，照样能撤销", async () => {
  const created = await createPage("再存一次");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  const row = page.getByRole("treeitem", { name: "再存一次", exact: true });
  const isFavorite = async () => (await (await fetch(`${server.origin}/api/pages/${created.id}`)).json()).isFavorite;
  let release;
  const held = new Promise((resolve) => { release = resolve; });
  await page.route(/\/favorite$/, async (route) => {
    await held;
    await route.abort();
  }, { times: 1 });
  await page.getByRole("button", { name: "再存一次的菜单", exact: true }).click();
  await Promise.all([
    page.waitForRequest(/\/favorite$/),
    page.getByRole("menuitem", { name: "收藏", exact: true }).click(),
  ]);
  await row.first().focus();
  await page.keyboard.press("Control+z");
  const failed = page.waitForEvent("requestfailed");
  release();
  await failed;
  assert.equal(await isFavorite(), false);

  await page.keyboard.press("Control+y");
  await until(isFavorite, "重做后收藏");
  await page.keyboard.press("Control+z");
  await until(async () => !(await isFavorite()), "撤销收藏");
  await page.close();
});

test("刚写的内容还没存完时重做移到垃圾箱，先存完再移走", async () => {
  const created = await createPage("写完再扔");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  const row = page.getByRole("treeitem", { name: "写完再扔", exact: true });
  await row.getByRole("link").click();
  await page.locator("main .bn-editor").waitFor();
  await page.getByRole("button", { name: "写完再扔的菜单", exact: true }).click();
  await page.getByRole("menuitem", { name: "移到垃圾箱", exact: true }).click();
  await row.waitFor({ state: "detached" });
  await page.keyboard.press("Control+z");
  await row.getByRole("link").click();
  await page.locator("main .bn-editor").click();
  await page.keyboard.type("最后一句");
  await row.focus();
  await page.keyboard.press("Control+y");
  await row.waitFor({ state: "detached" });
  await page.keyboard.press("Control+z");
  await row.waitFor();
  const { blocks } = await (await fetch(`${server.origin}/api/pages/${created.id}/blocks`)).json();
  assert.match(JSON.stringify(blocks), /最后一句/);
  await page.close();
});

test("移到垃圾箱还在排队时又改了标题，标题照常保存，页面留着", async () => {
  await createPage("排队甲");
  const kept = await createPage("排队乙");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  const undo = await holdRename(page, "排队甲");
  await page.getByRole("treeitem", { name: "排队乙", exact: true }).getByRole("link").click();
  await page.locator("main .bn-editor").waitFor();
  await renameInSidebar(page, "排队甲", "排队丙");
  await renamed(page, "排队丙");

  await page.keyboard.press("Control+z");
  await undo.written;
  await page.getByRole("button", { name: "排队乙的菜单", exact: true }).click();
  await page.getByRole("menuitem", { name: "移到垃圾箱", exact: true }).click();
  await page.getByLabel("页面标题").fill("排队乙改");
  await page.getByLabel("页面标题").blur();
  undo.release();
  await until(async () => (await titleOf(kept.id)) === "排队乙改", "标题已保存");
  await page.getByRole("treeitem", { name: "排队乙改", exact: true }).waitFor();
  await page.close();
});

test("方向键之后马上按空格，页面落在眼前的位置", async () => {
  await createPage("急放甲");
  await createPage("急放乙");
  // 窗口矮，这一行在边栏中间，往上挪一格要先滚动边栏。
  const page = await browser.newPage({ viewport: { width: 1280, height: 360 } });
  await openLibrary(page);
  const handle = page.getByRole("button", { name: "拖动急放乙", exact: true });
  await handle.waitFor();
  await handle.evaluate((element) => element.scrollIntoView({ block: "center" }));
  await handle.focus();
  await page.keyboard.press("Space");
  await until(() => handle.getAttribute("aria-pressed").then((value) => value === "true"), "picked up");
  // 行一挪动就按空格，不给落点留更新的时间。
  await handle.evaluate((element) => {
    const row = element.closest("[role=treeitem]");
    const was = row.style.transform;
    const watch = new MutationObserver(() => {
      if (row.style.transform !== was) {
        watch.disconnect();
        element.dispatchEvent(new KeyboardEvent("keydown", { code: "Space", key: " ", bubbles: true, cancelable: true }));
      }
    });
    watch.observe(row, { attributes: true });
  });
  await page.keyboard.press("ArrowUp");
  await until(async () => {
    const labels = await treeLabels(page);
    return labels.indexOf("急放乙") >= 0 && labels.indexOf("急放乙") < labels.indexOf("急放甲");
  }, "dropped in place");
  await page.close();
});

test("键盘把页面拖成子页后刷新仍在父页下", async () => {
  await createPage("嵌套甲");
  await createPage("嵌套乙");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  await until(() => page.getByRole("treeitem", { name: "嵌套乙", exact: true }).isVisible(), "ready rows");
  await keyboardGrab(page, "嵌套乙", "ArrowRight");
  const child = page.getByRole("treeitem", { name: "嵌套乙", exact: true });
  await until(() => child.getAttribute("aria-level").then((level) => level === "2"), "nested");
  await page.reload();
  await until(
    () => page.getByRole("treeitem", { name: "嵌套乙", exact: true }).getAttribute("aria-level").then((level) => level === "2"),
    "nest kept",
  );
  assert.equal(await page.getByRole("treeitem", { name: "嵌套甲", exact: true }).getAttribute("aria-expanded"), "true");
  await page.close();
});

test("后面还有更深的页面时，向右拖动仍成为上一页的子页", async () => {
  await createPage("层级甲");
  await createPage("层级乙");
  const third = await createPage("层级丙");
  await createPage("层级丁", third.id);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  await until(() => page.getByRole("treeitem", { name: "层级丁", exact: true }).isVisible(), "ready rows");
  await keyboardGrab(page, "层级乙", "ArrowRight");
  const child = page.getByRole("treeitem", { name: "层级乙", exact: true });
  await until(() => child.getAttribute("aria-level").then((level) => level === "2"), "nested");
  assert.equal(await parentOf(page, "层级乙"), "层级甲");
  assert.equal(await page.getByRole("treeitem", { name: "层级丁", exact: true }).getAttribute("aria-level"), "2");
  assert.equal(await parentOf(page, "层级丁"), "层级丙");
  await page.reload();
  await until(() => page.getByRole("treeitem", { name: "层级乙", exact: true }).isVisible(), "reloaded");
  assert.equal(await page.getByRole("treeitem", { name: "层级乙", exact: true }).getAttribute("aria-level"), "2");
  assert.equal(await parentOf(page, "层级乙"), "层级甲");
  assert.equal(await parentOf(page, "层级丁"), "层级丙");
  await page.close();
});

test("用鼠标向右拖动后成为上一页的子页", async () => {
  await createPage("指针甲");
  await createPage("指针乙");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  const row = page.getByRole("treeitem", { name: "指针乙", exact: true });
  await until(() => row.isVisible(), "ready");
  await row.evaluate((element) => element.scrollIntoView({ block: "center" }));
  const handle = page.getByRole("button", { name: "拖动指针乙", exact: true });
  const box = await handle.boundingBox();
  assert.ok(box);
  const x = box.x + box.width / 2;
  const y = box.y + box.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 24, y, { steps: 8 });
  await page.mouse.up();
  await until(() => row.getAttribute("aria-level").then((level) => level === "2"), "nested");
  assert.equal(await parentOf(page, "指针乙"), "指针甲");
  await page.reload();
  await until(
    () => page.getByRole("treeitem", { name: "指针乙", exact: true }).getAttribute("aria-level").then((level) => level === "2"),
    "nest kept",
  );
  await page.close();
});

test("收藏后出现在收藏区和收藏筛选", async () => {
  await createPage("收藏页");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  await page.getByRole("button", { name: "收藏页的菜单", exact: true }).click();
  await page.getByRole("menuitem", { name: "收藏", exact: true }).click();
  const favorites = page.getByRole("region", { name: "收藏" });
  await until(() => favorites.getByRole("link", { name: "收藏页", exact: true }).isVisible(), "sidebar favorite");
  await page.locator("main").getByRole("button", { name: "收藏", exact: true }).click();
  await until(() => page.locator("main").getByRole("link", { name: "收藏页", exact: true }).isVisible(), "filter");
  await page.close();
});

test("删除父页进垃圾箱，恢复后子页回来", async () => {
  const parent = await createPage("垃圾父");
  await createPage("垃圾子", parent.id);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  await page.getByRole("button", { name: "垃圾父的菜单", exact: true }).click();
  await page.getByRole("menuitem", { name: "移到垃圾箱", exact: true }).click();
  await until(async () => (await page.getByRole("treeitem", { name: "垃圾父", exact: true }).count()) === 0, "parent gone");
  assert.equal(await page.getByRole("treeitem", { name: "垃圾子", exact: true }).count(), 0);
  await page.goto(`${server.origin}/#/trash`);
  await until(() => page.getByRole("heading", { level: 1, name: "垃圾箱", exact: true }).isVisible(), "trash");
  await until(async () => (await page.locator("main [role=status]").count()) === 0, "trash ready");
  await until(() => page.getByRole("columnheader", { name: "剩余天数", exact: true }).isVisible(), "days");
  await until(() => page.getByRole("columnheader", { name: "删除时间", exact: true }).isVisible(), "when");
  await until(() => page.locator("main").getByText("垃圾父", { exact: true }).isVisible(), "trashed root");
  assert.equal(await page.locator("main").getByText("垃圾子", { exact: true }).count(), 0);
  const remaining = await page.locator("main tr", { hasText: "垃圾父" }).locator("td").nth(2).innerText();
  assert.match(remaining, /^\d+ 天$/);
  await page.locator("main tr", { hasText: "垃圾父" }).getByRole("button", { name: "恢复", exact: true }).click();
  await until(() => page.getByText("垃圾箱是空的", { exact: true }).isVisible(), "trash empty");
  await page.goto(`${server.origin}/#/library`);
  await until(() => page.getByRole("treeitem", { name: "垃圾子", exact: true }).isVisible(), "child back");
  assert.equal(await page.getByRole("treeitem", { name: "垃圾父", exact: true }).getAttribute("aria-expanded"), "true");
  await page.close();
});

test("彻底删除需要确认，确认后不再出现", async () => {
  await createPage("待删页");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  await page.getByRole("button", { name: "待删页的菜单", exact: true }).click();
  await page.getByRole("menuitem", { name: "移到垃圾箱", exact: true }).click();
  await until(async () => (await page.getByRole("treeitem", { name: "待删页", exact: true }).count()) === 0, "gone");
  await page.goto(`${server.origin}/#/trash`);
  await until(() => page.locator("main").getByText("待删页", { exact: true }).isVisible(), "in trash");
  const row = page.locator("main tr", { hasText: "待删页" });
  await row.getByRole("button", { name: "彻底删除", exact: true }).click();
  const dialog = page.getByRole("dialog");
  await until(() => dialog.isVisible(), "confirm");
  await dialog.getByRole("button", { name: "彻底删除", exact: true }).click();
  await until(async () => (await page.locator("main").getByText("待删页", { exact: true }).count()) === 0, "purged");
  await page.reload();
  await until(async () => (await page.locator("main [role=status]").count()) === 0, "reloaded");
  assert.equal(await page.locator("main").getByText("待删页", { exact: true }).count(), 0);
  await page.goto(`${server.origin}/#/library`);
  await until(() => page.getByRole("heading", { level: 1, name: "资料", exact: true }).isVisible(), "library");
  assert.equal(await page.getByRole("treeitem", { name: "待删页", exact: true }).count(), 0);
  await page.close();
});

test("键盘可以展开、新建和重命名", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  await tabTo(page, page.getByRole("button", { name: "新建页面", exact: true }));
  await page.keyboard.press("Enter");
  const title = page.locator("main").getByRole("textbox", { name: "页面标题", exact: true });
  await until(() => title.evaluate((element) => element === document.activeElement), "title focused");
  await page.keyboard.type("键盘笔记");
  await page.keyboard.press("Enter");
  const parent = page.getByRole("treeitem", { name: "键盘笔记", exact: true });
  await until(() => parent.isVisible(), "parent row");
  await page.reload();
  await until(() => parent.isVisible(), "parent after reload");
  const firstRow = page.getByRole("treeitem").first();
  await tabTo(page, firstRow);
  assert.equal(await firstRow.evaluate((element) => getComputedStyle(element).outlineStyle), "solid");
  for (let step = 0; step < 80 && !(await parent.evaluate((element) => element === document.activeElement)); step += 1) {
    const before = await page.evaluate(() => document.activeElement?.id ?? "");
    await page.keyboard.press("ArrowDown");
    await until(
      () => page.evaluate((previous) => (document.activeElement?.id ?? "") !== previous, before),
      "arrow",
    );
  }
  assert.equal(await parent.evaluate((element) => element === document.activeElement), true);
  await tabTo(page, page.locator("nav").getByRole("button", { name: "在键盘笔记下新建子页面", exact: true }));
  await page.keyboard.press("Enter");
  const rename = page.locator("nav").getByRole("textbox", { name: "页面标题", exact: true });
  await until(() => rename.evaluate((element) => element === document.activeElement), "child rename");
  await page.keyboard.type("键盘子页");
  await page.keyboard.press("Enter");
  const child = page.getByRole("treeitem", { name: "键盘子页", exact: true });
  await until(() => child.isVisible(), "child");
  await until(() => child.evaluate((element) => element === document.activeElement), "child focused");
  await page.keyboard.press("ArrowUp");
  await until(() => parent.evaluate((element) => element === document.activeElement), "parent focused");
  await page.keyboard.press("ArrowLeft");
  await until(async () => !(await child.isVisible()), "collapsed");
  assert.equal(await parent.getAttribute("aria-expanded"), "false");
  await page.keyboard.press("ArrowRight");
  await until(() => child.isVisible(), "expanded");
  assert.equal(await parent.getAttribute("aria-expanded"), "true");
  await tabTo(page, page.locator("nav").getByRole("button", { name: "键盘笔记的菜单", exact: true }));
  await page.keyboard.press("Enter");
  await until(() => page.getByRole("menuitem", { name: "重命名", exact: true }).isVisible(), "menu");
  await page.keyboard.press("Enter");
  await until(() => rename.evaluate((element) => element === document.activeElement), "rename parent");
  await page.keyboard.type("键盘笔记改");
  await page.keyboard.press("Enter");
  await until(() => page.getByRole("treeitem", { name: "键盘笔记改", exact: true }).isVisible(), "renamed");
  await page.reload();
  await until(() => page.getByRole("treeitem", { name: "键盘笔记改", exact: true }).isVisible(), "kept");
  await until(() => page.getByRole("treeitem", { name: "键盘子页", exact: true }).isVisible(), "child kept");
  await page.close();
});

test("拖到自己的子页面上会提示并且不移动", async () => {
  const parent = await createPage("循环父");
  await createPage("循环子", parent.id);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await openLibrary(page);
  await until(() => page.getByRole("treeitem", { name: "循环子", exact: true }).isVisible(), "child");
  await keyboardGrab(page, "循环父", "ArrowDown");
  await until(() => page.getByRole("alert").filter({ hasText: "不能把页面移到它自己或子页面下面" }).isVisible(), "cycle");
  await page.reload();
  await until(() => page.getByRole("treeitem", { name: "循环子", exact: true }).isVisible(), "reloaded");
  const labels = await treeLabels(page);
  assert.ok(labels.indexOf("循环父") < labels.indexOf("循环子"));
  assert.equal(await page.getByRole("treeitem", { name: "循环子", exact: true }).getAttribute("aria-level"), "2");
  await page.close();
});

test("窄屏从菜单仍能打开页面树", async () => {
  await createPage("窄栏页");
  const page = await browser.newPage({ viewport: { width: 540, height: 800 } });
  await page.goto(`${server.origin}/#/library`);
  const menu = page.getByRole("button", { name: "打开侧栏", exact: true });
  await until(() => menu.isVisible(), "menu button");
  await menu.focus();
  await page.keyboard.press("Enter");
  await until(() => page.getByRole("treeitem", { name: "窄栏页", exact: true }).isVisible(), "tree");
  await page.close();
});

function assertAligned(columns, width, table) {
  assert.ok(columns.length >= 2, `${table} ${width} columns`);
  for (const column of columns) {
    assert.ok(
      column.delta <= 2,
      `${table} ${width}px ${column.name} header ${column.headerAlign} cell ${column.cellAlign} delta ${column.delta}`,
    );
  }
}

async function columnEdges(page) {
  return page.locator("main table.pages").evaluate((table) => {
    const headers = [...table.querySelectorAll("thead th")];
    const rows = [...table.querySelectorAll("tbody tr")];
    const textEdge = (element, side) => {
      const walker = document.createTreeWalker(element, NodeFilter.SHOW_TEXT);
      let value = null;
      let node = walker.nextNode();
      while (node) {
        if (node.textContent.trim()) {
          const range = document.createRange();
          range.selectNodeContents(node);
          const box = range.getBoundingClientRect();
          if (box.width > 0) {
            const next = side === "right" ? box.right : box.left;
            value = value === null ? next : side === "right" ? Math.max(value, next) : Math.min(value, next);
          }
        }
        node = walker.nextNode();
      }
      return value;
    };
    const edgeOf = (element) => {
      const align = getComputedStyle(element).textAlign;
      const right = align === "right" || align === "end";
      if (right) {
        const ink = textEdge(element, "right");
        if (ink !== null) {
          return { align, value: ink };
        }
      }
      const kids = [...element.children].filter((node) => node.getClientRects().length > 0);
      let value;
      if (kids.length > 0) {
        const boxes = kids.map((node) => node.getBoundingClientRect());
        value = Math.min(...boxes.map((box) => box.left));
      } else {
        const range = document.createRange();
        range.selectNodeContents(element);
        value = range.getBoundingClientRect().left;
      }
      return { align, value };
    };
    return rows.flatMap((row) => {
      const cells = [...row.children];
      return headers.map((header, index) => {
        const headerEdge = edgeOf(header);
        const cellEdge = edgeOf(cells[index]);
        return {
          name: header.textContent.trim(),
          headerAlign: headerEdge.align,
          cellAlign: cellEdge.align,
          delta: Math.abs(headerEdge.value - cellEdge.value),
        };
      });
    });
  });
}

test("资料表和垃圾箱表头与单元格对齐", async () => {
  await createPage("对齐页");
  const widths = [1280, 560];
  for (const width of widths) {
    const page = await browser.newPage({ viewport: { width, height: 800 }, colorScheme: "light" });
    await openLibrary(page);
    await until(() => page.locator("main table.pages tbody tr").first().isVisible(), "library table");
    const library = await columnEdges(page);
    assert.ok(library.some((column) => column.name === "上次编辑时间"), "edited header");
    assertAligned(library, width, "资料");
    await page.close();
  }

  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, colorScheme: "light" });
  await openLibrary(page);
  await page.getByRole("button", { name: "对齐页的菜单", exact: true }).click();
  await page.getByRole("menuitem", { name: "移到垃圾箱", exact: true }).click();
  await until(async () => (await page.getByRole("treeitem", { name: "对齐页", exact: true }).count()) === 0, "trashed");
  await page.close();

  for (const width of widths) {
    const trash = await browser.newPage({ viewport: { width, height: 800 }, colorScheme: "light" });
    await trash.goto(`${server.origin}/#/trash`);
    await until(() => trash.getByRole("heading", { level: 1, name: "垃圾箱", exact: true }).isVisible(), "trash");
    await until(async () => (await trash.locator("main [role=status]").count()) === 0, "trash ready");
    await until(() => trash.getByRole("columnheader", { name: "页面", exact: true }).isVisible(), "page column");
    const edges = await columnEdges(trash);
    assert.equal(edges.some((column) => column.name === "删除根"), false);
    assertAligned(edges, width, "垃圾箱");
    await trash.close();
  }
});

test("新建子页面还在进行时再点会提示正在新建", async () => {
  await createPage("忙时父页");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const pending = [];
  await page.route(/\/api\/pages$/, async (route) => {
    if (route.request().method() !== "POST") {
      await route.continue();
      return;
    }
    pending.push(route);
  });
  try {
    await openLibrary(page);
    const button = page.locator("nav").getByRole("button", { name: "在忙时父页下新建子页面", exact: true });
    await button.click();
    await until(() => pending.length === 1, "新建子页面请求");
    await button.click();
    await page.evaluate(
      () =>
        new Promise((resolve) => {
          requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
        }),
    );
    assert.deepEqual(await page.locator("nav").getByRole("alert").allInnerTexts(), ["正在新建，稍等一下"]);
    assert.equal(pending.length, 1);
  } finally {
    for (const route of pending.splice(0)) {
      await route.continue().catch(() => {});
    }
    await page.unroute(/\/api\/pages$/).catch(() => {});
    await page.close();
  }
});

