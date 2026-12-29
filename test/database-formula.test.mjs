import assert from "node:assert/strict";
import { mkdir, rm } from "node:fs/promises";
import path from "node:path";
import { after, before, test } from "node:test";
import { launchBrowser } from "../scripts/browser.mjs";
import { startLocalWorker } from "../scripts/local-worker.mjs";
import { createTestArtifactsDir, shouldKeepTestArtifacts } from "../scripts/test-helpers.mjs";

const shotDir = createTestArtifactsDir("database-formula");
const rootShot = shotDir;

let server;
let browser;

async function until(check, message, ms = 12000) {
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
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  throw new Error(last ? `${message}: ${last}` : message);
}

async function sideSettled(page) {
  await until(
    async () => page.locator("nav.side").evaluate((node) => getComputedStyle(node).visibility === "hidden"),
    "窄屏侧栏收起",
  );
}

async function api(pathname, options = {}) {
  const response = await fetch(`${server.origin}${pathname}`, {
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

async function createDatabase(pageId) {
  const result = await api("/api/databases", {
    method: "POST",
    body: JSON.stringify({ pageId, placement: "page" }),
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
  return result;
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

async function chooseSelect(page, locator, label) {
  await locator.focus();
  const count = await locator.locator("option").count();
  for (const key of ["ArrowDown", "ArrowUp"]) {
    for (let step = 0; step < count + 2; step += 1) {
      const current = await locator.evaluate((node) => node.options[node.selectedIndex]?.label ?? "");
      if (current === label) {
        return;
      }
      await page.keyboard.press(key);
    }
  }
  throw new Error(`未选中 ${label}`);
}

async function assertOnePrimary(page) {
  const primary = page.locator("main .primary");
  assert.equal(await primary.count(), 1);
  assert.equal((await primary.innerText()).trim(), "新建");
}

async function dialogSnapshot(dialog) {
  return dialog.evaluate((node) => {
    const active = document.activeElement;
    const selects = [...node.querySelectorAll("select")].map((select) => ({
      label: select.getAttribute("aria-label"),
      value: select.value,
      selectedLabel: select.options[select.selectedIndex]?.label ?? "",
      open: select.matches(":open"),
    }));
    return {
      active: active instanceof Element ? (active.textContent || "").trim().slice(0, 40) : null,
      selects,
      alerts: [...node.querySelectorAll("[role=alert]")].map((el) => (el.textContent || "").trim()),
    };
  });
}

async function holdPassiveEffects(page) {
  await page.addInitScript(() => {
    const Native = window.MessageChannel;
    window.MessageChannel = function DelayedChannel() {
      const channel = new Native();
      const post = channel.port2.postMessage.bind(channel.port2);
      channel.port2.postMessage = (data) => {
        const wait = Number(window.__delayScheduler) || 0;
        if (wait === 0) {
          post(data);
        } else {
          setTimeout(() => post(data), wait);
        }
      };
      return channel;
    };
  });
}

function block(id, parentBlockId, sortKey, type) {
  return { id, parentBlockId, sortKey, type, props: {}, content: null, baseVersion: null };
}

before(async () => {
  server = await startLocalWorker();
  browser = await launchBrowser();
  await mkdir(shotDir, { recursive: true });
  await mkdir(rootShot, { recursive: true });
});

after(async () => {
  await browser?.close();
  await server?.stop();
  if (!shouldKeepTestArtifacts()) await rm(shotDir, { recursive: true, force: true });
});

test("键盘建立双向关联后两边都看得到标题，清空后两边都空，单向不会给对方加列", async () => {
  const sideA = await createPage("甲方");
  const sideB = await createPage("乙方");
  const databaseA = await createDatabase(sideA.id);
  const databaseB = await createDatabase(sideB.id);
  await addRow(databaseA.id, "甲行");
  await addRow(databaseB.id, "乙行");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, sideA.id);
    await page.getByRole("link", { name: "甲行", exact: true }).waitFor();
    await page.getByRole("button", { name: "新列", exact: true }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "新列" });
    await dialog.getByLabel("列名").waitFor();
    await assertOnePrimary(page);
    await page.keyboard.type("关联");
    await page.keyboard.press("Tab");
    await chooseSelect(page, dialog.getByLabel("列类型"), "关联");
    const target = dialog.getByLabel("目标库");
    await until(async () => (await target.locator("option").allInnerTexts()).includes("乙方"), "目标库");
    const labels = await target.locator("option").allInnerTexts();
    assert.equal(labels.includes("甲方"), true);
    assert.equal(labels.includes("乙方"), true);
    await chooseSelect(page, target, "乙方");
    const mirror = dialog.getByRole("checkbox", { name: "在对方也显示" });
    await mirror.focus();
    assert.equal(await mirror.isChecked(), true);
    await until(async () => (await dialog.getByText("勾上后，对方那一行也会连回来。", { exact: true }).count()) === 1, "双向说明");
    // 弹窗滑入途中位置带小数，40px 会量成 39.99997。停下来再量。
    await page.evaluate(() => Promise.all(document.getAnimations().map((item) => item.finished.catch(() => undefined))));
    const hit = await dialog.locator(".db-choice").first().boundingBox();
    assert.ok(hit && hit.height >= 40, `关联热区 ${hit?.height}`);
    await page.keyboard.press("Tab");
    await page.keyboard.press("Tab");
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("columnheader", { name: "关联", exact: true }).waitFor();

    const opener = page.getByRole("button", { name: "关联 甲行 选择要关联的行" });
    await opener.focus();
    await page.keyboard.press("Enter");
    const picker = page.getByRole("dialog", { name: "关联" });
    await assertOnePrimary(page);
    const rowBox = picker.getByRole("checkbox", { name: "乙行", exact: true });
    await rowBox.focus();
    await page.keyboard.press("Space");
    assert.equal(await rowBox.isChecked(), true);
    await picker.getByRole("button", { name: "保存", exact: true }).focus();
    await page.keyboard.press("Enter");
    await picker.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "关联 甲行 乙行" }).waitFor();

    await openLibrary(page, sideB.id);
    await page.getByRole("button", { name: "关联 乙行 甲行" }).waitFor();
    const headersBefore = (await page.getByRole("columnheader").allInnerTexts()).map((text) => text.trim());

    await openLibrary(page, sideA.id);
    await page.getByRole("button", { name: "关联 甲行 乙行" }).focus();
    await page.keyboard.press("Enter");
    const clearing = page.getByRole("dialog", { name: "关联" });
    const checked = clearing.getByRole("checkbox", { name: "乙行", exact: true });
    await checked.focus();
    await page.keyboard.press("Space");
    assert.equal(await checked.isChecked(), false);
    await clearing.getByRole("button", { name: "保存", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("button", { name: "关联 甲行 选择要关联的行" }).waitFor();
    await openLibrary(page, sideB.id);
    await page.getByRole("button", { name: "关联 乙行 选择要关联的行" }).waitFor();

    await openLibrary(page, sideA.id);
    await page.getByRole("button", { name: "新列", exact: true }).focus();
    await page.keyboard.press("Enter");
    const oneWay = page.getByRole("dialog", { name: "新列" });
    await page.keyboard.type("单向");
    await page.keyboard.press("Tab");
    await chooseSelect(page, oneWay.getByLabel("列类型"), "关联");
    const oneTarget = oneWay.getByLabel("目标库");
    await until(async () => (await oneTarget.locator("option").allInnerTexts()).includes("乙方"), "单向目标");
    await chooseSelect(page, oneTarget, "乙方");
    const off = oneWay.getByRole("checkbox", { name: "在对方也显示" });
    await off.focus();
    await page.keyboard.press("Space");
    assert.equal(await off.isChecked(), false);
    await oneWay.getByRole("button", { name: "添加", exact: true }).focus();
    await page.keyboard.press("Enter");
    await oneWay.waitFor({ state: "detached" });
    await page.getByRole("columnheader", { name: "单向", exact: true }).waitFor();
    await openLibrary(page, sideB.id);
    await page.getByRole("columnheader", { name: "关联", exact: true }).waitFor();
    const headersAfter = (await page.getByRole("columnheader").allInnerTexts()).map((text) => text.trim());
    assert.deepEqual(headersAfter, headersBefore);
    assert.equal(headersAfter.includes("单向"), false);
  } finally {
    await page.close();
  }
});

test("键盘设置求和后格子是手算的和，空的平均和百分比留白，刷新还在", async () => {
  const sideA = await createPage("汇总甲");
  const sideB = await createPage("汇总乙");
  const databaseA = await createDatabase(sideA.id);
  const databaseB = await createDatabase(sideB.id);
  const amount = await addProperty(databaseB.id, { name: "数字", type: "number" });
  const relation = await addProperty(databaseA.id, {
    name: "关联",
    type: "relation",
    relation: { targetDatabaseId: databaseB.id, twoWay: false },
  });
  const origin = await addRow(databaseA.id, "甲行");
  const first = await addRow(databaseB.id, "乙一");
  const second = await addRow(databaseB.id, "乙二");
  await writeCell(databaseB.id, first.id, amount.id, 2);
  await writeCell(databaseB.id, second.id, amount.id, 5);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, sideA.id);
    await page.getByRole("link", { name: "甲行", exact: true }).waitFor();

    async function addRollup(name, fnLabel) {
      await page.getByRole("button", { name: "新列", exact: true }).focus();
      await page.keyboard.press("Enter");
      const dialog = page.getByRole("dialog", { name: "新列" });
      await dialog.getByLabel("列名").waitFor();
      await assertOnePrimary(page);
      await page.keyboard.type(name);
      await page.keyboard.press("Tab");
      await chooseSelect(page, dialog.getByLabel("列类型"), "汇总");
      await chooseSelect(page, dialog.getByLabel("关联列"), "关联");
      await chooseSelect(page, dialog.getByLabel("计算方式"), fnLabel);
      if (fnLabel !== "计数") {
        const target = dialog.getByLabel("目标属性");
        await until(async () => (await target.locator("option").allInnerTexts()).includes("数字"), `${name}的目标`);
        await chooseSelect(page, target, "数字");
      } else {
        assert.equal(await dialog.getByLabel("目标属性").count(), 0);
      }
      await dialog.getByRole("button", { name: "添加", exact: true }).focus();
      await page.keyboard.press("Enter");
      await dialog.waitFor({ state: "detached" });
      await page.getByRole("columnheader", { name, exact: true }).waitFor();
    }

    async function cellOf(name) {
      const index = await page.locator(".db-table thead th").evaluateAll((nodes, wanted) => {
        return nodes.findIndex((node) => (node.textContent ?? "").trim() === wanted);
      }, name);
      assert.ok(index > 0, name);
      return page.locator("[data-db-row]").first().locator("td").nth(index);
    }

    await addRollup("平均", "平均");
    assert.equal((await (await cellOf("平均")).innerText()).trim(), "");
    await addRollup("百分比", "百分比");
    assert.equal((await (await cellOf("百分比")).innerText()).trim(), "");
    await addRollup("求和", "求和");
    const sumCell = await cellOf("求和");
    assert.equal((await sumCell.innerText()).trim(), "0");
    assert.equal(await sumCell.evaluate((node) => getComputedStyle(node).fontVariantNumeric), "tabular-nums");

    await writeCell(databaseA.id, origin.id, relation.id, [first.id, second.id]);
    await page.reload();
    await page.getByRole("link", { name: "甲行", exact: true }).waitFor();
    await until(async () => (await (await cellOf("求和")).innerText()).trim() === "7", "求和 7");
    assert.equal((await (await cellOf("平均")).innerText()).trim(), "3.5");
    const linked = (await (await cellOf("关联")).innerText()).replace(/\s+/g, "");
    assert.equal(linked.includes("乙一"), true);
    assert.equal(linked.includes("乙二"), true);
    await page.screenshot({ path: path.join(shotDir, "relation-1280.png") });
    await page.setViewportSize({ width: 560, height: 800 });
    await sideSettled(page);
    await page.screenshot({ path: path.join(shotDir, "relation-560.png") });
    const narrow = await page.getByRole("button", { name: /关联 甲行/ }).boundingBox();
    assert.ok(narrow && narrow.height >= 44, `窄屏关联格 ${narrow?.height}`);
    await page.reload();
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.getByRole("link", { name: "甲行", exact: true }).waitFor();
    assert.equal((await (await cellOf("求和")).innerText()).trim(), "7");
  } finally {
    await page.close();
  }
});

test("默认目标列还没写入状态时，键盘确定求和仍会提交", async () => {
  const sideA = await createPage("降速甲");
  const sideB = await createPage("降速乙");
  const databaseA = await createDatabase(sideA.id);
  const databaseB = await createDatabase(sideB.id);
  await addProperty(databaseB.id, { name: "数字", type: "number" });
  await addProperty(databaseA.id, {
    name: "关联",
    type: "relation",
    relation: { targetDatabaseId: databaseB.id, twoWay: false },
  });
  await addRow(databaseA.id, "甲行");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  // The default target id is copied in a passive effect. Hold that queue so Enter lands first.
  await holdPassiveEffects(page);
  try {
    await openLibrary(page, sideA.id);
    await page.getByRole("link", { name: "甲行", exact: true }).waitFor();
    await page.getByRole("button", { name: "新列", exact: true }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "新列" });
    await dialog.getByLabel("列名").waitFor();
    await page.keyboard.type("求和");
    await page.keyboard.press("Tab");
    await chooseSelect(page, dialog.getByLabel("列类型"), "汇总");
    await chooseSelect(page, dialog.getByLabel("关联列"), "关联");
    await page.evaluate(() => {
      window.__delayScheduler = 400;
    });
    await chooseSelect(page, dialog.getByLabel("计算方式"), "求和");
    const target = dialog.getByLabel("目标属性");
    await until(async () => (await target.locator("option").allInnerTexts()).includes("数字"), "求和的目标");
    await chooseSelect(page, target, "数字");
    await dialog.getByRole("button", { name: "添加", exact: true }).focus();
    const before = await dialogSnapshot(dialog);
    await page.keyboard.press("Enter");
    await page.evaluate(() => {
      window.__delayScheduler = 0;
    });
    const after = await dialogSnapshot(dialog).catch(() => null);
    if (after?.alerts.length) {
      const shown = before.selects.find((item) => item.label === "目标属性");
      throw new Error(`确定后对话框仍开着：${after.alerts.join(" ")}。确定前焦点在「${before.active}」，目标列显示「${shown?.selectedLabel}」值 ${shown?.value}，弹出层 ${shown?.open}`);
    }
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("columnheader", { name: "求和", exact: true }).waitFor();
  } finally {
    await page.close();
  }
});

test("公式点函数后预览出数字，写错时不盖掉旧公式，刷新后格子和预览一致", async () => {
  const created = await createPage("公式页");
  await createDatabase(created.id);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "新列", exact: true }).waitFor();
    await page.getByRole("button", { name: "新列", exact: true }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "新列" });
    await dialog.getByLabel("列名").waitFor();
    await assertOnePrimary(page);
    await page.keyboard.type("加倍");
    await page.keyboard.press("Tab");
    await chooseSelect(page, dialog.getByLabel("列类型"), "公式");
    await until(async () => (await dialog.locator(".db-result").innerText()).trim() === "空", "没有行时预览是空");
    await until(async () => (await dialog.getByText("算术。对数字取绝对值、四舍五入、最大最小和余数。", { exact: true }).count()) === 1, "算术说明");
    await until(async () => (await dialog.getByText("今天按台北时间", { exact: true }).count()) === 1, "今天说明");
    const formula = dialog.getByLabel("公式");
    await formula.focus();
    await page.keyboard.type("1+1");
    await until(async () => (await dialog.locator(".db-result").innerText()).trim() === "2", "空行也能算出 2");
    await page.keyboard.press("Control+a");
    await page.keyboard.type('prop("没有")');
    await until(async () => (await dialog.locator(".db-result").innerText()).trim() === "找不到这个属性", "找不到属性");
    await dialog.getByRole("button", { name: "添加", exact: true }).focus();
    await page.keyboard.press("Enter");
    await dialog.getByRole("alert").waitFor();
    assert.equal((await dialog.getByRole("alert").innerText()).trim(), "找不到这个属性");
    assert.equal(await formula.getAttribute("aria-invalid"), "true");
    assert.equal(await page.getByRole("columnheader", { name: "加倍", exact: true }).count(), 0);
    await formula.focus();
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
    await dialog.getByRole("button", { name: "abs", exact: true }).focus();
    await page.keyboard.press("Enter");
    await until(async () => formula.evaluate((node) => {
      const caret = node.value.indexOf("abs(");
      return document.activeElement === node && caret >= 0 && node.selectionStart === caret + 4;
    }), "光标停在 abs 括号里");
    await page.keyboard.type("1");
    await until(async () => (await dialog.locator(".db-result").innerText()).trim() === "1", "abs 预览");
    await page.screenshot({ path: path.join(shotDir, "formula-1280.png") });
    await page.setViewportSize({ width: 560, height: 800 });
    await sideSettled(page);
    await page.screenshot({ path: path.join(shotDir, "formula-560.png") });
    const chip = await dialog.getByRole("button", { name: "abs", exact: true }).boundingBox();
    assert.ok(chip && chip.height >= 44, `窄屏函数按钮 ${chip?.height}`);
    await page.setViewportSize({ width: 1280, height: 800 });
    await dialog.getByRole("button", { name: "添加", exact: true }).focus();
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("columnheader", { name: "加倍", exact: true }).waitFor();
    await page.getByRole("button", { name: "新建", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("link", { name: "无标题", exact: true }).waitFor();
    await until(async () => (await page.locator(".db-read").innerText()).trim() === "1", "公式格是 1");

    await page.getByRole("button", { name: "加倍", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: "编辑", exact: true }).waitFor();
    await page.keyboard.press("Enter");
    const editing = page.getByRole("dialog", { name: "编辑加倍" });
    await assertOnePrimary(page);
    await until(async () => (await editing.locator(".db-result").innerText()).trim() === "1", "编辑预览");
    const editor = editing.getByLabel("公式");
    await editor.focus();
    await page.keyboard.press("Control+a");
    await page.keyboard.type("1/0");
    await until(async () => (await editing.locator(".db-result").innerText()).trim() === "不能除以 0", "除零预览");
    await editing.getByRole("button", { name: "保存", exact: true }).focus();
    await page.keyboard.press("Enter");
    await editing.getByRole("alert").waitFor();
    assert.equal((await editing.getByRole("alert").innerText()).trim(), "不能除以 0");
    assert.equal(await editor.getAttribute("aria-invalid"), "true");
    await page.keyboard.press("Escape");
    await editing.waitFor({ state: "detached" });
    assert.equal((await page.locator(".db-read").innerText()).trim(), "1");

    await page.getByRole("button", { name: "新列", exact: true }).focus();
    await page.keyboard.press("Enter");
    const other = page.getByRole("dialog", { name: "新列" });
    await page.keyboard.type("另一");
    await page.keyboard.press("Tab");
    await chooseSelect(page, other.getByLabel("列类型"), "公式");
    await other.getByRole("button", { name: "加倍", exact: true }).focus();
    await page.keyboard.press("Enter");
    await until(async () => (await other.locator(".db-result").innerText()).includes("1"), "引用预览");
    await other.getByRole("button", { name: "添加", exact: true }).focus();
    await page.keyboard.press("Enter");
    await other.waitFor({ state: "detached" });
    await page.getByRole("columnheader", { name: "另一", exact: true }).waitFor();

    await page.getByRole("button", { name: "加倍", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    const cycle = page.getByRole("dialog", { name: "编辑加倍" });
    const cycleBox = cycle.getByLabel("公式");
    await cycleBox.focus();
    await page.keyboard.press("Control+a");
    // 芯片在下一轮才把光标放回公式框。同一轮里先把焦点放到保存。
    await page.evaluate(() => {
      const dialog = document.querySelector("dialog[open]");
      const buttons = [...dialog.querySelectorAll("button")];
      const chip = buttons.find((button) => button.textContent.trim() === "另一");
      const save = buttons.find((button) => button.textContent.trim() === "保存");
      if (!chip || !save) {
        throw new Error("chip or save missing");
      }
      chip.click();
      save.focus();
    });
    await page.keyboard.press("Enter");
    await until(async () => (await cycle.getByRole("alert").innerText()).trim() === "循环引用", "循环引用");
    assert.equal(await cycleBox.getAttribute("aria-invalid"), "true");
    await page.keyboard.press("Escape");
    await page.reload();
    await page.getByRole("link", { name: "无标题", exact: true }).waitFor();
    await until(async () => (await page.locator(".db-read").first().innerText()).trim() === "1", "刷新后第一格仍是 1");
    await page.getByRole("button", { name: "加倍", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    const again = page.getByRole("dialog", { name: "编辑加倍" });
    await until(async () => (await again.locator(".db-result").innerText()).trim() === "1", "刷新后预览仍是 1");
    assert.equal(await again.getByLabel("公式").inputValue(), "abs(1)");
  } finally {
    await page.close();
  }
});

test("斜杠插入分栏，两栏文字刷新还在，第三栏后不能再加，窄屏改成上下排", async () => {
  const created = await createPage("分栏页");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("/分栏");
    await page.locator(".bn-suggestion-menu, .bn-ak-menu").getByText("分栏", { exact: true }).waitFor();
    await page.keyboard.press("Enter");
    const add = page.getByRole("button", { name: "加一栏", exact: true });
    await add.waitFor();
    assert.equal(await page.getByRole("button", { name: "去掉这一栏" }).count(), 0);
    await page.keyboard.type("左栏文字");
    for (let step = 0; step < 4; step += 1) {
      const there = await page.evaluate(() => {
        const column = document.querySelectorAll(".column")[1];
        const node = document.getSelection()?.anchorNode;
        return Boolean(column && node && column.contains(node));
      });
      if (there) {
        break;
      }
      await page.keyboard.press("ArrowRight");
    }
    const place = await page.evaluate(() => {
      const columns = [...document.querySelectorAll(".column")];
      const node = document.getSelection()?.anchorNode;
      const index = columns.findIndex((column) => node && column.contains(node));
      const active = document.activeElement;
      return { index, active: active ? `${active.tagName}.${active.className}` : "" };
    });
    assert.equal(place.index, 1, JSON.stringify(place));
    await page.keyboard.type("右栏文字");
    await until(async () => {
      if ((await page.getByText("已保存", { exact: true }).count()) === 0) {
        return false;
      }
      const text = JSON.stringify(await getBlocks(created.id));
      return text.includes("左栏文字") && text.includes("右栏文字");
    }, "两栏已保存");

    const boxes = await page.locator(".column").evaluateAll((nodes) =>
      nodes.map((node) => {
        const box = node.getBoundingClientRect();
        return { x: box.x, y: box.y, width: box.width };
      }),
    );
    assert.equal(boxes.length, 2);
    assert.ok(boxes[1].x >= boxes[0].x + 40, `并排 ${JSON.stringify(boxes)}`);
    await page.screenshot({ path: path.join(shotDir, "columns-1280.png") });

    await page.setViewportSize({ width: 560, height: 800 });
    await until(async () => {
      const next = await page.locator(".column").evaluateAll((nodes) =>
        nodes.map((node) => {
          const box = node.getBoundingClientRect();
          return { x: box.x, y: box.y };
        }),
      );
      return next.length === 2 && next[1].y >= next[0].y + 20 && Math.abs(next[1].x - next[0].x) < 24;
    }, "窄屏上下排列");
    const narrowAdd = await add.boundingBox();
    assert.ok(narrowAdd && narrowAdd.height >= 44, `加一栏高度 ${narrowAdd?.height}`);
    await sideSettled(page);
    await page.screenshot({ path: path.join(shotDir, "columns-560.png") });
    await add.focus();
    await page.keyboard.press("Enter");
    await until(async () => (await page.locator(".column").count()) === 3, "第三栏");
    assert.equal(await add.isDisabled(), true);
    assert.ok((await page.getByRole("button", { name: "去掉这一栏" }).count()) >= 1);
    await until(async () => (await getBlocks(created.id)).filter((item) => item.type === "column").length === 3, "第三栏已保存");

    await page.reload();
    await page.locator(".bn-editor").waitFor();
    await page.getByText("左栏文字", { exact: true }).waitFor();
    await page.getByText("右栏文字", { exact: true }).waitFor();
    await page.getByRole("button", { name: "加一栏", exact: true }).waitFor();
    assert.equal(await page.getByRole("button", { name: "加一栏", exact: true }).isDisabled(), true);
    const blocks = await getBlocks(created.id);
    for (const text of ["左栏文字", "右栏文字"]) {
      const paragraph = blocks.find((item) => item.type === "paragraph" && JSON.stringify(item.content).includes(text));
      assert.ok(paragraph?.parentBlockId, text);
      const column = blocks.find((item) => item.id === paragraph.parentBlockId);
      assert.equal(column?.type, "column");
      assert.ok(column.parentBlockId);
      const list = blocks.find((item) => item.id === column.parentBlockId);
      assert.equal(list?.type, "columnList");
      assert.equal(list.parentBlockId, null);
    }
    await page.getByText("左栏文字", { exact: true }).click();
    await page.keyboard.press("Home");
    await page.keyboard.press("Backspace");
    assert.ok((await page.locator(".column").count()) >= 2, "退格后分栏还在");
  } finally {
    await page.close();
  }
});

test("分栏不成两栏或三栏、栏在根上、栏里再分栏时，已保存的块不动", async () => {
  const created = await createPage("坏分栏");
  const kept = await putBlocks(created.id, [
    {
      id: "keep",
      parentBlockId: null,
      sortKey: "a0",
      type: "paragraph",
      props: {},
      content: [{ type: "text", text: "留下来", styles: {} }],
      baseVersion: null,
    },
  ]);
  assert.equal(kept.status, 200, kept.text);

  async function reject(upserts) {
    const result = await putBlocks(created.id, upserts);
    assert.equal(result.status, 400, result.text);
    assert.equal(result.body.error.code, "VALIDATION_ERROR");
    assert.equal(result.body.error.message, "Column layout is not allowed");
    assert.equal(result.text.includes("stack"), false);
    const blocks = await getBlocks(created.id);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].id, "keep");
    assert.equal(JSON.stringify(blocks[0].content).includes("留下来"), true);
  }

  await reject([block("rootcol", null, "a1", "column")]);
  await reject([block("short", null, "a1", "columnList"), block("only", "short", "a0", "column")]);
  await reject([
    block("wide", null, "a1", "columnList"),
    block("w1", "wide", "a0", "column"),
    block("w2", "wide", "a1", "column"),
    block("w3", "wide", "a2", "column"),
    block("w4", "wide", "a3", "column"),
  ]);
  await reject([
    block("outer", null, "a1", "columnList"),
    block("left", "outer", "a0", "column"),
    block("right", "outer", "a1", "column"),
    block("inner", "left", "a0", "columnList"),
    block("i1", "inner", "a0", "column"),
    block("i2", "inner", "a1", "column"),
  ]);
});

test("日期形状的文本按文本算长度，单选预览是选项名字", async () => {
  const created = await createPage("预览类型");
  const database = await createDatabase(created.id);
  const note = await addProperty(database.id, { name: "备注", type: "text" });
  const choice = await addProperty(database.id, { name: "状态", type: "select", options: [{ name: "进行中" }] });
  const row = await addRow(database.id, "一行");
  await writeCell(database.id, row.id, note.id, "2020-01-01");
  const optionId = choice.options.find((item) => item.name === "进行中").id;
  await writeCell(database.id, row.id, choice.id, optionId);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("link", { name: "一行", exact: true }).waitFor();
    await page.getByRole("button", { name: "新列", exact: true }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "新列" });
    await page.keyboard.type("年份");
    await page.keyboard.press("Tab");
    await chooseSelect(page, dialog.getByLabel("列类型"), "公式");
    const formula = dialog.getByLabel("公式");
    await dialog.getByRole("button", { name: "length", exact: true }).focus();
    await page.keyboard.press("Enter");
    await until(async () => formula.evaluate((node) => {
      return document.activeElement === node && node.value === "length()" && node.selectionStart === 7;
    }), "length 光标在括号里");
    await dialog.getByRole("button", { name: "备注", exact: true }).focus();
    await page.keyboard.press("Enter");
    await until(async () => (await dialog.locator(".db-result").innerText()).trim() === "10", "文本日期仍按文本算长度");
    await formula.focus();
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Backspace");
    await until(async () => (await formula.inputValue()) === "", "公式已清空");
    await dialog.getByRole("button", { name: "状态", exact: true }).focus();
    await page.keyboard.press("Enter");
    await until(async () => (await formula.inputValue()).includes('prop("状态")'), "插入了状态");
    await until(async () => (await dialog.locator(".db-result").innerText()).trim() === "进行中", "单选预览是名字");
  } finally {
    await page.close();
  }
});

test("编辑汇总再保存仍是原来的目标列", async () => {
  const sideA = await createPage("汇总留");
  const sideB = await createPage("汇总对方");
  const databaseA = await createDatabase(sideA.id);
  const databaseB = await createDatabase(sideB.id);
  const first = await addProperty(databaseB.id, { name: "先", type: "number" });
  const second = await addProperty(databaseB.id, { name: "后", type: "number" });
  const relation = await addProperty(databaseA.id, {
    name: "关联",
    type: "relation",
    relation: { targetDatabaseId: databaseB.id, twoWay: false },
  });
  const origin = await addRow(databaseA.id, "甲行");
  const other = await addRow(databaseB.id, "乙行");
  await writeCell(databaseB.id, other.id, first.id, 2);
  await writeCell(databaseB.id, other.id, second.id, 9);
  await writeCell(databaseA.id, origin.id, relation.id, [other.id]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, sideA.id);
    await page.getByRole("link", { name: "甲行", exact: true }).waitFor();
    await page.getByRole("button", { name: "新列", exact: true }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "新列" });
    await page.keyboard.type("求和");
    await page.keyboard.press("Tab");
    await chooseSelect(page, dialog.getByLabel("列类型"), "汇总");
    await chooseSelect(page, dialog.getByLabel("计算方式"), "求和");
    const target = dialog.getByLabel("目标属性");
    await until(async () => (await target.locator("option").allInnerTexts()).includes("后"), "目标列");
    await chooseSelect(page, target, "后");
    await dialog.getByRole("button", { name: "添加", exact: true }).focus();
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    await until(async () => (await page.locator(".db-read").innerText()).trim() === "9", "求和是后一列");
    await page.getByRole("button", { name: "求和", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.keyboard.press("Enter");
    const editing = page.getByRole("dialog", { name: "编辑求和" });
    const again = editing.getByLabel("目标属性");
    await until(async () => again.evaluate((node) => node.options[node.selectedIndex]?.label === "后"), "打开时仍是后");
    await editing.getByRole("button", { name: "保存", exact: true }).focus();
    await page.keyboard.press("Enter");
    await editing.waitFor({ state: "detached" });
    await until(async () => (await page.locator(".db-read").innerText()).trim() === "9", "保存后仍是 9");
  } finally {
    await page.close();
  }
});

test("关联窗口只显示 200 行时，保存不会丢掉窗口外已经连上的行", async () => {
  const created = await createPage("很多行");
  const database = await createDatabase(created.id);
  const relation = await addProperty(database.id, {
    name: "关联",
    type: "relation",
    relation: { targetDatabaseId: database.id, twoWay: false },
  });
  const origin = await addRow(database.id, "自己");
  let hidden = null;
  for (let index = 0; index < 201; index += 1) {
    hidden = await addRow(database.id, `行${index}`);
  }
  await writeCell(database.id, origin.id, relation.id, [hidden.id]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "关联 自己 行200" }).waitFor();
    await page.getByRole("button", { name: "关联 自己 行200" }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "关联" });
    await until(async () => (await dialog.getByText("还有更多，这里先显示 200 行", { exact: true }).count()) === 1, "只显示 200 行");
    await dialog.getByRole("button", { name: "保存", exact: true }).focus();
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "关联 自己 行200" }).waitFor();
  } finally {
    await page.close();
  }
});

test("滚过第一页后再加列，表格仍从第一行画起", async () => {
  const created = await createPage("长表");
  const database = await createDatabase(created.id);
  await addRow(database.id, "头行");
  for (let index = 0; index < 60; index += 1) {
    await addRow(database.id, `后${index}`);
  }
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("link", { name: "头行", exact: true }).waitFor();
    await until(async () => {
      await page.locator(".db-scroll").evaluate((node) => {
        node.scrollTop = node.scrollHeight;
      });
      return (await page.getByRole("link", { name: "后59", exact: true }).count()) === 1;
    }, "滚到最后一行");
    await page.getByRole("button", { name: "新列", exact: true }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "新列" });
    await page.keyboard.type("备注");
    await dialog.getByRole("button", { name: "添加", exact: true }).focus();
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("link", { name: "头行", exact: true }).waitFor();
  } finally {
    await page.close();
  }
});

test("关联目标超过 50 个库时说明先显示 50 个", async () => {
  const pages = [];
  for (let index = 0; index < 51; index += 1) {
    const created = await createPage(`库${index}`);
    pages.push(await createDatabase(created.id));
  }
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, pages[0].pageId);
    await page.getByRole("button", { name: "新列", exact: true }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "新列" });
    await dialog.getByLabel("列名").waitFor();
    await page.keyboard.press("Tab");
    await chooseSelect(page, dialog.getByLabel("列类型"), "关联");
    await dialog.getByText("还有更多，这里先显示 50 个", { exact: true }).waitFor();
    assert.equal(await dialog.getByLabel("目标库").locator("option").count(), 50);
    await assertOnePrimary(page);
  } finally {
    await page.close();
  }
});

test("设置里打开双向后，对方库能看到旧链接", async () => {
  const sideA = await createPage("回填甲方");
  const sideB = await createPage("回填乙方");
  const databaseA = await createDatabase(sideA.id);
  const databaseB = await createDatabase(sideB.id);
  const relation = await addProperty(databaseA.id, {
    name: "关联",
    type: "relation",
    relation: { targetDatabaseId: databaseB.id, twoWay: false },
  });
  const origin = await addRow(databaseA.id, "甲行");
  const other = await addRow(databaseB.id, "乙行");
  await writeCell(databaseA.id, origin.id, relation.id, [other.id]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, sideA.id);
    await page.getByRole("button", { name: "关联 甲行 乙行" }).waitFor();
    await page.getByRole("button", { name: "关联", exact: true }).focus();
    await page.keyboard.press("Enter");
    await page.getByRole("menuitem", { name: "编辑", exact: true }).waitFor();
    await page.keyboard.press("Enter");
    const editing = page.getByRole("dialog", { name: "编辑关联" });
    await assertOnePrimary(page);
    const toggle = editing.getByRole("checkbox", { name: "在对方也显示" });
    await toggle.focus();
    assert.equal(await toggle.isChecked(), false);
    await page.keyboard.press("Space");
    assert.equal(await toggle.isChecked(), true);
    await editing.getByRole("button", { name: "保存", exact: true }).focus();
    await page.keyboard.press("Enter");
    await editing.waitFor({ state: "detached" });
    await page.getByRole("button", { name: "关联 甲行 乙行" }).waitFor();
    await openLibrary(page, sideB.id);
    await page.getByRole("button", { name: "关联 乙行 甲行" }).waitFor();
    await assertOnePrimary(page);
  } finally {
    await page.close();
  }
});

async function seenWhole(locator, viewport, label) {
  const report = await locator.evaluate((node, view) => {
    const rect = node.getBoundingClientRect();
    let clip = "";
    for (let parent = node.parentElement; parent; parent = parent.parentElement) {
      const style = getComputedStyle(parent);
      const scrolls = [style.overflow, style.overflowX, style.overflowY].some((mode) => mode === "auto" || mode === "scroll" || mode === "hidden" || mode === "clip");
      if (!scrolls) {
        continue;
      }
      const host = parent.getBoundingClientRect();
      if (rect.top < host.top - 1 || rect.bottom > host.bottom + 1 || rect.left < host.left - 1 || rect.right > host.right + 1) {
        clip = parent.getAttribute("class") || parent.tagName;
        break;
      }
    }
    const inView = rect.width > 0 && rect.height > 0 && rect.top >= -1 && rect.left >= -1 && rect.bottom <= view.height + 1 && rect.right <= view.width + 1;
    return {
      inView,
      clip,
      box: { x: rect.x, y: rect.y, width: rect.width, height: rect.height },
    };
  }, viewport);
  assert.equal(report.clip, "", `${label} 被裁切 ${report.clip} ${JSON.stringify(report.box)}`);
  assert.equal(report.inView, true, `${label} 不在视口 ${JSON.stringify(report.box)}`);
  return report.box;
}

test("填好公式后，1280 和 560 不用滚动就能同时看见标题、输入框和结果", async () => {
  const created = await createPage("公式一眼能看见");
  const database = await createDatabase(created.id);
  const amount = await addProperty(database.id, { name: "题量", type: "number" });
  const sample = await addRow(database.id, "样例");
  await writeCell(database.id, sample.id, amount.id, -8);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openLibrary(page, created.id);
    await page.getByRole("link", { name: "样例", exact: true }).waitFor();
    await page.getByRole("button", { name: "新列", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "新列" });
    await dialog.getByLabel("列名").fill("绝对值");
    await chooseSelect(page, dialog.getByLabel("列类型"), "公式");
    const formula = dialog.getByLabel("公式");
    await formula.fill('abs(prop("题量"))');
    await until(async () => (await dialog.locator(".db-result").innerText()).trim() === "8", "预览是 8");
    await assertOnePrimary(page);

    async function clusterInView(viewport) {
      const scroll = await dialog.evaluate((node) => ({ top: node.scrollTop, left: node.scrollLeft, pageY: window.scrollY }));
      assert.deepEqual(scroll, { top: 0, left: 0, pageY: 0 }, `先滚了才能看见 ${viewport.width}`);
      const title = await seenWhole(dialog.getByRole("heading", { name: "新列" }), viewport, "标题");
      const input = await seenWhole(formula, viewport, "公式输入框");
      const result = await seenWhole(dialog.locator(".db-result"), viewport, "结果");
      const gap = result.y - (input.y + input.height);
      assert.ok(gap >= -1 && gap < 180, `结果离输入框 ${gap}`);
      assert.ok(title.y + title.height <= input.y + 1, "标题应在输入框上方");
      const order = await dialog.evaluate((node) => {
        const resultTop = node.querySelector(".db-result").getBoundingClientRect().top;
        const abs = [...node.querySelectorAll("button")].find((button) => button.textContent.trim() === "abs");
        return { resultTop, absTop: abs.getBoundingClientRect().top };
      });
      assert.ok(order.resultTop < order.absTop, "函数列表应在结果下面");
    }

    await clusterInView({ width: 1280, height: 800 });
    await page.setViewportSize({ width: 560, height: 800 });
    await sideSettled(page);
    await clusterInView({ width: 560, height: 800 });

    await formula.fill('prop("没有")');
    await until(async () => (await dialog.locator(".db-result").innerText()).trim() === "找不到这个属性", "写错时结果变成提示");
    await dialog.getByRole("button", { name: "添加", exact: true }).evaluate((node) => node.click());
    const alert = dialog.getByRole("alert");
    await until(async () => (await alert.count()) === 1, "出错提示");
    const input = await seenWhole(formula, { width: 560, height: 800 }, "出错时输入框");
    const error = await seenWhole(alert, { width: 560, height: 800 }, "出错提示");
    const result = await seenWhole(dialog.locator(".db-result"), { width: 560, height: 800 }, "出错时结果");
    assert.ok(input.y + input.height <= error.y + 1 && error.y + error.height <= result.y + 1, "出错提示应夹在输入框和结果之间");
    assert.equal((await alert.innerText()).trim(), "找不到这个属性");
  } finally {
    await page.close();
  }
});

test("560 下汇总列的数字完整落在可视区域内", async () => {
  const course = await createPage("课程关联");
  const book = await createPage("教材库");
  const courseDb = await createDatabase(course.id);
  const bookDb = await createDatabase(book.id);
  const score = await addProperty(bookDb.id, { name: "分数", type: "number" });
  const fnRow = await addRow(bookDb.id, "函数");
  const limitRow = await addRow(bookDb.id, "极限");
  await writeCell(bookDb.id, fnRow.id, score.id, 12);
  await writeCell(bookDb.id, limitRow.id, score.id, 8);
  const link = await addProperty(courseDb.id, {
    name: "教材",
    type: "relation",
    relation: { targetDatabaseId: bookDb.id, twoWay: true },
  });
  await addProperty(courseDb.id, {
    name: "总分",
    type: "rollup",
    rollup: { relationPropertyId: link.id, targetPropertyId: score.id, fn: "sum" },
  });
  const monday = await addRow(courseDb.id, "周一复习");
  await writeCell(courseDb.id, monday.id, link.id, [fnRow.id, limitRow.id]);
  const page = await browser.newPage({ viewport: { width: 560, height: 800 } });
  try {
    await openLibrary(page, course.id);
    await sideSettled(page);
    await page.getByRole("button", { name: "教材 周一复习 函数、极限" }).waitFor();
    const total = page.locator("[data-db-row] .db-read", { hasText: /^20$/ });
    await total.waitFor();
    await assertOnePrimary(page);
    const measure = () =>
      total.evaluate((node) => {
        const range = document.createRange();
        range.selectNodeContents(node);
        const ink = range.getBoundingClientRect();
        const scroller = node.closest(".db-scroll");
        const host = scroller.getBoundingClientRect();
        const hint = [...document.querySelectorAll("p")].some((item) => item.textContent.includes("左右滑动"));
        return {
          left: ink.left,
          right: ink.right,
          top: ink.top,
          bottom: ink.bottom,
          hostLeft: host.left,
          hostRight: host.right,
          viewWidth: window.innerWidth,
          viewHeight: window.innerHeight,
          scrollWidth: scroller.scrollWidth,
          clientWidth: scroller.clientWidth,
          pageOverflow: document.documentElement.scrollWidth - document.documentElement.clientWidth,
          hint,
        };
      });
    const first = await measure();
    assert.ok(first.pageOverflow <= 1, `页面被撑出 ${first.pageOverflow}`);
    const inside = (box) =>
      box.left >= box.hostLeft - 1 &&
      box.right <= box.hostRight + 1 &&
      box.right <= box.viewWidth + 1 &&
      box.left >= -1 &&
      box.top >= -1 &&
      box.bottom <= box.viewHeight + 1 &&
      box.right - box.left > 8;
    let revealed = inside(first);
    if (!revealed && first.hint && first.scrollWidth > first.clientWidth + 1) {
      await page.locator(".db-scroll").evaluate((node) => {
        node.scrollLeft = node.scrollWidth;
      });
      revealed = inside(await measure());
    }
    assert.equal(revealed, true, `总分被切开 ${JSON.stringify(first)}`);
  } finally {
    await page.close();
  }
});

test("公式今天的预览和读行都按台北 16:30Z 落到 2026-01-16", async () => {
  const taipeiEdge = Date.UTC(2026, 0, 15, 16, 30, 0);
  const created = await createPage("台北今天");
  const database = await createDatabase(created.id);
  const row = await addRow(database.id, "今天这一行");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.addInitScript((ms) => {
    Date.now = () => ms;
  }, taipeiEdge);
  try {
    await openLibrary(page, created.id);
    await page.getByRole("button", { name: "新列", exact: true }).waitFor();
    await page.getByRole("button", { name: "新列", exact: true }).focus();
    await page.keyboard.press("Enter");
    const dialog = page.getByRole("dialog", { name: "新列" });
    await dialog.getByLabel("列名").waitFor();
    await assertOnePrimary(page);
    await page.keyboard.type("今天");
    await page.keyboard.press("Tab");
    await chooseSelect(page, dialog.getByLabel("列类型"), "公式");
    const formula = dialog.getByLabel("公式");
    await formula.focus();
    await page.keyboard.type("now()");
    await until(async () => (await dialog.locator(".db-result").innerText()).trim() === "2026-01-16", "预览是台北下一天");
    await until(async () => (await dialog.getByText("今天按台北时间", { exact: true }).count()) === 1, "台北说明");
    await dialog.getByText("今天按台北时间", { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(rootShot, "formula-today-1280.png") });
    await page.setViewportSize({ width: 560, height: 800 });
    await sideSettled(page);
    const add = dialog.getByRole("button", { name: "添加", exact: true });
    await add.scrollIntoViewIfNeeded();
    const box = await add.boundingBox();
    const view = page.viewportSize();
    assert.ok(box && view, "添加按钮没有盒子");
    assert.ok(box.y >= 0 && box.y + box.height <= view.height + 1, `添加按钮出屏 ${box.y}`);
    assert.ok(box.x >= 0 && box.x + box.width <= view.width + 1, `添加按钮出宽 ${box.x}`);
    assert.ok(box.height >= 24, `添加按钮点不到 ${box.height}`);
    await dialog.getByText("今天按台北时间", { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(rootShot, "formula-today-560.png") });
    await page.setViewportSize({ width: 1280, height: 800 });
    await page.emulateMedia({ colorScheme: "dark" });
    await dialog.getByText("今天按台北时间", { exact: true }).scrollIntoViewIfNeeded();
    await page.screenshot({ path: path.join(rootShot, "formula-today-dark.png") });
    await page.emulateMedia({ colorScheme: "light" });
    await add.focus();
    await page.keyboard.press("Enter");
    await dialog.waitFor({ state: "detached" });
    await page.getByRole("columnheader", { name: "今天", exact: true }).waitFor();
    const detail = await api(`/api/databases/${database.id}`);
    assert.equal(detail.status, 200, detail.text);
    const property = detail.body.properties.find((item) => item.name === "今天");
    assert.ok(property);
    const listed = await api(`/api/databases/${database.id}/rows`, {
      headers: { "x-workbench-test-now": String(taipeiEdge) },
    });
    assert.equal(listed.status, 200, listed.text);
    const saved = listed.body.rows.find((item) => item.id === row.id);
    assert.equal(saved.cells[property.id], "2026-01-16");
  } finally {
    await page.close();
  }
});
