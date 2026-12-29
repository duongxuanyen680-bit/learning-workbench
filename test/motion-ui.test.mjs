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
    await new Promise((resolve) => setTimeout(resolve, 30));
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

async function openLibrary(options) {
  const context = await browser.newContext(options);
  const page = await context.newPage();
  await page.goto(`${server.origin}/#/library`);
  await page.getByRole("heading", { level: 1, name: "资料", exact: true }).waitFor();
  return { context, page };
}

const settled = (page) => page.evaluate(() => Promise.all(document.getAnimations().map((item) => item.finished.catch(() => undefined))));

before(async () => {
  server = await startLocalWorker();
  browser = await launchBrowser();
  for (let index = 0; index < 40; index += 1) {
    await createPage(`页面 ${String(index).padStart(2, "0")}`);
  }
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

test("关掉的弹窗立刻不再可用，影子播完就移除", async () => {
  const { context, page } = await openLibrary({ viewport: { width: 1280, height: 800 } });
  await page.getByRole("button", { name: "打开搜索", exact: true }).click();
  await page.locator("dialog.search-dialog").waitFor();
  await settled(page);
  // 在同一帧里量，避免机器慢的时候影子已经播完。
  const during = await page.evaluate(async () => {
    document.querySelector("dialog").dispatchEvent(new Event("cancel", { cancelable: true }));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const ghost = document.querySelector(".is-leaving");
    return {
      dialogs: document.querySelectorAll("dialog").length,
      inert: ghost?.inert,
      hidden: ghost?.getAttribute("aria-hidden"),
      ids: ghost?.querySelectorAll("[id]").length,
      names: ghost?.querySelectorAll("[aria-label], [name], [for]").length,
      focus: document.activeElement?.getAttribute("aria-label"),
    };
  });
  assert.deepEqual(during, { dialogs: 0, inert: true, hidden: "true", ids: 0, names: 0, focus: "打开搜索" });
  await until(async () => (await page.locator(".is-leaving").count()) === 0, "ghost removed");
  await context.close();
});

test("减少动态时没有影子，也没有任何动画", async () => {
  const { context, page } = await openLibrary({ viewport: { width: 1280, height: 800 }, reducedMotion: "reduce" });
  await page.keyboard.press("Control+k");
  await page.locator("dialog.search-dialog").waitFor();
  const facts = await page.evaluate(async () => {
    const running = document.getAnimations().length;
    document.querySelector("dialog").dispatchEvent(new Event("cancel", { cancelable: true }));
    await new Promise((resolve) => requestAnimationFrame(resolve));
    return { running, ghosts: document.querySelectorAll(".is-leaving").length };
  });
  assert.deepEqual(facts, { running: 0, ghosts: 0 });
  await page.getByRole("link", { name: "设置", exact: true }).click();
  await page.getByRole("heading", { level: 1, name: "设置", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => document.getAnimations().length), 0);
  await context.close();
});

test("窄屏面板贴底铺满，轻拖弹回，往下拖到底就关", async () => {
  const { context, page } = await openLibrary({ viewport: { width: 400, height: 760 } });
  await page.getByRole("button", { name: "打开搜索", exact: true }).click();
  const dialog = page.locator("dialog.search-dialog");
  await dialog.waitFor();
  await settled(page);
  const box = await dialog.boundingBox();
  assert.deepEqual([Math.round(box.x), Math.round(box.width), Math.round(box.y + box.height)], [0, 400, 760]);

  await page.mouse.move(200, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(200, box.y + 60, { steps: 5 });
  assert.equal(Math.round((await dialog.boundingBox()).y - box.y), 50, "跟手");
  await page.waitForTimeout(150);
  await page.mouse.up();
  await until(async () => Math.abs((await dialog.boundingBox()).y - box.y) < 1, "弹回");

  await page.mouse.move(200, box.y + 10);
  await page.mouse.down();
  await page.mouse.move(200, box.y + 520, { steps: 8 });
  await page.mouse.up();
  await until(async () => (await page.locator("dialog").count()) === 0, "关闭");
  await until(async () => (await page.locator(".is-leaving").count()) === 0, "影子移除");
  await context.close();
});

test("开关先动再保存，连点只认最后一次，存不上就退回", async () => {
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  const page = await context.newPage();
  await page.goto(`${server.origin}/#/settings`);
  const box = page.locator(".switch input").first();
  await box.waitFor();
  const start = await box.isChecked();
  let release;
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  const calls = [];
  await page.route("**/api/modules/*/*able", async (route) => {
    calls.push(route.request().url());
    await gate;
    await route.continue();
  });
  await box.click();
  assert.equal(await box.isChecked(), !start, "请求没回来就已经切换");
  assert.equal(await box.isDisabled(), false);
  await box.click();
  await box.click();
  release();
  await page.waitForTimeout(400);
  assert.equal(await box.isChecked(), !start);
  assert.equal(calls.length, 1, "中间来回的两次不发请求");
  await page.reload();
  await box.waitFor();
  assert.equal(await box.isChecked(), !start, "已存到服务器");

  await page.unroute("**/api/modules/*/*able");
  await page.route("**/api/modules/*/*able", (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" }));
  await box.click();
  await page.getByRole("alert").waitFor();
  assert.equal(await box.isChecked(), !start, "退回");
  await context.close();
});

test("进入页面从顶部开始，后退回到原来的位置", async () => {
  const { context, page } = await openLibrary({ viewport: { width: 1280, height: 700 } });
  await page.locator(".pages tbody tr").nth(30).waitFor();
  assert.equal(await page.getByRole("button", { name: "后退", exact: true }).isDisabled(), true);
  await page.mouse.move(800, 400);
  await page.mouse.wheel(0, 700);
  await until(async () => (await page.evaluate(() => window.scrollY)) > 600, "scrolled");
  await until(async () => (await page.locator(".top-title").getAttribute("class")).includes("is-on"), "收拢标题");
  assert.equal(await page.locator(".top-title").getAttribute("data-label"), "资料");
  const place = await page.evaluate(() => window.scrollY);
  await page.locator(".pages tbody tr").nth(25).locator("a").first().click();
  await page.locator(".title-input").waitFor();
  assert.equal(await page.evaluate(() => window.scrollY), 0);
  await page.getByRole("button", { name: "后退", exact: true }).click();
  await until(async () => Math.abs((await page.evaluate(() => window.scrollY)) - place) < 2, "restored");
  await context.close();
});

test("边栏可以收起，刷新后还记得，展开后不留记录", async () => {
  const { context, page } = await openLibrary({ viewport: { width: 1280, height: 800 } });
  const nav = page.getByRole("link", { name: "设置", exact: true });
  assert.equal(await nav.isVisible(), true);
  await page.keyboard.press("Control+\\");
  await until(async () => !(await nav.isVisible()), "folded");
  assert.ok((await page.locator("#content").boundingBox()).x < 1);
  await page.reload();
  await page.getByRole("heading", { level: 1, name: "资料", exact: true }).waitFor();
  assert.equal(await nav.isVisible(), false);
  await page.getByRole("button", { name: "展开侧栏", exact: true }).click();
  await until(() => nav.isVisible(), "shown");
  assert.equal(await page.evaluate(() => window.localStorage.length), 0);
  await context.close();
});

test("触屏从左边缘拖出抽屉，往左甩关上", async () => {
  const { context, page } = await openLibrary({ viewport: { width: 400, height: 760 }, hasTouch: true, isMobile: true });
  const session = await context.newCDPSession(page);
  const touch = (type, x) => session.send("Input.dispatchTouchEvent", { type, touchPoints: type === "touchEnd" ? [] : [{ x, y: 400 }] });
  const swipe = async (from, to) => {
    await touch("touchStart", from);
    for (let step = 1; step <= 8; step += 1) {
      await touch("touchMove", from + ((to - from) * step) / 8);
    }
  };
  const nav = page.locator("#nav");
  await swipe(6, 206);
  // 触摸事件按帧处理，慢机器上最后一次移动会晚几帧到。
  await until(async () => {
    const { x } = await nav.boundingBox();
    return x < 0 && x > -120;
  }, "跟手");
  await touch("touchEnd");
  await page.getByRole("button", { name: "关闭侧栏", exact: true }).waitFor();
  await until(async () => Math.abs((await nav.boundingBox()).x) < 1, "打开");
  await swipe(250, 60);
  await touch("touchEnd");
  await page.getByRole("button", { name: "打开侧栏", exact: true }).waitFor();
  await until(async () => (await nav.evaluate((node) => getComputedStyle(node).visibility)) === "hidden", "关闭");
  await context.close();
});
