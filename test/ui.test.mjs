import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";

const banned = ["数学", "英语", "政治", "专业课", "考研", "分数"];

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

async function sampleTitle(origin) {
  const response = await fetch(`${origin}/api/modules`);
  assert.equal(response.status, 200);
  const body = await response.json();
  const sample = body.modules.find((item) => item.id === "sample.ping");
  assert.ok(sample);
  assert.equal(typeof sample.title, "string");
  return sample.title;
}

async function tones(page) {
  return page.evaluate(() =>
    [1, 2, 3, 4].map((index) => getComputedStyle(document.documentElement).getPropertyValue(`--tone-${index}`).trim()),
  );
}

async function ink(page) {
  return page.evaluate(() => {
    const canvas = document.querySelector("canvas");
    if (!(canvas instanceof HTMLCanvasElement) || canvas.width === 0) {
      return null;
    }
    const context = canvas.getContext("2d");
    if (!context) {
      return null;
    }
    const data = context.getImageData(0, 0, canvas.width, canvas.height).data;
    let inkCount = 0;
    let hash = 0;
    for (let index = 0; index < data.length; index += 16) {
      const alpha = data[index + 3] ?? 0;
      if (alpha > 8) {
        inkCount += 1;
      }
      hash = (hash + (data[index] ?? 0) + (data[index + 1] ?? 0) + (data[index + 2] ?? 0) + alpha) % 1000003;
    }
    return { inkCount, hash };
  });
}

before(async () => {
  server = await startLocalWorker();
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

test("首页没有已开启模块时显示空状态", async () => {
  const disabled = await fetch(`${server.origin}/api/modules/sample.ping/disable`, { method: "POST" });
  assert.equal(disabled.status, 200);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/`);
  await until(() => page.getByText("暂无记录", { exact: true }).isVisible(), "empty board");
  assert.equal(await page.locator("main a").getAttribute("href"), "#/settings");
  const brand = (await page.locator("header").innerText()).trim();
  assert.equal((await page.title()).includes(brand), true);
  assert.ok(brand.length > 0);
  await page.locator("main a").click();
  await until(() => page.getByRole("heading", { level: 1, name: "设置", exact: true }).isVisible(), "settings");
  await page.close();
});

test("设置页打开样例开关后，清掉本地存储再刷新仍是开", async () => {
  const title = await sampleTitle(server.origin);
  await fetch(`${server.origin}/api/modules/sample.ping/disable`, { method: "POST" });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/settings`);
  const box = page.getByRole("checkbox", { name: title, exact: true });
  await until(() => box.isVisible(), "switch");
  assert.equal(await box.isChecked(), false);
  await box.focus();
  await page.keyboard.press("Space");
  await until(() => box.isChecked(), "enabled");
  await page.evaluate(() => {
    localStorage.clear();
    sessionStorage.clear();
  });
  await page.reload();
  await until(() => box.isChecked(), "still enabled");
  assert.equal(await page.evaluate(() => localStorage.length + sessionStorage.length), 0);
  await page.close();
});

test("开关可以用 Tab 聚焦，并用空格切换", async () => {
  const title = await sampleTitle(server.origin);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/settings`);
  const box = page.getByRole("checkbox", { name: title, exact: true });
  await until(() => box.isVisible(), "switch");
  const before = await box.isChecked();
  let reached = false;
  for (let step = 0; step < 15; step += 1) {
    reached = await box.evaluate((element) => element === document.activeElement);
    if (reached) {
      break;
    }
    await page.keyboard.press("Tab");
  }
  assert.equal(reached, true);
  const outline = await box.evaluate((element) => {
    const style = getComputedStyle(element);
    return { style: style.outlineStyle, width: Number.parseFloat(style.outlineWidth) };
  });
  assert.notEqual(outline.style, "none");
  assert.ok(outline.width >= 2);
  await page.keyboard.press("Space");
  await until(async () => (await box.isChecked()) !== before, "toggled");
  await page.close();
});

test("开关请求失败时保持原状态并出现提示", async () => {
  const title = await sampleTitle(server.origin);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const fail = (route) => route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
  await page.route("**/api/modules/sample.ping/enable", fail);
  await page.route("**/api/modules/sample.ping/disable", fail);
  await page.goto(`${server.origin}/#/settings`);
  const box = page.getByRole("checkbox", { name: title, exact: true });
  await until(() => box.isVisible(), "switch");
  const before = await box.isChecked();
  await box.focus();
  await page.keyboard.press("Space");
  const alert = page.getByRole("alert");
  await until(() => alert.isVisible(), "alert");
  assert.equal((await alert.innerText()).trim().length > 0, true);
  assert.equal(await box.isChecked(), before);
  await page.close();
});

test("减少动效时粒子不动画，允许动效时粒子会动", async () => {
  const still = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: "reduce",
  });
  const stillPage = await still.newPage();
  await stillPage.goto(`${server.origin}/#/`);
  await until(async () => {
    const sample = await ink(stillPage);
    return sample !== null && sample.inkCount > 0;
  }, "static particles");
  const first = await ink(stillPage);
  await new Promise((resolve) => setTimeout(resolve, 400));
  const second = await ink(stillPage);
  assert.equal(second.hash, first.hash);
  assert.equal(
    await stillPage.locator(".bg i").first().evaluate((element) => getComputedStyle(element).animationName),
    "none",
  );
  await still.close();

  const moving = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: "no-preference",
  });
  const movingPage = await moving.newPage();
  await movingPage.goto(`${server.origin}/#/`);
  await until(async () => {
    const sample = await ink(movingPage);
    return sample !== null && sample.inkCount > 0;
  }, "moving particles");
  const start = await ink(movingPage);
  await until(async () => {
    const next = await ink(movingPage);
    return next !== null && next.hash !== start.hash;
  }, "particles moved");
  assert.notEqual(
    await movingPage.locator(".bg i").first().evaluate((element) => getComputedStyle(element).animationName),
    "none",
  );
  const hidden = await movingPage.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
    document.dispatchEvent(new Event("visibilitychange"));
    return document.hidden === true;
  });
  assert.equal(hidden, true);
  const frozen = await ink(movingPage);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal((await ink(movingPage)).hash, frozen.hash);
  assert.equal(
    await movingPage.locator(".bg i").first().evaluate((element) => getComputedStyle(element).animationPlayState),
    "paused",
  );
  await movingPage.evaluate(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => false });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "visible" });
    document.dispatchEvent(new Event("visibilitychange"));
  });
  await until(async () => {
    const next = await ink(movingPage);
    return next !== null && next.hash !== frozen.hash;
  }, "particles resumed");
  await moving.close();

  const background = await browser.newContext({
    viewport: { width: 1280, height: 800 },
    reducedMotion: "no-preference",
  });
  const backgroundPage = await background.newPage();
  await backgroundPage.addInitScript(() => {
    Object.defineProperty(document, "hidden", { configurable: true, get: () => true });
    Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" });
  });
  await backgroundPage.goto(`${server.origin}/#/`);
  await until(async () => {
    const sample = await ink(backgroundPage);
    return sample !== null && sample.inkCount > 0;
  }, "background particles");
  const parked = await ink(backgroundPage);
  await new Promise((resolve) => setTimeout(resolve, 400));
  assert.equal((await ink(backgroundPage)).hash, parked.hash);
  assert.equal(
    await backgroundPage.locator(".bg i").first().evaluate((element) => getComputedStyle(element).animationPlayState),
    "paused",
  );
  await background.close();
});

test("560 及更窄时侧栏收成按钮，断点会收窄侧栏", async () => {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 } });
  await page.goto(`${server.origin}/#/`);
  await until(() => page.getByRole("link", { name: "资料", exact: true }).isVisible(), "nav");
  const tops = await page.locator("nav a").evaluateAll((anchors) => anchors.map((anchor) => anchor.getBoundingClientRect().top));
  assert.ok(tops[1] > tops[0], "nav links stack");
  const wide = await page.locator("nav").evaluate((element) => element.getBoundingClientRect().width);
  await page.setViewportSize({ width: 900, height: 800 });
  const mid = await page.locator("nav").evaluate((element) => element.getBoundingClientRect().width);
  await page.setViewportSize({ width: 700, height: 800 });
  const compact = await page.locator("nav").evaluate((element) => element.getBoundingClientRect().width);
  assert.ok(wide > mid + 8, `1000 breakpoint ${wide} -> ${mid}`);
  assert.ok(mid > compact + 8, `760 breakpoint ${mid} -> ${compact}`);

  await page.setViewportSize({ width: 560, height: 800 });
  const toggleAt560 = page.getByRole("button", { name: "打开侧栏", exact: true });
  await until(() => toggleAt560.isVisible(), "toggle at 560");
  await until(async () => !(await page.getByRole("link", { name: "资料", exact: true }).isVisible()), "sidebar collapsed at 560");
  await until(async () => (await page.locator(".side").evaluate((element) => getComputedStyle(element).visibility)) === "hidden", "sidebar visibility at 560");
  assert.equal(await page.locator(".side").evaluate((element) => getComputedStyle(element).visibility), "hidden");

  await page.setViewportSize({ width: 540, height: 800 });
  const menu = page.getByRole("button", { name: "打开侧栏", exact: true });
  await until(() => menu.isVisible(), "menu button");
  await until(async () => !(await page.getByRole("link", { name: "资料", exact: true }).isVisible()), "nav hidden");
  await until(async () => (await page.locator(".side").evaluate((element) => getComputedStyle(element).visibility)) === "hidden", "sidebar visibility at 540");
  assert.equal(await page.locator(".side").evaluate((element) => getComputedStyle(element).visibility), "hidden");
  let reached = false;
  for (let step = 0; step < 8; step += 1) {
    reached = await menu.evaluate((element) => element === document.activeElement);
    if (reached) {
      break;
    }
    await page.keyboard.press("Tab");
  }
  assert.equal(reached, true);
  await page.keyboard.press("Enter");
  await until(() => page.getByRole("link", { name: "资料", exact: true }).isVisible(), "menu opened");
  await page.keyboard.press("Escape");
  await until(async () => !(await page.getByRole("link", { name: "资料", exact: true }).isVisible()), "menu closed");
  await until(() => menu.evaluate((element) => element === document.activeElement), "focus returned to toggle");
  await page.close();
});

test("坏地址不会让整页变空白", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/%`);
  await until(() => page.getByRole("link", { name: "首页", exact: true }).isVisible(), "nav");
  assert.equal((await page.locator("main").innerText()).trim().length > 0, true);
  await page.getByRole("link", { name: "首页", exact: true }).click();
  await until(() => page.getByRole("heading", { level: 1, name: "首页", exact: true }).isVisible(), "home");
  await page.close();
});

test("出错的页面被接住，其他导航仍可用", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/fault`);
  const alert = page.getByRole("alert");
  await until(() => alert.isVisible(), "boundary");
  assert.equal((await alert.innerText()).trim().length > 0, true);
  assert.equal(await page.getByRole("link", { name: "首页", exact: true }).isVisible(), true);
  await page.getByRole("link", { name: "首页", exact: true }).click();
  await until(() => page.getByRole("heading", { level: 1, name: "首页", exact: true }).isVisible(), "home");
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.close();
});

test("页面上没有科目名、分数或数字假数据", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/`);
  await until(() => page.locator("nav a").count().then((count) => count >= 6), "nav");
  const links = await page.locator("nav a").evaluateAll((anchors) =>
    anchors.map((anchor) => ({
      href: anchor.getAttribute("href"),
      label: anchor.textContent?.trim() ?? "",
    })),
  );
  assert.deepEqual(
    links.map((link) => link.label),
    ["首页", "今天", "趋势", "薄弱点", "资料", "设置"],
  );
  for (const link of links) {
    await page.goto(new URL(link.href, `${server.origin}/`).toString());
    await until(
      () => page.getByRole("heading", { level: 1, name: link.label, exact: true }).isVisible(),
      link.label,
    );
    await until(async () => (await page.locator("main [role=status]").count()) === 0, "ready");
    const text = await page.locator("body").innerText();
    for (const word of banned) {
      assert.equal(text.includes(word), false, word);
    }
    assert.equal(/\d/.test(text), false, text);
    assert.equal(await page.locator("canvas").count(), link.label === "首页" ? 1 : 0);
  }
  await page.close();
});

test("配色变量跟随系统，并且不写成科目名", async () => {
  const light = await browser.newContext({ colorScheme: "light", viewport: { width: 800, height: 600 } });
  const lightPage = await light.newPage();
  await lightPage.goto(`${server.origin}/#/`);
  assert.deepEqual(await tones(lightPage), ["#3b6fe0", "#22a36b", "#e0663a", "#0f9a96"]);
  assert.equal(await lightPage.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(255, 255, 255)");
  await light.close();

  const dark = await browser.newContext({ colorScheme: "dark", viewport: { width: 800, height: 600 } });
  const darkPage = await dark.newPage();
  await darkPage.goto(`${server.origin}/#/`);
  assert.deepEqual(await tones(darkPage), ["#5f8ae8", "#2ea872", "#de6c38", "#1fa39e"]);
  assert.equal(await darkPage.evaluate(() => getComputedStyle(document.body).backgroundColor), "rgb(14, 19, 26)");
  const css = await darkPage.evaluate(() => [...document.styleSheets].flatMap((sheet) => [...sheet.cssRules].map((rule) => rule.cssText)).join("\n"));
  for (const word of ["math", "eng", "pol", "mse", "数学", "英语", "政治"]) {
    assert.equal(css.toLowerCase().includes(word), false, word);
  }
  await dark.close();
});

test("重点色保存后刷新仍在，过浅的颜色不会拿来画线", async () => {
  const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, colorScheme: "light" });
  await page.goto(`${server.origin}/#/settings`);
  await until(() => page.getByRole("heading", { level: 1, name: "设置", exact: true }).isVisible(), "settings");
  await until(async () => (await page.locator("main [role=status]").count()) === 0, "ready");
  const indigo = page.getByRole("radio", { name: "靛蓝", exact: true });
  await until(() => indigo.isVisible(), "accent");
  await indigo.check();
  await until(
    () => page.locator("html").evaluate((root) => getComputedStyle(root).getPropertyValue("--accent").trim() === "#1d4e89"),
    "painted",
  );
  await until(
    () => page.locator("html").evaluate((root) => getComputedStyle(root).getPropertyValue("--accent-ink").trim() === "#1d4e89"),
    "line uses accent",
  );
  await page.reload();
  await until(() => page.getByRole("radio", { name: "靛蓝", exact: true }).isChecked(), "kept");

  await page.locator('input[type="color"]').fill("#f4f6fa");
  await until(
    () => page.locator("html").evaluate((root) => getComputedStyle(root).getPropertyValue("--accent-ink").trim() === "#000000"),
    "line falls back",
  );
  await until(
    () => page.locator("html").evaluate((root) => getComputedStyle(root).getPropertyValue("--on-accent").trim() === "#000000"),
    "ink on pale fill",
  );
  const inkRadio = page.getByRole("radio", { name: "墨黑", exact: true });
  for (let step = 0; step < 20; step += 1) {
    if (await inkRadio.evaluate((element) => element === document.activeElement)) {
      break;
    }
    await page.keyboard.press("Tab");
  }
  assert.equal(await inkRadio.evaluate((element) => element === document.activeElement), true);
  assert.equal(await inkRadio.evaluate((element) => getComputedStyle(element).outlineColor), "rgb(0, 0, 0)");
  await page.reload();
  await until(
    () => page.locator('input[type="color"]').evaluate((element) => element.value === "#f4f6fa"),
    "custom kept",
  );
  assert.equal(await page.getByRole("radio", { name: "靛蓝", exact: true }).isChecked(), false);

  const dark = await browser.newContext({ colorScheme: "dark", viewport: { width: 1100, height: 800 } });
  const darkPage = await dark.newPage();
  await darkPage.goto(`${server.origin}/#/settings`);
  await until(() => darkPage.locator('input[type="color"]').evaluate((element) => element.value === "#f4f6fa"), "dark kept");
  await darkPage.locator('input[type="color"]').fill("#0e131a");
  await until(
    () => darkPage.locator("html").evaluate((root) => getComputedStyle(root).getPropertyValue("--accent-ink").trim() === "#ffffff"),
    "dark line falls back",
  );
  await dark.close();
  await page.close();
});

test("从侧栏打开视图后焦点留在内容区", async () => {
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/`);
  await until(() => page.getByRole("heading", { level: 1, name: "首页", exact: true }).isVisible(), "home");
  for (const name of ["今天", "趋势", "薄弱点", "资料"]) {
    assert.equal(await page.locator("main").getByRole("button", { name, exact: true }).count(), 0, name);
  }
  const today = page.getByRole("link", { name: "今天", exact: true });
  await until(() => today.isVisible(), "nav");
  await today.focus();
  await page.keyboard.press("Enter");
  await until(() => page.getByRole("heading", { level: 1, name: "今天", exact: true }).isVisible(), "today");
  assert.equal(await page.evaluate(() => document.activeElement?.id), "content");
  assert.equal(await page.locator("main").getByRole("button", { name: "今天", exact: true }).count(), 0);
  await page.close();
});

test("恢复默认后刷新仍是黑白，且不改其他用户", async () => {
  const otherSaved = await fetch(`${server.origin}/api/preferences`, {
    method: "PUT",
    headers: {
      "content-type": "application/json",
      "x-workbench-test-user": "usr_test_b",
    },
    body: JSON.stringify({ accent: "#b42318" }),
  });
  assert.equal(otherSaved.status, 200);

  const page = await browser.newPage({ viewport: { width: 1100, height: 800 }, colorScheme: "light" });
  await page.goto(`${server.origin}/#/settings`);
  await until(() => page.getByRole("heading", { level: 1, name: "设置", exact: true }).isVisible(), "settings");
  await until(async () => (await page.locator("main [role=status]").count()) === 0, "ready");
  const indigo = page.getByRole("radio", { name: "靛蓝", exact: true });
  await until(() => indigo.isVisible(), "accent");
  await indigo.check();
  await until(
    () => page.locator("html").evaluate((root) => getComputedStyle(root).getPropertyValue("--accent").trim() === "#1d4e89"),
    "painted",
  );

  const reset = page.getByRole("radio", { name: "恢复默认（黑白）", exact: true });
  assert.equal(await reset.isVisible(), true);
  await indigo.focus();
  for (let step = 0; step < 8; step += 1) {
    if (await reset.evaluate((element) => element === document.activeElement)) {
      break;
    }
    await page.keyboard.press("ArrowDown");
  }
  assert.equal(await reset.evaluate((element) => element === document.activeElement), true);
  assert.equal(await reset.isChecked(), true);
  await until(async () => {
    const response = await fetch(`${server.origin}/api/preferences`);
    return response.ok && (await response.json()).accent === null;
  }, "stored default");
  await until(
    () => page.locator("html").evaluate((root) => getComputedStyle(root).getPropertyValue("--accent").trim() === "#000000"),
    "painted default",
  );
  await until(
    () => page.locator("html").evaluate((root) => getComputedStyle(root).getPropertyValue("--accent-ink").trim() === "#000000"),
    "line default",
  );

  await page.reload();
  await until(() => page.getByRole("radio", { name: "恢复默认（黑白）", exact: true }).isChecked(), "still default");
  await until(
    () => page.locator("html").evaluate((root) => getComputedStyle(root).getPropertyValue("--accent").trim() === "#000000"),
    "still painted default",
  );
  assert.equal(await page.getByRole("radio", { name: "靛蓝", exact: true }).isChecked(), false);
  const dark = await browser.newContext({ colorScheme: "dark", viewport: { width: 1100, height: 800 } });
  const darkPage = await dark.newPage();
  await darkPage.goto(`${server.origin}/#/settings`);
  await until(() => darkPage.getByRole("radio", { name: "恢复默认（黑白）", exact: true }).isChecked(), "dark default");
  await until(
    () => darkPage.locator("html").evaluate((root) => getComputedStyle(root).getPropertyValue("--accent").trim() === "#ffffff"),
    "dark paint follows ink",
  );
  await dark.close();
  const mine = await fetch(`${server.origin}/api/preferences`);
  assert.deepEqual(await mine.json(), { accent: null });
  const other = await fetch(`${server.origin}/api/preferences`, {
    headers: { "x-workbench-test-user": "usr_test_b" },
  });
  assert.deepEqual(await other.json(), { accent: "#b42318" });
  await page.close();
});
