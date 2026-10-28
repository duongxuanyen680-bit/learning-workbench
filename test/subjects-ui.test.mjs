import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";

const HEADER = { "content-type": "application/json", "x-workbench-test-user": "usr_test_a" };
const CLOCK = "x-workbench-test-now";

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

async function api(pathname, options = {}) {
  const headers = { ...HEADER, ...(options.headers ?? {}) };
  const response = await fetch(`${server.origin}${pathname}`, { ...options, headers });
  const text = await response.text();
  const parsed = text === "" ? null : JSON.parse(text);
  return { status: response.status, body: parsed, text };
}

async function reset() {
  const result = await api("/api/x-workbench-test-review-reset", { method: "POST" });
  assert.equal(result.status, 200, result.text);
}

async function createSubject(name) {
  const result = await api("/api/review/subjects", {
    method: "POST",
    headers: { [CLOCK]: "1700000000000" },
    body: JSON.stringify({ name }),
  });
  assert.equal(result.status, 201, result.text);
  return result.body;
}

async function createItem(fields) {
  const result = await api("/api/review/items", {
    method: "POST",
    headers: { [CLOCK]: "1700000000000" },
    body: JSON.stringify({ kind: "mistake", source: null, subjectId: null, ...fields }),
  });
  assert.equal(result.status, 201, result.text);
  return result.body;
}

before(async () => {
  server = await startLocalWorker();
  browser = await launchBrowser();
});

after(async () => {
  await browser?.close();
  await server?.stop();
});

test("不归类固定在顶部且不能改，点进去筛出一条空科目和一条悬空科目", async () => {
  await reset();
  await api("/api/review/library", { method: "POST", headers: { [CLOCK]: "1700000000000" } });
  const subject = await createSubject("数学");
  const empty = await createItem({ source: "空行", subjectId: null });
  const dangling = await createItem({ source: "悬空行", subjectId: subject.id });
  const planted = await api("/api/x-workbench-test-review-dangle", {
    method: "POST",
    body: JSON.stringify({ itemId: dangling.id, subjectId: "subj_missing" }),
  });
  assert.equal(planted.status, 200, planted.text);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/subjects`);
  await until(() => page.getByRole("heading", { level: 1, name: "科目", exact: true }).isVisible(), "subjects");
  const entry = page.getByRole("link", { name: "不归类（2 条）" });
  await until(() => entry.isVisible(), "uncategorized");
  assert.equal(await page.getByRole("button", { name: "改名" }).count(), 1);
  await entry.click();
  await until(() => page.getByText("科目：不归类", { exact: true }).isVisible(), "filter");
  await until(() => page.getByText("空行", { exact: true }).isVisible(), "empty row");
  await until(() => page.getByText("悬空行", { exact: true }).isVisible(), "dangling row");
  assert.equal(await page.getByText("subj_missing").count(), 0);
  await page.close();
});

test("改色菜单里恢复自动和灰色看得出不同", async () => {
  await reset();
  await createSubject("数学");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/subjects`);
  await until(() => page.getByRole("button", { name: "改色" }).isVisible(), "color");
  await page.getByRole("button", { name: "改色" }).click();
  const auto = page.getByRole("menuitem", { name: "恢复自动" });
  const gray = page.getByRole("menuitem", { name: "灰色" });
  await until(() => auto.isVisible(), "auto");
  await until(() => gray.isVisible(), "gray");
  const colors = await page.evaluate(() => {
    const swatch = (name) => {
      const item = [...document.querySelectorAll("[role=menuitem]")].find((node) => node.textContent?.includes(name));
      const chip = item?.querySelector(".subject-swatch");
      return chip ? getComputedStyle(chip).backgroundColor : "";
    };
    return { auto: swatch("恢复自动"), gray: swatch("灰色") };
  });
  assert.notEqual(colors.auto, colors.gray);
  await page.close();
});

test("粘贴带换行的名字会显示控制字符提示", async () => {
  await reset();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/subjects`);
  await until(() => page.getByLabel("科目名称").isVisible(), "name");
  await page.getByLabel("科目名称").evaluate((element) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(element, "甲\n乙");
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.getByRole("button", { name: "新建科目" }).click();
  const alert = page.getByRole("alert");
  await until(() => alert.isVisible(), "alert");
  assert.equal((await alert.innerText()).includes("名称里不能有换行或控制字符"), true);
  await page.close();
});

test("科目库页面不出现数据库和序号", async () => {
  await reset();
  await createSubject("数学");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/subjects`);
  await until(() => page.getByRole("heading", { level: 1, name: "科目", exact: true }).isVisible(), "subjects");
  await until(() => page.getByText("数学", { exact: true }).isVisible(), "row");
  const text = await page.locator("body").innerText();
  assert.equal(text.includes("数据库"), false);
  assert.equal(text.includes("序号"), false);
  await page.close();
});

test("有复习行时对话框写明移到不归类且到期日和档位不变，删后提示用 movedCount", async () => {
  await reset();
  await api("/api/review/library", { method: "POST", headers: { [CLOCK]: "1700000000000" } });
  const subject = await createSubject("数学");
  await createItem({ subjectId: subject.id, source: "一行" });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/subjects`);
  await until(() => page.getByRole("button", { name: "删除" }).isVisible(), "delete");
  await page.getByRole("button", { name: "删除" }).click();
  const dialog = page.getByRole("dialog");
  await until(() => dialog.isVisible(), "dialog");
  const copy = await dialog.innerText();
  assert.equal(copy.includes("将 1 条复习行移到不归类"), true);
  assert.equal(copy.includes("到期日和档位不变"), true);
  await dialog.getByRole("button", { name: "移到不归类后删除" }).click();
  const status = page.getByRole("status");
  await until(() => status.isVisible(), "status");
  assert.equal((await status.innerText()).includes("已将 1 条复习行移到不归类"), true);
  await page.close();
});

test("没有行被移动时提示科目已删除且没有需要移动的复习行", async () => {
  await reset();
  await api("/api/review/library", { method: "POST", headers: { [CLOCK]: "1700000000000" } });
  const subject = await createSubject("数学");
  const item = await createItem({ subjectId: subject.id, source: "一行" });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/subjects`);
  await until(() => page.getByRole("button", { name: "删除" }).isVisible(), "delete");
  await page.getByRole("button", { name: "删除" }).click();
  const dialog = page.getByRole("dialog");
  await until(() => dialog.isVisible(), "dialog");
  const moved = await api(`/api/review/items/${item.id}`, {
    method: "PATCH",
    body: JSON.stringify({ subjectId: null }),
  });
  assert.equal(moved.status, 200, moved.text);
  await dialog.getByRole("button", { name: "移到不归类后删除" }).click();
  const status = page.getByRole("status");
  await until(() => status.isVisible(), "status");
  const text = await status.innerText();
  assert.equal(text.includes("科目已删除，没有需要移动的复习行"), true);
  assert.equal(text.includes("已移动 0 条"), false);
  await page.close();
});

test("零条复习行用不可恢复的确认文案，且不写移到不归类", async () => {
  await reset();
  await createSubject("数学");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/subjects`);
  await until(() => page.getByRole("button", { name: "删除" }).isVisible(), "delete");
  await page.getByRole("button", { name: "删除" }).click();
  const dialog = page.getByRole("dialog");
  await until(() => dialog.isVisible(), "dialog");
  const copy = await dialog.innerText();
  assert.equal(copy.includes("这个科目下没有复习行，删除后不可恢复"), true);
  assert.equal(copy.includes("移到不归类"), false);
  await page.close();
});

test("再次删除得到 404 时不弹错，列表里该科消失", async () => {
  await reset();
  const subject = await createSubject("数学");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/subjects`);
  await until(() => page.getByRole("button", { name: "删除" }).isVisible(), "delete");
  await page.getByRole("button", { name: "删除" }).click();
  const dialog = page.getByRole("dialog");
  await until(() => dialog.isVisible(), "dialog");
  const removed = await api(`/api/review/subjects/${subject.id}`, { method: "DELETE" });
  assert.equal(removed.status, 200, removed.text);
  await dialog.getByRole("button", { name: "删除" }).click();
  await until(async () => (await page.getByText("数学", { exact: true }).count()) === 0, "gone");
  assert.equal(await page.getByRole("alert").count(), 0);
  await page.close();
});

test("下拉只有不归类和科目，悬空行选中不归类", async () => {
  await reset();
  await api("/api/review/library", { method: "POST", headers: { [CLOCK]: "1700000000000" } });
  const subject = await createSubject("数学");
  const dangling = await createItem({ source: "悬空行", subjectId: subject.id });
  const planted = await api("/api/x-workbench-test-review-dangle", {
    method: "POST",
    body: JSON.stringify({ itemId: dangling.id, subjectId: "subj_missing" }),
  });
  assert.equal(planted.status, 200, planted.text);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/review/uncategorized`);
  await until(() => page.getByText("悬空行", { exact: true }).isVisible(), "row");
  const picker = page.getByRole("button", { name: "科目 悬空行" });
  await until(() => picker.isVisible(), "picker");
  assert.equal((await picker.innerText()).includes("不归类"), true);
  await picker.click();
  const options = page.getByRole("option");
  await until(async () => (await options.count()) >= 2, "options");
  const labels = await options.allInnerTexts();
  assert.equal(labels.some((label) => label.includes("不归类")), true);
  assert.equal(labels.some((label) => label.includes("数学")), true);
  assert.equal(labels.some((label) => label.includes("subj_missing")), false);
  await page.close();
});

test("打开下拉而不改选不发 PATCH", async () => {
  await reset();
  await api("/api/review/library", { method: "POST", headers: { [CLOCK]: "1700000000000" } });
  const subject = await createSubject("数学");
  await createItem({ source: "一行", subjectId: subject.id });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const patches = [];
  page.on("request", (request) => {
    if (request.method() === "PATCH") {
      patches.push(request.url());
    }
  });
  await page.goto(`${server.origin}/#/review`);
  await until(() => page.getByRole("button", { name: "科目 一行" }).isVisible(), "picker");
  await page.getByRole("button", { name: "科目 一行" }).click();
  await until(() => page.getByRole("option", { name: "不归类" }).isVisible(), "option");
  await page.keyboard.press("Escape");
  const started = performance.now();
  while (performance.now() - started < 200) {
    if (patches.length > 0) {
      break;
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  assert.deepEqual(patches, []);
  await page.close();
});

test("主动选不归类会把科目写成空", async () => {
  await reset();
  await api("/api/review/library", { method: "POST", headers: { [CLOCK]: "1700000000000" } });
  const subject = await createSubject("数学");
  const item = await createItem({ source: "一行", subjectId: subject.id });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/review`);
  await until(() => page.getByRole("button", { name: "科目 一行" }).isVisible(), "picker");
  await page.getByRole("button", { name: "科目 一行" }).click();
  await page.getByRole("option", { name: "不归类" }).click();
  await until(async () => {
    const reread = await api(`/api/review/items/${item.id}`);
    return reread.body?.subjectId === null;
  }, "cleared");
  await page.close();
});

test("设定和清空目标日期", async () => {
  await reset();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/settings`);
  await until(() => page.getByLabel("目标名称").isVisible(), "goal");
  await page.getByLabel("目标名称").fill("初试");
  await page.getByLabel("目标日期").fill("2027-12-20");
  await page.getByRole("button", { name: "设定" }).click();
  await until(async () => {
    const goal = await api("/api/settings/goal");
    return goal.body?.goal?.name === "初试" && goal.body?.goal?.on === "2027-12-20";
  }, "saved");
  await page.getByRole("button", { name: "清空" }).click();
  await until(async () => {
    const goal = await api("/api/settings/goal");
    return goal.body?.goal === null;
  }, "cleared");
  await page.close();
});

test("目标日期缺一项时提示要一起填写", async () => {
  await reset();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/settings`);
  await until(() => page.getByLabel("目标名称").isVisible(), "goal");
  await page.getByLabel("目标名称").fill("初试");
  await page.getByRole("button", { name: "设定" }).click();
  const alert = page.getByRole("alert");
  await until(() => alert.isVisible(), "alert");
  assert.equal((await alert.innerText()).includes("名称和日期要一起填写，或一起留空"), true);
  await page.close();
});

test("目标日期无效时提示日期无效", async () => {
  await reset();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.route("**/api/settings/goal", async (route) => {
    if (route.request().method() === "PUT") {
      const payload = JSON.parse(route.request().postData() ?? "{}");
      if (payload.goal_on === "2026-02-30") {
        await route.fulfill({
          status: 400,
          contentType: "application/json",
          body: JSON.stringify({ error: { code: "goal_date_invalid", message: "Goal date is invalid" } }),
        });
        return;
      }
    }
    await route.continue();
  });
  await page.goto(`${server.origin}/#/settings`);
  await until(() => page.getByLabel("目标名称").isVisible(), "goal");
  await page.getByLabel("目标名称").fill("初试");
  await page.getByLabel("目标日期").evaluate((element) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(element, "2026-02-30");
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.getByRole("button", { name: "设定" }).click();
  const alert = page.getByRole("alert");
  await until(() => alert.isVisible(), "alert");
  assert.equal((await alert.innerText()).includes("日期无效"), true);
  await page.close();
});

test("目标名称含控制字符时提示不能有换行", async () => {
  await reset();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/settings`);
  await until(() => page.getByLabel("目标名称").isVisible(), "goal");
  await page.getByLabel("目标名称").evaluate((element) => {
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set;
    setter?.call(element, "初\n试");
    element.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await page.getByLabel("目标日期").fill("2027-12-20");
  await page.getByRole("button", { name: "设定" }).click();
  const alert = page.getByRole("alert");
  await until(() => alert.isVisible(), "alert");
  assert.equal((await alert.innerText()).includes("名称里不能有换行或控制字符"), true);
  await page.close();
});

test("目标名称超长时提示最多 40 个字", async () => {
  await reset();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.goto(`${server.origin}/#/settings`);
  await until(() => page.getByLabel("目标名称").isVisible(), "goal");
  await page.getByLabel("目标名称").fill("a".repeat(41));
  await page.getByLabel("目标日期").fill("2027-12-20");
  await page.getByRole("button", { name: "设定" }).click();
  const alert = page.getByRole("alert");
  await until(() => alert.isVisible(), "alert");
  assert.equal((await alert.innerText()).includes("名称最多 40 个字"), true);
  await page.close();
});

test("目标日期不提交时刻", async () => {
  await reset();
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let payload = null;
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().includes("/api/settings/goal")) {
      payload = JSON.parse(request.postData() ?? "{}");
    }
  });
  await page.goto(`${server.origin}/#/settings`);
  await until(() => page.getByLabel("目标名称").isVisible(), "goal");
  await page.getByLabel("目标名称").fill("初试");
  await page.getByLabel("目标日期").fill("2027-12-20");
  await page.getByRole("button", { name: "设定" }).click();
  await until(() => payload !== null, "put");
  assert.deepEqual(Object.keys(payload).sort(), ["goal_name", "goal_on"]);
  assert.equal(payload.goal_on, "2027-12-20");
  await page.close();
});
