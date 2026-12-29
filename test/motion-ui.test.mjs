import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";

let server;
let browser;

before(async () => {
  server = await startLocalWorker();
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

async function settle(locator) {
  await locator.evaluate((node) => Promise.allSettled(node.getAnimations().map((animation) => animation.finished)));
}

// 在同一帧检查退场，不依赖截图时机、机器帧率或固定等待。
async function startExit(button) {
  return button.evaluate(async (node) => {
    const panel = node.closest("dialog, [data-ky-drawer]");
    node.dispatchEvent(new MouseEvent("click", { bubbles: true, detail: 1 }));
    await Promise.resolve();
    const fade = panel.getAnimations().find((animation) => animation.transitionProperty === "opacity");
    return { inert: panel.inert, duration: fade?.effect.getTiming().duration };
  });
}

async function openDrawer(row) {
  return row.evaluate(async (button) => {
    button.click();
    await Promise.resolve();
    const drawer = document.querySelector("[data-ky-drawer]");
    const move = drawer.getAnimations().find((animation) => animation.transitionProperty === "transform");
    const start = new DOMMatrix(move.effect.getKeyframes()[0].transform);
    return { x: start.e, y: start.f, duration: move.effect.getTiming().duration };
  });
}

test("普通弹窗取消时先禁用再淡出，快捷搜索与减少动态效果不等待过渡", async (t) => {
  const page = await browser.newPage({ reducedMotion: "no-preference" });
  t.after(() => page.close());
  await page.goto(server.origin + "/#/subjects");
  await page.getByLabel("科目名称").fill("数学");
  const create = page.getByRole("button", { name: "新建科目" });
  await create.hover();
  await page.mouse.down();
  await settle(create);
  assert.equal(await create.evaluate((node) => new DOMMatrix(getComputedStyle(node).transform).a), 0.96);
  await page.mouse.up();

  const trigger = page.locator(".subject-line").getByRole("button", { name: "删除" });
  await trigger.click();
  const dialog = page.locator("dialog");
  await settle(dialog);
  assert.deepEqual(await startExit(dialog.getByText("取消")), { inert: true, duration: 150 });
  await dialog.waitFor({ state: "detached" });
  assert.equal(await trigger.evaluate((node) => node === document.activeElement), true);
  await page.keyboard.press("Enter");
  await dialog.getByText("取消").focus();
  await page.keyboard.press("Enter");
  assert.equal(await dialog.count(), 0);
  assert.equal(await trigger.evaluate((node) => node === document.activeElement), true);
  await page.keyboard.press("Control+k");
  await page.locator("#search-input").waitFor();
  assert.equal(await dialog.evaluate((node) => getComputedStyle(node).transitionDuration), "0s");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });

  await page.emulateMedia({ reducedMotion: "reduce" });
  await trigger.click();
  assert.equal(await dialog.evaluate((node) => getComputedStyle(node).transitionDuration), "0s");
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "detached" });
  assert.equal(await trigger.evaluate((node) => node === document.activeElement), true);
});

test("题解抽屉退场可打断，快速切题不泄露上题答案，关闭后焦点回到题目", async (t) => {
  const page = await browser.newPage({ reducedMotion: "no-preference" });
  t.after(() => page.close());
  await page.addInitScript(() => {
    window.workbenchDesktop = { available: true, getDataDir: async () => ({ configured: true }) };
  });
  await page.route("**/api/kaoyan/model", (route) => route.fulfill({
    json: {
      enabled_subjects: ["vocab"],
      tables: { vocab: [
        { id: "a", title: "apple", body_md: "苹果" },
        { id: "b", title: "book", body_md: "书" },
      ] },
    },
  }));
  await page.goto(server.origin + "/#/skills");
  const rows = page.locator(".ky-row-button");
  const drawer = page.locator("[data-ky-drawer]");
  const close = drawer.getByRole("button", { name: "关闭" });
  assert.deepEqual(await openDrawer(rows.first()), { x: 16, y: 0, duration: 250 });
  await settle(drawer);
  await drawer.locator("[data-ky-answer-toggle]").click();
  await drawer.getByText("苹果").waitFor();

  await close.evaluate(async (button) => {
    button.click();
    await Promise.resolve();
    document.querySelectorAll(".ky-row-button")[1].click();
  });
  await drawer.getByRole("heading", { name: "book" }).waitFor();
  await settle(drawer);
  assert.equal(await drawer.locator("[data-ky-answer-toggle]").getAttribute("aria-expanded"), "false");
  assert.equal(await close.evaluate((node) => node === document.activeElement), true);
  assert.deepEqual(await startExit(close), { inert: true, duration: 150 });
  await page.emulateMedia({ reducedMotion: "reduce" });
  await drawer.waitFor({ state: "detached" });
  assert.equal(await rows.last().evaluate((node) => node === document.activeElement), true);

  await page.setViewportSize({ width: 560, height: 800 });
  await page.emulateMedia({ reducedMotion: "no-preference" });
  assert.deepEqual(await openDrawer(rows.first()), { x: 0, y: 8, duration: 250 });
  await settle(drawer);
  await close.evaluate((button) => {
    button.click();
    document.querySelector(".ky-filters input").focus();
  });
  await drawer.waitFor({ state: "detached" });
  assert.equal(await page.getByLabel("搜索题库").evaluate((node) => node === document.activeElement), true);

  await page.emulateMedia({ reducedMotion: "reduce" });
  await rows.first().click();
  assert.equal(await drawer.evaluate((node) => getComputedStyle(node).transitionDuration), "0s");
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "detached" });
  assert.equal(await rows.first().evaluate((node) => node === document.activeElement), true);
});
