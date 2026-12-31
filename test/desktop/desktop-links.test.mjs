import assert from "node:assert/strict";
import { test } from "node:test";
import { launchDesktopSession } from "../../scripts/desktop-session.mjs";
import { acceptDefaultDataDir, gotoHash, recordsIn } from "../helpers/desktop-suite.mjs";
import { paragraph, sortKey } from "../helpers/records.mjs";
import { openPageMenu } from "../helpers/ui-suite.mjs";
import { until } from "../helpers/wait.mjs";

test("贴进来的块链接在同一个窗口里打开，停在那一块，没保存完的字不丢", async () => {
  const session = await launchDesktopSession();
  try {
    const { app, page } = session;
    await acceptDefaultDataDir(page);
    const records = recordsIn(page);
    const target = await records.createPage({ title: "被链接页" });
    await records.putBlocks(target.id, Array.from({ length: 45 }, (_, index) => paragraph(`linked-${index}`, sortKey(index), `被链接页第 ${index} 段`)));
    const source = await records.createPage({ title: "贴链接页" });
    await records.putBlocks(source.id, [paragraph("paste1", "a0", "看这里"), paragraph("paste2", "a1", "接着写")]);
    const atTop = async () => {
      const top = await page.getByText("被链接页第 20 段", { exact: true }).evaluate((node) => node.getBoundingClientRect().top);
      const bar = await page.locator(".top").evaluate((node) => node.getBoundingClientRect().bottom);
      return top >= bar && top < bar + 60;
    };

    // 用键盘开页面菜单：虚拟显示器上的真实指针会让悬停出来的把手消失。
    await gotoHash(page, `#/library/${target.id}`);
    await page.getByText("被链接页第 20 段", { exact: true }).waitFor();
    await openPageMenu(page);
    // 桌面版没有选项卡，菜单里不给这一项。
    assert.equal(await page.getByRole("menuitem", { name: "在新选项卡中打开", exact: true }).count(), 0);
    await page.getByRole("menuitem", { name: "拷贝链接", exact: true }).click();
    const pageUrl = `workbench://app/#/library/${target.id}`;
    await until(async () => (await app.evaluate(({ clipboard }) => clipboard.readText())) === pageUrl, "剪贴板里是桌面版的页面链接");
    const url = `${pageUrl}/linked-20`;
    await app.evaluate(({ clipboard }, text) => clipboard.writeText(text), url);

    await gotoHash(page, `#/library/${source.id}`);
    await page.getByText("看这里", { exact: true }).click({ clickCount: 3 });
    await page.keyboard.press("Control+v");
    const link = page.locator(".bn-editor a", { hasText: "看这里" });
    await link.waitFor();
    assert.equal(await link.getAttribute("href"), url);

    // 刚打的字还没存就点链接。窗口上的标记还在，说明没有重新载入。
    await page.evaluate(() => { window.sameDocument = true; });
    await page.getByText("接着写", { exact: true }).click();
    await page.keyboard.type("刚打的字");
    await link.click();
    await until(atTop, "停在第 20 段");
    assert.equal(app.windows().length, 1);
    await until(async () => {
      const saved = JSON.stringify(await records.getBlocks(source.id));
      return saved.includes("刚打的字") && saved.includes(url);
    }, "离开前的字已保存");

    // 地址和当前一样时只重新定位。
    await page.waitForTimeout(1100);
    await page.evaluate(() => window.scrollTo(0, 0));
    assert.equal(await page.evaluate((value) => window.open(value, "_blank") === null, url), true);
    await until(atTop, "再点一次又回到第 20 段");
    assert.equal(await page.evaluate(() => window.sameDocument), true);
    assert.equal(app.windows().length, 1);
  } finally {
    await session.close();
  }
});
