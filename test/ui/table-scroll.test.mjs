import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { openUi, sideSettled } from "../helpers/ui-suite.mjs";
import { until } from "../helpers/wait.mjs";

const { server, browser, shotDir, createPage, createDatabase, addProperty, addRow, putBlocks } = await openUi("table-scroll");

const HINT = "左右滑动查看其余列";

function hintInfo(page) {
  return page.locator(".db-scroll").evaluate((el, text) => {
    const id = el.getAttribute("aria-describedby");
    const node = id ? document.getElementById(id) : null;
    if (!node || node.textContent !== text) {
      return null;
    }
    const style = getComputedStyle(node);
    const probe = document.createElement("span");
    probe.style.color = "var(--muted)";
    document.body.append(probe);
    const muted = getComputedStyle(probe).color;
    probe.remove();
    const box = node.getBoundingClientRect();
    return {
      fontSize: style.fontSize,
      color: style.color,
      muted,
      shown: style.display !== "none" && style.visibility !== "hidden" && box.height > 0 && box.width > 0,
    };
  }, HINT);
}

test("560 宽下列多的表在表格里横滑，页面不被撑开，并写出提示", async () => {
  const created = await createPage("宽表");
  const database = await createDatabase(created.id);
  for (const name of ["甲", "乙", "丙", "丁"]) {
    await addProperty(database.id, { name: name, type: "text" });
  }
  await addRow(database.id, "一行");
  const page = await browser.newPage({ viewport: { width: 560, height: 800 } });
  try {
    await page.goto(`${server.origin}/#/library/${encodeURIComponent(created.id)}`);
    await page.locator(".db-scroll").waitFor();
    await sideSettled(page);
    await page.getByRole("columnheader", { name: "丁", exact: true }).waitFor();
    assert.equal(await page.locator("main .primary").count(), 1);
    const fit = await page.locator(".db-scroll").evaluate((el) => {
      const doc = document.documentElement;
      const last = el.querySelector("thead th:last-child");
      const host = el.getBoundingClientRect();
      const head = last.getBoundingClientRect();
      return {
        pageOverflow: doc.scrollWidth - doc.clientWidth,
        scrollWidth: el.scrollWidth,
        clientWidth: el.clientWidth,
        lastHidden: head.right > host.right + 1,
      };
    });
    assert.ok(fit.pageOverflow <= 0, `页面被撑出 ${fit.pageOverflow}`);
    assert.ok(fit.scrollWidth > fit.clientWidth, `表格没有横滑 ${fit.scrollWidth}/${fit.clientWidth}`);
    assert.equal(fit.lastHidden, true);
    await until(async () => (await hintInfo(page))?.shown === true, "横滑提示");
    const hint = await hintInfo(page);
    assert.equal(hint.fontSize, "12px");
    assert.equal(hint.color, hint.muted);
    await page.screenshot({ path: path.join(shotDir, "scroll-560.png") });

    await page.locator(".db-scroll").focus();
    const start = await page.locator(".db-scroll").evaluate((el) => el.scrollLeft);
    await page.keyboard.press("ArrowRight");
    const stepped = await page.locator(".db-scroll").evaluate((el) => el.scrollLeft);
    assert.ok(stepped >= start + 40 && stepped <= start + 120, `方向键步长 ${start} -> ${stepped}`);
    let seen = false;
    for (let step = 0; step < 20 && !seen; step += 1) {
      seen = await page.locator(".db-scroll").evaluate((el) => {
        const last = el.querySelector("thead th:last-child");
        const host = el.getBoundingClientRect();
        const head = last.getBoundingClientRect();
        return head.right <= host.right + 1 && head.left < host.right;
      });
      if (!seen) {
        await page.keyboard.press("ArrowRight");
      }
    }
    assert.equal(seen, true, "方向键没有把最后一列滑进视野");
    const pageStill = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
    assert.ok(pageStill <= 0, `横滑后页面被撑出 ${pageStill}`);

    await page.setViewportSize({ width: 1280, height: 800 });
    await until(async () => {
      const overflow = await page.locator(".db-scroll").evaluate((el) => el.scrollWidth > el.clientWidth + 1);
      return overflow === false && (await page.getByText(HINT, { exact: true }).count()) === 0;
    }, "1280 不提示");
    await page.screenshot({ path: path.join(shotDir, "scroll-1280.png") });

    await page.emulateMedia({ colorScheme: "dark" });
    await page.setViewportSize({ width: 560, height: 800 });
    await sideSettled(page);
    await until(async () => (await hintInfo(page))?.shown === true, "深色横滑提示");
    const dark = await hintInfo(page);
    assert.equal(dark.fontSize, "12px");
    assert.equal(dark.color, dark.muted);
    await page.screenshot({ path: path.join(shotDir, "scroll-dark.png") });
  } finally {
    await page.close();
  }
});

test("内嵌宽表的方向键在表格里横滑，光标还留在表格上", async () => {
  const created = await createPage("内嵌宽表");
  const database = await createDatabase(created.id, "inline");
  for (const name of ["甲", "乙", "丙", "丁"]) {
    await addProperty(database.id, { name: name, type: "text" });
  }
  await addRow(database.id, "一行");
  await putBlocks(created.id, [
    {
      id: "dbblockscroll",
      parentBlockId: null,
      sortKey: "a0",
      type: "databaseBlock",
      props: { databaseId: database.id },
      content: null,
      baseVersion: null,
    },
    {
      id: "afterscroll",
      parentBlockId: null,
      sortKey: "a1",
      type: "paragraph",
      props: {},
      content: [{ type: "text", text: "表后面", styles: {} }],
      baseVersion: null,
    },
  ]);
  const page = await browser.newPage({ viewport: { width: 560, height: 800 } });
  try {
    await page.goto(`${server.origin}/#/library/${encodeURIComponent(created.id)}`);
    await page.locator(".db-scroll").waitFor();
    await sideSettled(page);
    await page.getByRole("columnheader", { name: "丁", exact: true }).waitFor();
    await page.locator(".db-scroll").click();
    const start = await page.locator(".db-scroll").evaluate((el) => el.scrollLeft);
    await page.keyboard.press("ArrowRight");
    await page.keyboard.press("ArrowRight");
    const moved = await page.locator(".db-scroll").evaluate((el) => ({
      scrollLeft: el.scrollLeft,
      focused: document.activeElement === el,
    }));
    assert.equal(moved.focused, true, "方向键把焦点移出了表格");
    assert.ok(moved.scrollLeft >= start + 140 && moved.scrollLeft <= start + 240, `内嵌方向键 ${start} -> ${moved.scrollLeft}`);
  } finally {
    await page.close();
  }
});
