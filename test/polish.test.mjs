import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";

let server;
let browser;

async function until(check, message) {
  const deadline = performance.now() + 10000;
  while (performance.now() < deadline) {
    if (await check()) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(message);
}

async function createPage(title) {
  const response = await fetch(`${server.origin}/api/pages`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ title, icon: null, parentId: null }),
  });
  assert.equal(response.status, 201);
  return response.json();
}

before(async () => {
  server = await startLocalWorker();
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

test("空标题在五个位置显示无标题，存储仍是空字符串", async () => {
  const created = await createPage("");
  assert.equal(created.title, "");
  const favorite = await fetch(`${server.origin}/api/pages/${created.id}/favorite`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: "{}",
  });
  assert.equal(favorite.ok, true);
  const favorited = await favorite.json();
  assert.equal(favorited.title, "");

  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/library`);
  await until(() => page.getByRole("heading", { level: 1, name: "资料", exact: true }).isVisible(), "library");
  await until(async () => (await page.locator("main [role=status]").count()) === 0, "ready");
  await until(() => page.getByRole("treeitem", { name: "无标题", exact: true }).isVisible(), "sidebar tree");
  await until(() => page.locator("main").getByRole("link", { name: "无标题", exact: true }).isVisible(), "library list");
  await until(
    () => page.locator("nav").getByRole("region", { name: "收藏" }).getByRole("link", { name: "无标题", exact: true }).isVisible(),
    "sidebar favourites",
  );
  await page.getByRole("button", { name: "收藏", exact: true }).click();
  await until(() => page.locator("main").getByRole("link", { name: "无标题", exact: true }).isVisible(), "favourites list");

  await page.goto(`${server.origin}/#/library/${encodeURIComponent(created.id)}`);
  const heading = page.locator("main").getByRole("textbox", { name: "页面标题", exact: true });
  await until(() => heading.isVisible(), "heading");
  assert.equal(await heading.inputValue(), "");
  assert.equal(
    await heading.evaluate((element) => element.matches(":placeholder-shown") && element.getAttribute("placeholder") === "无标题"),
    true,
  );
  assert.equal(
    (await page.getByRole("navigation", { name: "面包屑" }).locator("[aria-current=page]").innerText()).trim(),
    "无标题",
  );

  const live = await fetch(`${server.origin}/api/pages/${created.id}`);
  assert.equal(live.status, 200);
  assert.equal((await live.json()).title, "");

  const trashed = await fetch(`${server.origin}/api/pages/${created.id}`, { method: "DELETE" });
  assert.equal(trashed.ok, true);
  await page.goto(`${server.origin}/#/trash`);
  await until(() => page.getByRole("heading", { level: 1, name: "垃圾箱", exact: true }).isVisible(), "trash");
  await until(async () => (await page.locator("main [role=status]").count()) === 0, "trash ready");
  await until(() => page.locator("main").getByRole("cell", { name: "无标题", exact: true }).isVisible(), "trash");
  const trash = await fetch(`${server.origin}/api/trash?pageSize=50`);
  assert.equal(trash.ok, true);
  const body = await trash.json();
  assert.equal(body.pages.find((item) => item.id === created.id).title, "");
  await page.close();
});

test("560 侧栏收起后可打开，1280 仍是常驻侧栏", async () => {
  const page = await browser.newPage({ viewport: { width: 560, height: 800 } });
  await page.goto(`${server.origin}/#/`);
  await until(() => page.getByRole("heading", { level: 1, name: "首页", exact: true }).isVisible(), "home");
  const openButton = page.getByRole("button", { name: "打开侧栏", exact: true });
  await until(() => openButton.isVisible(), "collapsed");
  await until(async () => !(await page.getByRole("link", { name: "资料", exact: true }).isVisible()), "nav hidden");
  const box = await openButton.boundingBox();
  assert.ok(box && box.width >= 40 && box.height >= 40, "target");
  assert.equal(await openButton.getAttribute("aria-expanded"), "false");
  assert.equal(await openButton.getAttribute("aria-controls"), "nav");

  await openButton.click();
  const closeButton = page.getByRole("button", { name: "关闭侧栏", exact: true });
  await until(() => closeButton.isVisible(), "opened by click");
  await until(() => page.getByRole("link", { name: "资料", exact: true }).isVisible(), "nav shown");
  assert.equal(await closeButton.getAttribute("aria-expanded"), "true");
  assert.equal(await closeButton.getAttribute("aria-controls"), "nav");
  await until(
    () => page.locator("#nav").evaluate((nav) => nav.contains(document.activeElement)),
    "focus in sidebar",
  );

  await page.keyboard.press("Escape");
  await until(async () => !(await page.getByRole("link", { name: "资料", exact: true }).isVisible()), "esc closed");
  await until(() => openButton.evaluate((element) => element === document.activeElement), "focus returned");

  await openButton.focus();
  await page.keyboard.press("Enter");
  await until(() => page.getByRole("link", { name: "资料", exact: true }).isVisible(), "opened by keyboard");
  await until(
    () => page.locator("#nav").evaluate((nav) => nav.contains(document.activeElement)),
    "keyboard focus in sidebar",
  );

  await page.getByText("学习工作台", { exact: true }).click();
  await until(async () => !(await page.getByRole("link", { name: "资料", exact: true }).isVisible()), "outside closed");
  await until(() => openButton.evaluate((element) => element === document.activeElement), "outside focus returned");

  await openButton.click();
  await until(() => page.getByRole("link", { name: "资料", exact: true }).isVisible(), "reopened");
  await page.getByRole("link", { name: "资料", exact: true }).click();
  await until(() => page.getByRole("heading", { level: 1, name: "资料", exact: true }).isVisible(), "library");
  await until(async () => !(await page.getByRole("link", { name: "今天", exact: true }).isVisible()), "link closed sidebar");

  await openButton.click();
  await until(() => page.getByRole("link", { name: "设置", exact: true }).isVisible(), "settings shown");
  await page.getByRole("link", { name: "设置", exact: true }).focus();
  await page.keyboard.press("Tab");
  await until(async () => !(await page.getByRole("link", { name: "今天", exact: true }).isVisible()), "tab out closed");

  const motion = await page.locator("#nav").evaluate((nav) => {
    const style = getComputedStyle(nav);
    return {
      property: style.transitionProperty,
      duration: style.transitionDuration,
      timing: style.transitionTimingFunction,
    };
  });
  assert.equal(motion.property.includes("transform"), true);
  assert.equal(motion.property.includes("opacity"), true);
  assert.equal(motion.property.includes("all"), false);
  assert.equal(motion.duration.includes("0.2s"), true);
  assert.equal(/ease-out|cubic-bezier\(0,\s*0,\s*0\.58,\s*1\)/.test(motion.timing), true);

  await page.setViewportSize({ width: 1280, height: 800 });
  await until(() => page.getByRole("link", { name: "资料", exact: true }).isVisible(), "sidebar at 1280");
  assert.equal(await page.getByRole("button", { name: "打开侧栏", exact: true }).count(), 0);
  assert.equal(await page.getByRole("button", { name: "关闭侧栏", exact: true }).count(), 0);
  await page.getByRole("link", { name: "首页", exact: true }).click();
  await until(() => page.getByRole("heading", { level: 1, name: "首页", exact: true }).isVisible(), "home wide");
  assert.equal(await page.getByRole("link", { name: "资料", exact: true }).isVisible(), true);
  await page.close();
});

test("减少动态时窄侧栏仍能开关且没有过渡", async () => {
  const context = await browser.newContext({
    viewport: { width: 560, height: 800 },
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  await page.goto(`${server.origin}/#/`);
  const openButton = page.getByRole("button", { name: "打开侧栏", exact: true });
  await until(() => openButton.isVisible(), "collapsed");
  const motion = await page.locator("#nav").evaluate((nav) => getComputedStyle(nav).transitionDuration);
  assert.equal(motion, "0s");
  await openButton.click();
  await until(() => page.getByRole("link", { name: "资料", exact: true }).isVisible(), "opened");
  await page.keyboard.press("Escape");
  await until(async () => !(await page.getByRole("link", { name: "资料", exact: true }).isVisible()), "closed");
  await context.close();
});
