import assert from "node:assert/strict";
import { test } from "node:test";
import { block } from "./helpers/records.mjs";
import { chooseMenu, noHorizontalScroll, openUi, sideSettled } from "./helpers/ui-suite.mjs";
import { until } from "./helpers/wait.mjs";

const { browser, shotDir, openPage, createPage, getBlocks, putBlocks } = await openUi("backlinks-ui");

function text(value) {
  return { type: "text", text: value, styles: {} };
}

async function stamp(page) {
  await page.evaluate(() => {
    window.__stay = "stay";
  });
}

async function stayed(page) {
  assert.equal(await page.evaluate(() => window.__stay), "stay");
}

async function activate(locator) {
  await locator.focus();
  await locator.page().keyboard.press("Enter");
}

function panelIn(scope) {
  return scope.getByRole("region", { name: "反向链接" });
}

test("键盘写入提及后，目标页底部出现来源和引用，删掉提及不用整页刷新", async () => {
  const parent = await createPage("来源甲ui");
  const child = await createPage("目标乙ui", parent.id);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, parent.id);
    await stamp(page);
    const mainPanel = panelIn(page.locator("main"));
    await until(() => mainPanel.getByText("还没有页面提到这里", { exact: true }).isVisible(), "空的反向链接");
    const childLink = page.locator("main").getByRole("link", { name: "目标乙ui", exact: true });
    await childLink.focus();
    await page.keyboard.press("Shift+Tab");
    await page.keyboard.press("Enter");
    await chooseMenu(page, "在侧边预览中打开");
    const preview = page.getByRole("complementary", { name: "侧边预览" });
    await preview.locator(".bn-editor").waitFor();
    const previewPanel = panelIn(preview);
    const bodyEditor = page.locator("main .page-editor").first().locator(".bn-editor");
    await bodyEditor.click();
    await page.keyboard.type("见到乙 ");
    await page.keyboard.type("@目标乙ui");
    const menu = page.locator(".bn-suggestion-menu");
    await menu.getByText("目标乙ui", { exact: true }).waitFor();
    await page.keyboard.press("Enter");
    await until(async () => JSON.stringify(await getBlocks(parent.id)).includes(child.id), "提及已保存");
    await until(() => previewPanel.getByRole("link", { name: "来源甲ui", exact: true }).isVisible(), "预览里出现来源");
    assert.equal((await previewPanel.innerText()).includes("见到乙"), true);
    await stayed(page);
    await bodyEditor.click();
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Control+A");
    await page.keyboard.press("Backspace");
    await until(async () => !JSON.stringify(await getBlocks(parent.id)).includes(child.id), "提及已删");
    await until(() => previewPanel.getByText("还没有页面提到这里", { exact: true }).isVisible(), "预览名单清空");
    assert.equal(await previewPanel.getByRole("link", { name: "来源甲ui", exact: true }).count(), 0);
    await stayed(page);
  } finally {
    await page.close();
  }
});

test("两行引用、垃圾箱和截图：已打开的目标页跟着来源进垃圾箱、恢复、彻底删除", async () => {
  const source = await createPage("来源两行ui");
  const target = await createPage("目标两行ui");
  await putBlocks(source.id, [
    block({ id: "two-line", sortKey: "a0", content: [
      text("第一行引用\n第二行引用\n第三行隐藏"),
      { type: "pageMention", props: { pageId: target.id } },
    ] }),
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, target.id);
    await stamp(page);
    const panel = panelIn(page.locator("main"));
    await until(() => panel.getByRole("link", { name: "来源两行ui", exact: true }).isVisible(), "来源标题");
    const shown = await panel.innerText();
    assert.equal(shown.includes("第一行引用"), true);
    assert.equal(shown.includes("第二行引用"), true);
    assert.equal(shown.includes("第三行隐藏"), false);
    assert.equal(await page.locator(".primary").count(), 0);
    await panel.getByRole("link", { name: "来源两行ui", exact: true }).focus();
    await page.keyboard.press("Enter");
    await until(async () => (await page.evaluate(() => location.hash)).includes(source.id), "打开来源");
    await stayed(page);
    await page.evaluate((id) => {
      window.location.hash = `#/library/${id}`;
    }, target.id);
    await until(() => panel.getByRole("link", { name: "来源两行ui", exact: true }).isVisible(), "回到目标");
    await panel.scrollIntoViewIfNeeded();
    await page.screenshot({ path: `${shotDir}/backlinks-1280.png` });
    await page.emulateMedia({ colorScheme: "dark" });
    await page.screenshot({ path: `${shotDir}/backlinks-dark.png` });
    await page.emulateMedia({ colorScheme: "light" });
    await page.setViewportSize({ width: 560, height: 800 });
    await sideSettled(page);
    await panel.scrollIntoViewIfNeeded();
    await noHorizontalScroll(page);
    const box = await panel.boundingBox();
    assert.ok(box);
    assert.ok(box.x >= -1 && box.x + box.width <= 561);
    await page.screenshot({ path: `${shotDir}/backlinks-560.png` });
    await page.setViewportSize({ width: 1280, height: 800 });
    await until(
      async () => page.locator("nav.side").evaluate((node) => getComputedStyle(node).visibility !== "hidden"),
      "侧栏回来",
    );
    const menuButton = page.locator("nav").getByRole("button", { name: "来源两行ui的菜单", exact: true });
    await activate(menuButton);
    await activate(page.getByRole("menuitem", { name: "移到垃圾箱", exact: true }));
    await until(() => panel.getByText("还没有页面提到这里", { exact: true }).isVisible(), "垃圾箱后名单清空");
    assert.equal(await panel.getByRole("link", { name: "来源两行ui", exact: true }).count(), 0);
    assert.equal((await page.evaluate(() => location.hash)).includes(target.id), true);
    await stayed(page);
    await page.evaluate(() => {
      window.location.hash = "#/trash";
    });
    await page.getByRole("heading", { name: "垃圾箱", exact: true }).waitFor();
    const row = page.locator("tr", { hasText: "来源两行ui" });
    await activate(row.getByRole("button", { name: "恢复", exact: true }));
    await until(async () => (await page.getByRole("button", { name: "恢复", exact: true }).count()) === 0, "已恢复");
    await page.evaluate((id) => {
      window.location.hash = `#/library/${id}`;
    }, target.id);
    await until(() => panel.getByRole("link", { name: "来源两行ui", exact: true }).isVisible(), "恢复后来源回来");
    await stayed(page);
    await activate(page.locator("nav").getByRole("button", { name: "来源两行ui的菜单", exact: true }));
    await activate(page.getByRole("menuitem", { name: "移到垃圾箱", exact: true }));
    await until(() => panel.getByText("还没有页面提到这里", { exact: true }).isVisible(), "再次送进垃圾箱");
    await page.evaluate(() => {
      window.location.hash = "#/trash";
    });
    const again = page.locator("tr", { hasText: "来源两行ui" });
    await again.waitFor();
    await activate(again.getByRole("button", { name: "彻底删除", exact: true }));
    const purge = page.getByRole("dialog", { name: "彻底删除" });
    await activate(purge.getByRole("button", { name: "彻底删除", exact: true }));
    await until(async () => (await page.locator("tr", { hasText: "来源两行ui" }).count()) === 0, "已彻底删除");
    await page.evaluate((id) => {
      window.location.hash = `#/library/${id}`;
    }, target.id);
    await until(() => panel.getByText("还没有页面提到这里", { exact: true }).isVisible(), "彻底删除后不再出现");
    assert.equal(await panel.getByRole("link", { name: "来源两行ui", exact: true }).count(), 0);
    await stayed(page);
  } finally {
    await page.close();
  }
});

test("来源标题和引用片段按文本显示", async () => {
  const title = "<img src=x onerror=alert(1)>";
  const source = await createPage(title);
  const target = await createPage("目标转义ui");
  await putBlocks(source.id, [
    block({ id: "xss-line", sortKey: "a0", content: [text("<script>alert(1)</script>"), { type: "pageMention", props: { pageId: target.id } }] }),
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, target.id);
    const panel = panelIn(page.locator("main"));
    await until(async () => (await panel.innerText()).includes(title), "标题原文");
    const shown = await panel.innerText();
    assert.equal(shown.includes("<script>alert(1)</script>"), true);
    assert.equal(await panel.locator("img, script").count(), 0);
    await activate(panel.getByRole("link", { name: title, exact: true }));
    await until(async () => (await page.evaluate(() => location.hash)).includes(source.id), "键盘打开来源");
  } finally {
    await page.close();
  }
});
