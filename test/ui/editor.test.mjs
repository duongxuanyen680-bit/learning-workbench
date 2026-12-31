import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { block, paragraph, USER_B, USER_HEADER } from "../helpers/records.mjs";
import { openUi } from "../helpers/ui-suite.mjs";
import { until } from "../helpers/wait.mjs";

const { server, browser, shotDir, api, openPage, waitSaved, createPage, getBlocks, putBlocks } = await openUi("editor");

const digits = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

test("打一段字，刷新后正文还在", async () => {
  const created = await createPage("正文");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    const focused = await page.evaluate(() => Boolean(document.activeElement?.closest(".bn-editor")));
    assert.equal(focused, false);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("刷新后还在的句子");
    await waitSaved(page, created.id, ["刷新后还在的句子"]);
    await page.reload();
    await page.getByText("刷新后还在的句子", { exact: true }).waitFor();
    const blocks = await getBlocks(created.id);
    assert.equal(JSON.stringify(blocks).includes("刷新后还在的句子"), true);
  } finally {
    await page.close();
  }
});

test("列表三层嵌套，刷新后层级还在", async () => {
  const created = await createPage("嵌套");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("- 甲层");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await page.keyboard.type("乙层");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Tab");
    await page.keyboard.type("丙层");
    await waitSaved(page, created.id, ["甲层", "乙层", "丙层"]);
    await page.reload();
    await page.getByText("丙层", { exact: true }).waitFor();
    const blocks = await getBlocks(created.id);
    const byText = (needle) => blocks.find((block) => JSON.stringify(block.content).includes(needle));
    const top = byText("甲层");
    const mid = byText("乙层");
    const leaf = byText("丙层");
    assert.ok(top && mid && leaf);
    assert.equal(top.parentBlockId, null);
    assert.equal(mid.parentBlockId, top.id);
    assert.equal(leaf.parentBlockId, mid.id);
  } finally {
    await page.close();
  }
});

test("超过 32KB 的一块有提示，编辑器还在，GET 没有这半块", async () => {
  const created = await createPage("太大");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await page.locator(".bn-editor").click();
    const huge = "x".repeat(40000);
    await page.locator(".bn-editor").evaluate((element, text) => {
      element.focus();
      document.execCommand("insertText", false, text);
    }, huge);
    await page.getByRole("alert").filter({ hasText: "这一块超过 32KB，没有写入。内容还在编辑器里。" }).waitFor();
    const visible = await page.locator(".bn-editor").innerText();
    assert.equal(visible.includes("x".repeat(20)), true);
    const stored = JSON.stringify(await getBlocks(created.id));
    assert.equal(stored.includes("x".repeat(100)), false);
  } finally {
    await page.close();
  }
});

test("浏览器离线后继续打字，提示还在，恢复前 GET 仍是旧内容", async () => {
  const created = await createPage("离线");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("在线句子");
    await waitSaved(page, created.id, ["在线句子"]);
    const before = JSON.stringify(await getBlocks(created.id));
    await page.context().setOffline(true);
    await page.keyboard.type("离线句子");
    await page.getByRole("alert").filter({ hasText: "没能保存正文。这段还在页面上，恢复网络后再试。" }).waitFor();
    const visible = await page.locator(".bn-editor").innerText();
    assert.equal(visible.includes("在线句子"), true);
    assert.equal(visible.includes("离线句子"), true);
    const after = JSON.stringify(await getBlocks(created.id));
    assert.equal(after, before);
    assert.equal(after.includes("离线句子"), false);
  } finally {
    await page.context().setOffline(false);
    await page.close();
  }
});

test("51 块的页空等两秒仍是 51 块，改一块只写入这一块", async () => {
  const created = await createPage("五十一");
  const upserts = Array.from({ length: 51 }, (_, index) => paragraph(`blk${String(index).padStart(2, "0")}`, `a${digits[index]}`, `块${index}`));
  await putBlocks(created.id, upserts.slice(0, 50));
  await putBlocks(created.id, upserts.slice(50));
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let puts = 0;
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().includes("/blocks")) {
      puts += 1;
    }
  });
  try {
    await openPage(page, created.id);
    await page.getByText("块0", { exact: true }).waitFor();
    await page.getByText("块50", { exact: true }).waitFor();
    await page.waitForTimeout(2000);
    assert.equal(puts, 0);
    assert.equal((await getBlocks(created.id)).length, 51);
    await page.getByText("块0", { exact: true }).click();
    await page.keyboard.press("End");
    await page.keyboard.type("改");
    await waitSaved(page, created.id, ["块0改"]);
    const bodies = [];
    const blocks = await getBlocks(created.id);
    assert.equal(blocks.length, 51);
    const changed = blocks.filter((block) => JSON.stringify(block.content).includes("块0改"));
    assert.equal(changed.length, 1);
    assert.ok(blocks.filter((block) => block.id !== changed[0].id).every((block) => block.version === 1));
    assert.equal(puts >= 1, true);
    void bodies;
  } finally {
    await page.close();
  }
});

test("快捷输入刷新后还在：标题、列表、待办、引用、代码、分隔线和加粗", async () => {
  const created = await createPage("快捷");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("# 一级标题");
    await page.keyboard.press("Enter");
    await page.keyboard.type("## 二级标题");
    await page.keyboard.press("Enter");
    await page.keyboard.type("- 无序一项");
    await page.keyboard.press("Enter");
    await page.keyboard.type("1. 有序一项");
    await page.keyboard.press("Enter");
    await page.keyboard.type("[] 待办一项");
    await page.keyboard.press("Enter");
    await page.keyboard.type("> 引用一句");
    await page.keyboard.press("Enter");
    await page.keyboard.type("``` ");
    await page.keyboard.type("代码一行");
    await page.keyboard.press("Shift+Enter");
    await page.keyboard.type("---");
    await page.keyboard.press("Enter");
    await page.keyboard.type("加粗这句");
    await page.keyboard.press("Control+a");
    await page.keyboard.press("Control+b");
    await waitSaved(page, created.id, ["一级标题", "二级标题", "无序一项", "有序一项", "待办一项", "引用一句", "代码一行", "加粗这句"]);
    await page.reload();
    await page.getByText("一级标题", { exact: true }).waitFor();
    const blocks = await getBlocks(created.id);
    const find = (needle) => blocks.find((block) => JSON.stringify(block).includes(needle));
    assert.equal(find("一级标题")?.type, "heading");
    assert.equal(find("一级标题")?.props.level, 1);
    assert.equal(find("二级标题")?.type, "heading");
    assert.equal(find("二级标题")?.props.level, 2);
    assert.equal(find("无序一项")?.type, "bulletListItem");
    assert.equal(find("有序一项")?.type, "numberedListItem");
    assert.equal(find("待办一项")?.type, "checkListItem");
    assert.equal(find("引用一句")?.type, "quote");
    assert.equal(find("代码一行")?.type, "codeBlock");
    assert.equal(blocks.some((block) => block.type === "divider"), true);
    const bold = find("加粗这句");
    assert.equal(bold?.type, "paragraph");
    assert.equal(JSON.stringify(bold?.content).includes("\"bold\":true"), true);
  } finally {
    await page.close();
  }
});

test("斜杠菜单能看见段落，Esc 回到编辑器，Tab 不会困住", async () => {
  const created = await createPage("斜杠");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("/");
    await page.getByText("段落", { exact: true }).waitFor();
    await page.getByText("一级标题", { exact: true }).waitFor();
    await page.getByText("检查清单", { exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await until(async () => page.evaluate(() => Boolean(document.activeElement?.closest(".bn-editor"))), "focus editor");
    await page.keyboard.type("/分隔");
    await page.getByText("分隔线", { exact: true }).waitFor();
    let left = false;
    for (let step = 0; step < 20; step += 1) {
      await page.keyboard.press("Tab");
      left = await page.evaluate(() => {
        const menu = document.querySelector(".bn-suggestion-menu, .bn-ak-menu");
        const active = document.activeElement;
        return !menu || !active || !menu.contains(active);
      });
      if (left) {
        break;
      }
    }
    assert.equal(left, true);
  } finally {
    await page.close();
  }
});

test("@ 只能选自己的页，刷新后 page id 还在", async () => {
  const { body: other } = await api("/api/pages", {
    method: "POST",
    headers: { [USER_HEADER]: USER_B },
    body: JSON.stringify({ title: "别人的笔记xyz", icon: null, parentId: null }),
  });
  const own = await createPage("自己的笔记");
  const target = await createPage("目标页xyz");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, own.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("@目标页xyz");
    const menu = page.locator(".bn-suggestion-menu, .bn-ak-menu");
    await menu.getByText("目标页xyz", { exact: true }).waitFor();
    assert.equal(await page.getByText("别人的笔记xyz", { exact: true }).count(), 0);
    await menu.getByText("目标页xyz", { exact: true }).click();
    await waitSaved(page, own.id, [target.id]);
    await page.reload();
    await page.getByText("目标页xyz", { exact: true }).waitFor();
    const stored = JSON.stringify(await getBlocks(own.id));
    assert.equal(stored.includes(target.id), true);
    assert.equal(stored.includes(other.id), false);
  } finally {
    await page.close();
  }
});

test("键盘上移后刷新，顺序还是新的", async () => {
  const created = await createPage("移动");
  await putBlocks(created.id, [paragraph("moveup", "a0", "上面"), paragraph("movedown", "a1", "下面")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await page.getByText("下面", { exact: true }).click();
    await page.keyboard.press("Alt+ArrowUp");
    await waitSaved(page, created.id, ["下面"]);
    await page.reload();
    await page.getByText("下面", { exact: true }).waitFor();
    const blocks = (await getBlocks(created.id)).filter((block) => block.parentBlockId === null);
    const order = blocks.map((block) => JSON.stringify(block.content));
    const up = order.findIndex((item) => item.includes("下面"));
    const down = order.findIndex((item) => item.includes("上面"));
    assert.equal(up >= 0 && down >= 0 && up < down, true);
  } finally {
    await page.close();
  }
});

test("读不出来的块不打开编辑器，也不保存", async () => {
  const created = await createPage("坏块");
  await putBlocks(created.id, [
    {
      id: "badhead",
      parentBlockId: null,
      sortKey: "a0",
      type: "heading",
      props: { level: 4 },
      content: [{ type: "text", text: "四级标题", styles: {} }],
      baseVersion: null,
    },
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let puts = 0;
  page.on("request", (request) => {
    if (request.method() === "PUT" && request.url().includes("/blocks")) {
      puts += 1;
    }
  });
  try {
    await page.goto(`${server.origin}/#/library/${encodeURIComponent(created.id)}`);
    await page.getByRole("alert").filter({ hasText: "这一页有一块读不出来，没有打开编辑器，也没有保存。" }).waitFor();
    assert.equal(await page.locator(".bn-editor").count(), 0);
    await page.waitForTimeout(1200);
    assert.equal(puts, 0);
    const blocks = await getBlocks(created.id);
    assert.equal(blocks.length, 1);
    assert.equal(blocks[0].props.level, 4);
  } finally {
    await page.close();
  }
});

test("拖拽手柄热区至少 44px", async () => {
  const created = await createPage("手柄");
  await putBlocks(created.id, [paragraph("handle1", "a0", "手柄这段")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await page.getByText("手柄这段", { exact: true }).hover();
    const button = page.getByRole("button", { name: "打开菜单" });
    await button.waitFor();
    const box = await button.boundingBox();
    assert.ok(box);
    assert.equal(box.width >= 44, true);
    assert.equal(box.height >= 44, true);
  } finally {
    await page.close();
  }
});

test("别处改过的页冲突时，输入还在，编辑器不被覆盖", async () => {
  const created = await createPage("冲突");
  await putBlocks(created.id, [paragraph("conf1", "a0", "旧内容")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await page.getByText("旧内容", { exact: true }).waitFor();
    const current = await getBlocks(created.id);
    await putBlocks(created.id, [
      {
        id: "conf1",
        parentBlockId: null,
        sortKey: "a0",
        type: "paragraph",
        props: current[0].props,
        content: [{ type: "text", text: "服务器改过", styles: {} }],
        baseVersion: current[0].version,
      },
    ]);
    await page.getByText("旧内容", { exact: true }).click();
    await page.keyboard.press("Control+a");
    await page.keyboard.type("本地还在");
    await page.getByRole("alert").filter({ hasText: "没能保存。这一页在别处被改过。你输入的还在。" }).waitFor();
    const visible = await page.locator(".bn-editor").innerText();
    assert.equal(visible.includes("本地还在"), true);
    const stored = JSON.stringify(await getBlocks(created.id));
    assert.equal(stored.includes("服务器改过"), true);
    assert.equal(stored.includes("本地还在"), false);
  } finally {
    await page.close();
  }
});

test("409 时服务器内容和本地一致，就接上版本并显示已保存", async () => {
  const created = await createPage("对齐");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let pending = null;
  await page.route("**/api/pages/*/blocks*", async (route) => {
    const request = route.request();
    if (request.method() === "PUT" && !pending) {
      pending = JSON.parse(request.postData() ?? "{}");
      await route.fulfill({
        status: 409,
        contentType: "application/json",
        body: JSON.stringify({ error: { code: "CONFLICT", message: "Block version conflict" } }),
      });
      return;
    }
    if (request.method() === "GET" && pending) {
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify({
          blocks: pending.upserts.map((item) => ({
            id: item.id,
            parentBlockId: item.parentBlockId,
            sortKey: item.sortKey,
            type: item.type,
            props: item.props,
            content: item.content,
            version: (item.baseVersion ?? 0) + 1,
            updatedAt: "2026-01-01T00:00:00.000Z",
          })),
          nextCursor: null,
        }),
      });
      return;
    }
    await route.continue();
  });
  try {
    await openPage(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("对齐这句话");
    await page.getByText("已保存", { exact: true }).waitFor();
    assert.equal(await page.getByText("没能保存。这一页在别处被改过。你输入的还在。").count(), 0);
    assert.equal((await page.locator(".bn-editor").innerText()).includes("对齐这句话"), true);
  } finally {
    await page.unroute("**/api/pages/*/blocks*");
    await page.close();
  }
});

test("行内公式插入、渲染、再编辑，刷新后是新内容", async () => {
  const created = await createPage("公式");
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const formulas = [
    ["fraction", "分式 $$\\frac{a}{b}$$ 同行"],
    ["sqrt", "根号 $$\\sqrt{x}$$"],
    ["integral", "积分 $$\\int_{0}^{1} x dx$$"],
    ["sum", "求和 $$\\sum_{i=1}^{n} i$$"],
    ["scripts", "上下标 $$x_{i}^{2}$$"],
    ["matrix", "矩阵 $$\\begin{pmatrix} a & b \\\\ c & d \\end{pmatrix}$$"],
    ["greek", "希腊 $$\\alpha+\\beta=\\gamma$$"],
    ["limit", "极限 $$\\lim_{x \\to 0} x$$"],
  ];
  try {
    await openPage(page, created.id);
    await page.locator(".bn-editor").click();
    for (const [name, typed] of formulas) {
      await page.keyboard.type(typed);
      await page.keyboard.press("Enter");
      await until(async () => (await page.locator(".katex").count()) >= formulas.findIndex((item) => item[0] === name) + 1, name);
      await page.locator(".katex").nth(formulas.findIndex((item) => item[0] === name)).screenshot({ path: path.join(shotDir, `${name}.png`) });
    }
    await page.locator(".bn-editor").screenshot({ path: path.join(shotDir, "inline-align.png") });
    await page.keyboard.type("坏公式 $$\\notacommand$$");
    await page.getByRole("alert").filter({ hasText: "公式有误" }).waitFor();
    await page.locator(".math-error").first().screenshot({ path: path.join(shotDir, "invalid.png") });
    const first = page.locator(".bn-inline-content .bn-preview-container").first();
    await first.click();
    const source = page.getByLabel("公式源码").first();
    await source.waitFor();
    await source.click();
    await page.keyboard.press("Control+a");
    await page.keyboard.type("\\frac{3}{4}");
    await page.keyboard.press("Enter");
    await waitSaved(page, created.id, ["\\frac{3}{4}"]);
    await page.locator(".katex").first().screenshot({ path: path.join(shotDir, "edit-flow.png") });
    await page.reload();
    await page.locator(".katex").first().waitFor();
    const storedBlocks = await getBlocks(created.id);
    const storedText = JSON.stringify(storedBlocks);
    const storedSources = [];
    const walkStored = (value) => {
      if (typeof value === "string") {
        storedSources.push(value);
      } else if (Array.isArray(value)) {
        value.forEach(walkStored);
      } else if (value && typeof value === "object") {
        Object.values(value).forEach(walkStored);
      }
    };
    walkStored(storedBlocks);
    assert.equal(storedSources.some((item) => item.includes("\\frac{3}{4}")), true);
    assert.equal(storedSources.some((item) => item.includes("\\sqrt{x}")), true);
    assert.equal(storedSources.some((item) => item.includes("\\alpha+\\beta=\\gamma")), true);
    assert.equal(storedText.includes("同行"), true);
    await page.locator(".bn-editor").click();
    // prosemirror-view 在获得焦点 20 毫秒后校正一次光标，会盖掉恰好同时按下的方向键；同样时长、更晚登记的定时器必在它之后。
    await page.evaluate(() => new Promise((resolve) => setTimeout(resolve, 20)));
    await page.keyboard.press("Control+End");
    await page.keyboard.type("越过");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.type("前");
    await waitSaved(page, created.id, ["前越过"]);
  } finally {
    await page.close();
  }
});

test("公式深色模式可读", async () => {
  const created = await createPage("深色公式");
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 }, colorScheme: "dark" });
  const page = await context.newPage();
  try {
    await openPage(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("深色 $$\\frac{1}{2}$$");
    await page.locator(".katex").waitFor();
    await page.locator(".bn-editor").screenshot({ path: path.join(shotDir, "dark.png") });
    const color = await page.locator(".bn-editor").evaluate((element) => getComputedStyle(element).color);
    assert.equal(color === "rgb(0, 0, 0)" || color === "rgba(0, 0, 0, 1)", false);
  } finally {
    await context.close();
  }
});

test("公式块可渲染，行内公式可删除并撤销", async () => {
  const created = await createPage("公式块");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("/公式");
    await page.locator(".bn-suggestion-menu, .bn-ak-menu").getByText("公式", { exact: true }).click();
    await page.getByText("添加公式", { exact: true }).click();
    await page.getByLabel("公式源码").waitFor();
    await page.keyboard.type("\\int_0^1 x dx");
    await page.keyboard.press("Enter");
    await page.locator(".katex").waitFor();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.type("可删 $$a^2$$");
    await until(async () => (await page.locator(".katex").count()) >= 2, "inline math");
    await page.waitForTimeout(700);
    await page.keyboard.press("Shift+ArrowLeft");
    await page.keyboard.press("Backspace");
    await until(async () => (await page.locator(".katex").count()) === 1, "deleted inline");
    await page.keyboard.press("Control+z");
    await until(async () => (await page.locator(".katex").count()) >= 2, "undo inline");
    await waitSaved(page, created.id, ["\\int_0^1 x dx"]);
  } finally {
    await page.close();
  }
});

test("行内公式的竖直中心落在文字行里", async () => {
  const created = await createPage("同行");
  await putBlocks(created.id, [
    {
      id: "lineformula",
      parentBlockId: null,
      sortKey: "a0",
      type: "paragraph",
      props: {},
      content: [
        { type: "text", text: "当 x 趋近于 0 时，", styles: {} },
        { type: "mathInline", props: { formula: "\\lim_{x \\to 0} \\frac{\\sin x}{x} = 1" } },
        { type: "text", text: "。这行公式和文字在同一行。", styles: {} },
      ],
      baseVersion: null,
    },
  ]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await page.locator(".katex").waitFor();
    const aligned = await page.evaluate(() => {
      const formula = document.querySelector(".bn-editor .katex");
      const host = formula?.closest(".bn-inline-content");
      if (!formula || !host) {
        return { onLine: false, lines: [] };
      }
      const box = formula.getBoundingClientRect();
      const center = box.top + box.height / 2;
      const lines = [];
      const walker = document.createTreeWalker(host, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const node = walker.currentNode;
        if (!node.textContent?.trim()) {
          continue;
        }
        if (node.parentElement?.closest(".katex, .math-inline, .math-inline-source, .math-error")) {
          continue;
        }
        const range = document.createRange();
        range.selectNodeContents(node);
        for (const rect of range.getClientRects()) {
          if (rect.width > 0 && rect.height > 0) {
            lines.push({ top: rect.top, bottom: rect.bottom, height: rect.height });
          }
        }
      }
      return {
        onLine: lines.some((rect) => center >= rect.top - 1 && center <= rect.bottom + 1),
        lines,
      };
    });
    assert.equal(aligned.onLine, true);
    assert.ok(aligned.lines.length >= 1);
    assert.ok(aligned.lines.every((rect) => rect.height < 96), JSON.stringify(aligned.lines));
  } finally {
    await page.close();
  }
});

test("聚焦正文没有外框，菜单项按钮和公式输入仍有焦点环", async () => {
  const created = await createPage("焦点");
  await putBlocks(created.id, [paragraph("focus1", "a0", "一句")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    const editor = page.locator(".bn-editor");
    await editor.click();
    const editorRing = await editor.evaluate((element) => {
      const offenders = [];
      let node = element;
      while (node && node !== document.body) {
        const style = getComputedStyle(node);
        const width = Number.parseFloat(style.outlineWidth) || 0;
        if (style.outlineStyle !== "none" && width >= 1) {
          offenders.push(String(node.className));
        }
        node = node.parentElement;
      }
      return offenders;
    });
    assert.deepEqual(editorRing, []);

    await page.getByText("一句", { exact: true }).hover();
    const handle = page.getByRole("button", { name: "打开菜单" });
    await handle.waitFor();
    await page.keyboard.press("Shift");
    await handle.focus();
    const handleRing = await handle.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        active: document.activeElement === element,
        style: style.outlineStyle,
        width: Number.parseFloat(style.outlineWidth) || 0,
        color: style.outlineColor,
      };
    });
    assert.equal(handleRing.active, true);
    assert.equal(handleRing.style, "solid");
    assert.ok(handleRing.width >= 2);
    assert.equal(handleRing.color, "rgb(0, 0, 0)");

    await page.keyboard.press("Escape");
    await page.getByText("一句", { exact: true }).hover();
    await handle.waitFor();
    await handle.click();
    await page.getByRole("menuitem", { name: "拷贝链接" }).waitFor();
    await page.keyboard.press("Shift");
    const itemRing = await page.evaluate(() => {
      const item = document.querySelector("[role=menuitem]");
      if (!(item instanceof HTMLElement)) {
        return null;
      }
      let recorded = null;
      const onFocus = () => {
        const style = getComputedStyle(item);
        recorded = {
          matches: item.matches(":focus-visible"),
          style: style.outlineStyle,
          width: Number.parseFloat(style.outlineWidth) || 0,
          color: style.outlineColor,
        };
      };
      item.addEventListener("focus", onFocus, true);
      item.focus();
      item.removeEventListener("focus", onFocus, true);
      return recorded;
    });
    assert.ok(itemRing);
    assert.equal(itemRing.matches, true);
    assert.equal(itemRing.style, "solid");
    assert.ok(itemRing.width >= 2);
    assert.equal(itemRing.color, "rgb(0, 0, 0)");
    await page.keyboard.press("Escape");

    await editor.click();
    await page.keyboard.press("End");
    await page.keyboard.type(" $$a$$");
    await page.locator(".katex").waitFor();
    await page.locator(".math-inline-preview").first().click();
    const source = page.getByLabel("公式源码");
    await source.waitFor();
    const sourceRing = await source.evaluate((element) => {
      const style = getComputedStyle(element);
      return {
        active: document.activeElement === element,
        style: style.outlineStyle,
        width: Number.parseFloat(style.outlineWidth) || 0,
        color: style.outlineColor,
      };
    });
    assert.equal(sourceRing.active, true);
    assert.equal(sourceRing.style, "solid");
    assert.ok(sourceRing.width >= 2);
    assert.equal(sourceRing.color, "rgb(0, 0, 0)");
  } finally {
    await page.close();
  }
});

async function openHandle(page, text) {
  await page.getByText(text, { exact: true }).hover();
  const handle = page.getByRole("button", { name: "打开菜单" });
  await handle.waitFor();
  await handle.click();
  await page.getByRole("menu", { name: "块操作" }).waitFor();
  return handle;
}

test("块菜单能按字过滤，没有匹配时说明没有操作", async () => {
  const created = await createPage("搜索菜单");
  await putBlocks(created.id, [paragraph("find1", "a0", "过滤这句")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await openHandle(page, "过滤这句");
    await page.getByRole("menuitem", { name: "拷贝链接" }).waitFor();
    const search = page.getByLabel("搜索操作");
    await search.fill("没有这种操作");
    await page.getByText("没有匹配的操作", { exact: true }).waitFor();
    assert.equal(await page.getByRole("menuitem", { name: "拷贝链接" }).count(), 0);
    await search.fill("副本");
    await page.getByRole("menuitem", { name: "创建副本" }).waitFor();
    assert.equal(await page.getByText("没有匹配的操作", { exact: true }).count(), 0);
    assert.ok((await page.getByRole("menu", { name: "块操作" }).innerText()).includes("个字"));
  } finally {
    await page.close();
  }
});

test("块菜单用方向键进入子菜单，Esc 后焦点回到把手", async () => {
  const created = await createPage("键盘菜单");
  await putBlocks(created.id, [paragraph("key1", "a0", "键盘这句")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    const handle = await openHandle(page, "键盘这句");
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("ArrowRight");
    await page.getByRole("menuitem", { name: "标题 1", exact: true }).waitFor();
    await page.keyboard.press("Escape");
    await until(async () => handle.evaluate((element) => document.activeElement === element), "焦点回到把手");
    assert.equal(await page.getByRole("menu", { name: "块操作" }).count(), 0);
  } finally {
    await page.close();
  }
});

test("转换成标题后，撤销和重做能还原", async () => {
  const created = await createPage("转换");
  await putBlocks(created.id, [paragraph("conv1", "a0", "原句")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await openHandle(page, "原句");
    await page.getByRole("menuitem", { name: "转换成" }).click();
    await page.getByRole("menuitem", { name: "标题 1", exact: true }).click();
    await page.getByRole("heading", { name: "原句", exact: true }).waitFor();
    await page.locator(".bn-editor").click();
    await page.keyboard.press("Control+z");
    await until(async () => (await page.getByRole("heading", { name: "原句", exact: true }).count()) === 0, "撤销标题");
    await page.getByText("原句", { exact: true }).waitFor();
    await page.keyboard.press("Control+y");
    await page.getByRole("heading", { name: "原句", exact: true }).waitFor();
  } finally {
    await page.close();
  }
});

test("文字改成红色后，撤销和重做能还原", async () => {
  const created = await createPage("颜色");
  await putBlocks(created.id, [paragraph("color1", "a0", "红字")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await openHandle(page, "红字");
    await page.getByRole("menuitem", { name: "颜色" }).click();
    await page.getByRole("menuitem", { name: "文字 红色", exact: true }).click();
    await page.locator(".bn-block[data-text-color='red']").waitFor();
    await page.locator(".bn-editor").click();
    await page.keyboard.press("Control+z");
    await until(async () => (await page.locator(".bn-block[data-text-color='red']").count()) === 0, "撤销颜色");
    await page.keyboard.press("Control+y");
    await page.locator(".bn-block[data-text-color='red']").waitFor();
  } finally {
    await page.close();
  }
});

test("拷贝链接放进剪贴板，创建副本后撤销能去掉副本", async () => {
  const created = await createPage("副本链接");
  await putBlocks(created.id, [paragraph("dup1", "a0", "只此一句")]);
  const context = await browser.newContext();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.origin });
  const page = await context.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await openHandle(page, "只此一句");
    await page.getByRole("menuitem", { name: "拷贝链接", exact: true }).click();
    await page.getByText("已拷贝链接", { exact: true }).waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(copied.includes(created.id), true);
    assert.equal(copied.includes("#/library/"), true);
    await openHandle(page, "只此一句");
    await page.getByRole("menuitem", { name: "创建副本" }).click();
    await until(async () => (await page.getByText("只此一句", { exact: true }).count()) === 2, "出现副本");
    await page.locator(".bn-editor").click();
    await page.keyboard.press("Control+z");
    await until(async () => (await page.getByText("只此一句", { exact: true }).count()) === 1, "撤销副本");
    await page.keyboard.press("Control+y");
    await until(async () => (await page.getByText("只此一句", { exact: true }).count()) === 2, "重做副本");
  } finally {
    await page.close();
    await context.close();
  }
});

/** 一页很长的正文，最后一段收在折叠列表里。 */
async function longPage(title, id) {
  const created = await createPage(title);
  const text = (value) => [{ type: "text", text: value, styles: {} }];
  await putBlocks(created.id, Array.from({ length: 30 }, (_, index) => paragraph(`${id}-${index}`, `a${digits[index]}`, `${title}第 ${index} 段`)));
  await putBlocks(created.id, [
    block({ id: `${id}-fold`, sortKey: `a${digits[30]}`, type: "toggleListItem", content: text(`${title}折叠`) }),
    block({ id: `${id}-inner`, parentBlockId: `${id}-fold`, sortKey: "a0", content: text(`${title}里层`) }),
    ...Array.from({ length: 30 }, (_, index) => paragraph(`${id}-tail-${index}`, `a${digits[31 + index]}`, `${title}尾 ${index}`)),
  ]);
  return created;
}

/** 这一段紧挨着顶栏下沿。 */
async function atTop(page, text) {
  const top = await page.getByText(text, { exact: true }).evaluate((node) => node.getBoundingClientRect().top);
  const bar = await page.locator(".top").evaluate((node) => node.getBoundingClientRect().bottom);
  return top >= bar && top < bar + 60;
}

test("块链接打开后停在那一块，后退回到原处，刷新重新定位", async () => {
  const from = await longPage("出发页", "jump-from");
  const to = await longPage("到达页", "jump-to");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  const go = (hash) => page.evaluate((value) => {
    const link = document.createElement("a");
    link.href = value;
    document.body.append(link);
    link.click();
    link.remove();
  }, hash);
  const scrolled = () => page.evaluate(() => window.scrollY);
  try {
    // 直接用地址打开。
    await page.goto(`${server.origin}/#/library/${from.id}/jump-from-20`);
    await until(() => atTop(page, "出发页第 20 段"), "打开就停在第 20 段");
    await page.waitForTimeout(1100);

    // 人滚动以后留在人停下的地方，刷新后重新停在那一块。
    await page.mouse.move(700, 400);
    await page.mouse.wheel(0, -300);
    await until(async () => !(await atTop(page, "出发页第 20 段")), "离开第 20 段");
    await page.waitForTimeout(200);
    assert.equal(await atTop(page, "出发页第 20 段"), false);
    await page.reload();
    await until(() => atTop(page, "出发页第 20 段"), "刷新后停在第 20 段");
    await page.waitForTimeout(1100);
    await page.mouse.wheel(0, -300);
    await until(async () => !(await atTop(page, "出发页第 20 段")), "再次离开第 20 段");

    // 同一条链接再点一次，重新定位。
    await go(`#/library/${from.id}/jump-from-20`);
    await until(() => atTop(page, "出发页第 20 段"), "再点一次又回到第 20 段");

    // 同一页的另一块，再后退。
    await page.waitForTimeout(1100);
    const before = await scrolled();
    await go(`#/library/${from.id}/jump-from-3`);
    await until(() => atTop(page, "出发页第 3 段"), "同一页的第 3 段");
    await page.waitForTimeout(1100);
    await page.goBack();
    await until(async () => Math.abs((await scrolled()) - before) < 4, "后退回到第 20 段");

    // 另一页里收在折叠列表里的一块。
    await go(`#/library/${to.id}/jump-to-inner`);
    await until(() => atTop(page, "到达页里层"), "展开折叠并停在里层");
    await page.waitForTimeout(1100);
    await page.goBack();
    await page.getByText("出发页第 20 段", { exact: true }).waitFor();
    await until(async () => Math.abs((await scrolled()) - before) < 4, "跨页后退回到原处");

    await go(`#/library/${to.id}/gone`);
    await page.getByText("链接指向的内容已经不在这一页。", { exact: true }).waitFor();
    await go(`#/library/${to.id}`);
    await until(async () => (await page.getByText("链接指向的内容已经不在这一页。", { exact: true }).count()) === 0, "提示收起");
    const blocks = await getBlocks(to.id);
    assert.equal(blocks.every((item) => item.version === 1), true);
  } finally {
    await page.close();
  }
});

test("贴进来的块链接能点开，在新窗口停在那一块", async () => {
  const target = await longPage("被链接页", "linked");
  const source = await createPage("贴链接页");
  await putBlocks(source.id, [paragraph("paste1", "a0", "看这里")]);
  const context = await browser.newContext({ viewport: { width: 1280, height: 800 } });
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.origin });
  const page = await context.newPage();
  try {
    await openPage(page, target.id);
    await openHandle(page, "被链接页第 8 段");
    await page.getByRole("menuitem", { name: "拷贝链接", exact: true }).click();
    await page.getByText("已拷贝链接", { exact: true }).waitFor();
    const url = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(url.endsWith(`#/library/${target.id}/linked-8`), true);

    await openPage(page, source.id);
    // 选中文字再贴，文字变成链接。
    await page.getByText("看这里", { exact: true }).click({ clickCount: 3 });
    await page.keyboard.press("Control+v");
    const link = page.locator(".bn-editor a", { hasText: "看这里" });
    await link.waitFor();
    assert.equal(await link.getAttribute("href"), url);
    // 没有选中文字，贴进来就是链接本身。
    await page.keyboard.press("End");
    await page.keyboard.press("Enter");
    await page.keyboard.press("Control+v");
    const bare = page.locator(".bn-editor a", { hasText: url });
    await bare.waitFor();
    await waitSaved(page, source.id, ["linked-8"]);

    // 光标在第二条链接里，编辑器的链接工具条盖着第一条，点第二条。
    const opened = context.waitForEvent("page");
    await bare.click();
    const next = await opened;
    await until(() => atTop(next, "被链接页第 8 段"), "新窗口停在第 8 段");
  } finally {
    await context.close();
  }
});

test("Ctrl+D 创建副本，移动到另一页后撤销能搬回来", async () => {
  const source = await createPage("移出页");
  const target = await createPage("移入页");
  await putBlocks(source.id, [paragraph("move1", "a0", "搬走这句")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, source.id);
    await page.getByText("搬走这句", { exact: true }).click();
    await page.keyboard.press("Control+d");
    await until(async () => (await page.getByText("搬走这句", { exact: true }).count()) === 2, "快捷键副本");
    await page.keyboard.press("Control+z");
    await until(async () => (await page.getByText("搬走这句", { exact: true }).count()) === 1, "撤销快捷键副本");
    await openHandle(page, "搬走这句");
    await page.getByRole("menuitem", { name: "移动到" }).click();
    const picker = page.getByRole("dialog", { name: "移动到" });
    await picker.getByRole("button", { name: "移入页", exact: true }).click();
    await until(async () => {
      const there = await getBlocks(target.id);
      return there.some((block) => JSON.stringify(block.content).includes("搬走这句"));
    }, "句子到了移入页");
    await until(async () => (await page.getByText("搬走这句", { exact: true }).count()) === 0, "原页不再显示");
    await page.locator(".bn-editor").click();
    await page.keyboard.press("Control+z");
    await until(async () => (await page.getByText("搬走这句", { exact: true }).count()) === 1, "撤销后搬回");
    await until(async () => {
      const there = await getBlocks(target.id);
      return there.every((block) => !JSON.stringify(block.content).includes("搬走这句"));
    }, "移入页不再留着");
  } finally {
    await page.close();
  }
});

test("移动后再打字，撤销先去掉刚打的字", async () => {
  const source = await createPage("先打字页");
  const target = await createPage("先打字目标");
  await putBlocks(source.id, [paragraph("type1", "a0", "先搬走")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, source.id);
    await openHandle(page, "先搬走");
    await page.getByRole("menuitem", { name: "移动到" }).click();
    await page.getByRole("dialog", { name: "移动到" }).getByRole("button", { name: "先打字目标", exact: true }).click();
    await until(async () => (await page.getByText("先搬走", { exact: true }).count()) === 0, "原页先空着");
    await page.locator(".bn-editor").click();
    await page.keyboard.type("临时");
    await page.getByText("临时", { exact: true }).waitFor();
    await page.keyboard.press("Control+z");
    await until(async () => (await page.getByText("临时", { exact: true }).count()) === 0, "撤销先去掉刚打的字");
    await until(async () => {
      const there = await getBlocks(target.id);
      return there.some((block) => JSON.stringify(block.content).includes("先搬走"));
    }, "目标页还留着原句");
    await page.keyboard.press("Control+z");
    await page.getByText("先搬走", { exact: true }).waitFor();
    await until(async () => {
      const there = await getBlocks(target.id);
      return there.every((block) => !JSON.stringify(block.content).includes("先搬走"));
    }, "再撤销才把句子搬回来");
  } finally {
    await page.close();
  }
});

test("内容块移至垃圾箱后，撤销能把句子请回来", async () => {
  const created = await createPage("块垃圾箱");
  await putBlocks(created.id, [paragraph("trash1", "a0", "丢掉这句")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await openHandle(page, "丢掉这句");
    await page.getByRole("menuitem", { name: "移至垃圾箱", exact: true }).click();
    await until(async () => (await page.getByText("丢掉这句", { exact: true }).count()) === 0, "句子离开页面");
    await until(async () => {
      const listed = await getBlocks(created.id);
      return listed.every((block) => !JSON.stringify(block.content).includes("丢掉这句"));
    }, "接口里没有这块");
    const trash = await fetch(`${server.origin}/api/trash?pageSize=50`);
    const body = await trash.json();
    assert.equal(body.pages.some((item) => item.id === created.id), false);
    assert.equal(body.blocks.some((item) => item.title.includes("丢掉这句")), true);
    const found = await fetch(`${server.origin}/api/search?q=${encodeURIComponent("丢掉这句")}`);
    assert.equal((await found.text()).includes("丢掉这句"), false);
    await page.locator(".bn-editor").click();
    await page.keyboard.press("Control+z");
    await page.getByText("丢掉这句", { exact: true }).waitFor();
    await until(async () => {
      const listed = await getBlocks(created.id);
      return listed.some((block) => JSON.stringify(block.content).includes("丢掉这句"));
    }, "撤销已经写回服务器");
    await page.keyboard.press("Control+y");
    await until(async () => (await page.getByText("丢掉这句", { exact: true }).count()) === 0, "重做再次移走");
  } finally {
    await page.close();
  }
});

test("内容块撤销后刷新，句子还在", async () => {
  const created = await createPage("块刷新");
  await putBlocks(created.id, [paragraph("keep1", "a0", "刷新还在")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await openHandle(page, "刷新还在");
    await page.getByRole("menuitem", { name: "移至垃圾箱", exact: true }).click();
    await until(async () => (await page.getByText("刷新还在", { exact: true }).count()) === 0, "句子先离开");
    await page.locator(".bn-editor").click();
    await page.keyboard.press("Control+z");
    await until(async () => {
      const listed = await getBlocks(created.id);
      return listed.some((block) => JSON.stringify(block.content).includes("刷新还在"));
    }, "撤销写回后再刷新");
    await page.reload();
    await page.getByText("刷新还在", { exact: true }).waitFor();
  } finally {
    await page.close();
  }
});

test("页面块可以改图标、收藏、重命名、预览、新选项卡、复制、移动和丢进垃圾箱", async () => {
  const parent = await createPage("页面菜单");
  const child = await createPage("子页面", parent.id);
  const other = await createPage("另一页");
  const context = await browser.newContext();
  await context.grantPermissions(["clipboard-read", "clipboard-write"], { origin: server.origin });
  const page = await context.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, parent.id);
    const handle = page.getByRole("button", { name: "页面菜单的块菜单" });
    async function openTitleMenu() {
      await page.getByLabel("页面标题").hover();
      await handle.click();
    }
    await openTitleMenu();
    await page.getByRole("menuitem", { name: "编辑图标" }).click();
    await page.getByRole("menuitem", { name: "星标", exact: true }).click();
    await page.locator("[data-icon='star']").waitFor();
    await page.evaluate(() => {
      document.body.focus();
    });
    await page.keyboard.press("Control+z");
    await until(async () => (await page.locator("[data-icon='star']").count()) === 0, "撤销图标");
    await page.keyboard.press("Control+y");
    await page.locator("[data-icon='star']").waitFor();

    await openTitleMenu();
    await page.getByRole("menuitem", { name: "添加到最爱", exact: true }).click();
    await page.getByRole("region", { name: "收藏" }).getByRole("link", { name: "页面菜单", exact: true }).waitFor();

    await openTitleMenu();
    await page.getByRole("menuitem", { name: "重命名", exact: true }).click();
    const title = page.getByLabel("页面标题");
    await until(async () => title.evaluate((node) => node === document.activeElement), "标题拿到焦点");
    await title.fill("改过的名字");
    await title.blur();
    await page.getByRole("navigation", { name: "面包屑" }).getByText("改过的名字", { exact: true }).waitFor();
    await page.getByRole("treeitem", { name: "改过的名字", exact: true }).waitFor();
    await page.evaluate(() => {
      document.body.focus();
    });
    await page.keyboard.press("Control+z");
    await page.getByLabel("页面标题").waitFor();
    await until(async () => (await page.getByLabel("页面标题").inputValue()) === "页面菜单", "撤销重命名");

    await page.locator(".page-child").filter({ hasText: "子页面" }).hover();
    await page.getByRole("button", { name: "子页面的块菜单" }).click();
    const popupPromise = page.waitForEvent("popup");
    await page.getByRole("menuitem", { name: "在新选项卡中打开", exact: true }).click();
    const popup = await popupPromise;
    await popup.waitForURL((url) => url.hash === `#/library/${child.id}`);
    assert.equal(new URL(popup.url()).hash, `#/library/${child.id}`);
    await popup.close();
    assert.equal(new URL(page.url()).hash, `#/library/${parent.id}`);

    await page.locator(".page-child").filter({ hasText: "子页面" }).hover();
    await page.getByRole("button", { name: "子页面的块菜单" }).click();
    await page.getByRole("menuitem", { name: "在侧边预览中打开", exact: true }).click();
    await page.getByRole("complementary", { name: "侧边预览" }).waitFor();
    assert.equal(new URL(page.url()).hash, `#/library/${parent.id}`);
    await page.getByRole("button", { name: "关闭预览", exact: true }).click();

    await openTitleMenu();
    await page.getByRole("menuitem", { name: "拷贝链接", exact: true }).click();
    await page.getByText("已拷贝链接", { exact: true }).waitFor();
    const copied = await page.evaluate(() => navigator.clipboard.readText());
    assert.equal(copied.includes(parent.id), true);

    await openTitleMenu();
    await page.getByRole("menuitem", { name: "创建副本" }).click();
    await until(async () => (await page.getByRole("treeitem", { name: "页面菜单", exact: true }).count()) === 2, "出现页面副本");
    await page.evaluate(() => {
      document.body.focus();
    });
    await page.keyboard.press("Control+z");
    await until(async () => (await page.getByRole("treeitem", { name: "页面菜单", exact: true }).count()) === 1, "撤销页面副本");

    await openTitleMenu();
    await page.getByRole("menuitem", { name: "移动到" }).click();
    await page.getByRole("dialog", { name: "移动到" }).getByRole("button", { name: "另一页", exact: true }).click();
    await until(async () => {
      const response = await fetch(`${server.origin}/api/pages/${parent.id}`);
      const body = await response.json();
      return body.parentId === other.id;
    }, "页面移到另一页下面");
    await page.evaluate(() => {
      document.body.focus();
    });
    await page.keyboard.press("Control+z");
    await until(async () => {
      const response = await fetch(`${server.origin}/api/pages/${parent.id}`);
      const body = await response.json();
      return body.parentId === null;
    }, "撤销移动");

    await openTitleMenu();
    await page.getByRole("menuitem", { name: "移至垃圾箱", exact: true }).click();
    await page.getByRole("heading", { name: "没有这一页" }).waitFor();
    const trashed = await fetch(`${server.origin}/api/trash?pageSize=50`);
    const trashBody = await trashed.json();
    assert.equal(trashBody.pages.some((item) => item.id === parent.id), true);
    await page.evaluate(() => {
      document.body.focus();
    });
    await page.keyboard.press("Control+z");
    await page.getByLabel("页面标题").waitFor();
    await until(async () => {
      const response = await fetch(`${server.origin}/api/pages/${parent.id}`);
      return response.status === 200;
    }, "撤销后页面恢复");
  } finally {
    await page.close();
    await context.close();
  }
});

test("收藏可以撤销和重做，之后撤销重命名不会把收藏清掉", async () => {
  const created = await createPage("收藏撤销");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await page.getByRole("button", { name: "收藏撤销的菜单" }).click();
    await page.getByRole("menuitem", { name: "收藏", exact: true }).click();
    await page.getByRole("region", { name: "收藏" }).getByRole("link", { name: "收藏撤销", exact: true }).waitFor();
    await page.evaluate(() => {
      document.body.focus();
    });
    await page.keyboard.press("Control+z");
    await until(async () => (await page.getByRole("region", { name: "收藏" }).getByRole("link", { name: "收藏撤销", exact: true }).count()) === 0, "侧栏撤销收藏");
    await until(async () => {
      const response = await fetch(`${server.origin}/api/pages/${created.id}`);
      const body = await response.json();
      return body.isFavorite === false;
    }, "接口里也不再收藏");
    await page.keyboard.press("Control+y");
    await page.getByRole("region", { name: "收藏" }).getByRole("link", { name: "收藏撤销", exact: true }).waitFor();

    await page.getByLabel("页面标题").hover();
    await page.getByRole("button", { name: "收藏撤销的块菜单" }).click();
    await page.getByRole("menuitem", { name: "从最爱移除", exact: true }).click();
    await until(async () => (await page.getByRole("region", { name: "收藏" }).getByRole("link", { name: "收藏撤销", exact: true }).count()) === 0, "标题菜单取消收藏");
    await page.evaluate(() => {
      document.body.focus();
    });
    await page.keyboard.press("Control+z");
    await page.getByRole("region", { name: "收藏" }).getByRole("link", { name: "收藏撤销", exact: true }).waitFor();

    await page.getByLabel("页面标题").hover();
    await page.getByRole("button", { name: "收藏撤销的块菜单" }).click();
    await page.getByRole("menuitem", { name: "重命名", exact: true }).click();
    const title = page.getByLabel("页面标题");
    await title.fill("改过的收藏");
    await title.blur();
    await page.getByRole("navigation", { name: "面包屑" }).getByText("改过的收藏", { exact: true }).waitFor();
    await page.getByRole("treeitem", { name: "改过的收藏", exact: true }).waitFor();
    await page.evaluate(() => {
      document.body.focus();
    });
    await page.keyboard.press("Control+z");
    await until(async () => (await page.getByLabel("页面标题").inputValue()) === "收藏撤销", "撤销的是重命名");
    await page.getByRole("region", { name: "收藏" }).getByRole("link", { name: "收藏撤销", exact: true }).waitFor();
  } finally {
    await page.close();
  }
});

async function assertMenuInside(page, name) {
  const menu = page.getByRole("menu", { name });
  await menu.waitFor();
  const box = await menu.evaluate((element) => {
    const rect = element.getBoundingClientRect();
    const cx = rect.left + rect.width / 2;
    const cy = rect.top + rect.height / 2;
    const hit = document.elementFromPoint(cx, cy);
    const style = getComputedStyle(element);
    return {
      top: rect.top,
      left: rect.left,
      right: rect.right,
      bottom: rect.bottom,
      width: window.innerWidth,
      height: window.innerHeight,
      contains: Boolean(hit && element.contains(hit)),
      hit: hit ? `${hit.tagName}.${String(hit.className)}` : "",
    };
  });
  assert.ok(box.top >= -0.5 && box.left >= -0.5 && box.right <= box.width + 0.5 && box.bottom <= box.height + 0.5, JSON.stringify(box));
  assert.equal(box.contains, true, JSON.stringify(box));
}

test("块菜单和颜色子菜单在矮视口和窄视口里都盖住正文", async () => {
  const created = await createPage("视口菜单");
  await putBlocks(created.id, [paragraph("view1", "a0", "视口这句")]);
  for (const viewport of [
    { width: 1280, height: 640 },
    { width: 540, height: 800 },
  ]) {
    const page = await browser.newPage({ viewport });
    try {
      await openPage(page, created.id);
      await openHandle(page, "视口这句");
      const menuText = await page.getByRole("menu", { name: "块操作" }).innerText();
      assert.equal(menuText.includes("搜索操作"), false);
      assert.equal(await page.getByLabel("搜索操作").getAttribute("placeholder"), "搜索操作…");
      await assertMenuInside(page, "块操作");
      const card = await page.locator(".block-ops").evaluate((element) => getComputedStyle(element).backgroundColor);
      assert.equal(card, "rgb(255, 255, 255)");
      await page.getByRole("menuitem", { name: "颜色", exact: true }).click();
      await page.getByText("文字颜色", { exact: true }).waitFor();
      await page.getByText("背景颜色", { exact: true }).waitFor();
      assert.equal(await page.getByRole("menuitem", { name: "文字 默认", exact: true }).getAttribute("aria-current"), "true");
      await assertMenuInside(page, "块操作");
      await assertMenuInside(page, "颜色");
    } finally {
      await page.close();
    }
  }
});

test("页面标题的菜单把手平时不占位，悬停才出现", async () => {
  const created = await createPage("把手页");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    const title = page.getByLabel("页面标题");
    await title.waitFor();
    const before = await title.boundingBox();
    const handle = page.getByRole("button", { name: "把手页的块菜单" });
    assert.equal(await handle.evaluate((element) => getComputedStyle(element).opacity), "0");
    assert.equal(await page.locator("[data-icon]").count(), 0);
    await title.hover();
    assert.equal(await handle.evaluate((element) => getComputedStyle(element).opacity), "1");
    const after = await title.boundingBox();
    assert.equal(Math.round(before.x), Math.round(after.x));
    await title.focus();
    await page.keyboard.press("Shift+Tab");
    await until(async () => handle.evaluate((element) => document.activeElement === element), "把手可以键盘聚焦");
    assert.equal(await handle.evaluate((element) => getComputedStyle(element).opacity), "1");
    await handle.click();
    await page.getByRole("menuitem", { name: "拷贝链接", exact: true }).waitFor();
  } finally {
    await page.close();
  }
});

test("标题悬停把手和段落把手一样能看见", async () => {
  const created = await createPage("标题把手");
  await putBlocks(created.id, [paragraph("grip1", "a0", "这句用来对照把手")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, created.id);
    await page.getByText("这句用来对照把手", { exact: true }).waitFor();
    await page.mouse.move(8, 8);
    await page.evaluate(() => {
      if (document.activeElement instanceof HTMLElement) {
        document.activeElement.blur();
      }
    });
    assert.equal(await page.locator(".title-row .page-handle").evaluate((element) => getComputedStyle(element).opacity), "0");
    await page.getByLabel("页面标题").hover();
    const titleGrip = await page.locator(".title-row .page-handle .grip").boundingBox();
    const titleColor = await page.locator(".title-row .page-handle").evaluate((element) => getComputedStyle(element).color);
    assert.ok(titleGrip && titleGrip.width >= 20 && titleGrip.height >= 20, JSON.stringify(titleGrip));
    assert.equal(titleColor, "rgb(29, 29, 31)");
    await page.getByText("这句用来对照把手", { exact: true }).hover();
    const blockGrip = await page.locator(".bn-side-menu .grip").boundingBox();
    assert.ok(titleGrip && blockGrip, JSON.stringify({ titleGrip, blockGrip }));
    assert.ok(titleGrip.width + 0.5 >= blockGrip.width, JSON.stringify({ titleGrip, blockGrip }));
  } finally {
    await page.close();
  }
});

test("Ctrl+Shift+P 打开移动到，并把当前块移到另一页", async () => {
  const source = await createPage("快捷移动页");
  const target = await createPage("快捷移动目标");
  await putBlocks(source.id, [paragraph("hot1", "a0", "快捷搬走")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  try {
    await openPage(page, source.id);
    await page.getByText("快捷搬走", { exact: true }).click();
    await page.keyboard.press("Control+Shift+P");
    const picker = page.getByRole("dialog", { name: "移动到" });
    await picker.waitFor();
    await picker.getByRole("button", { name: "快捷移动目标", exact: true }).click();
    await until(async () => {
      const there = await getBlocks(target.id);
      return there.some((block) => JSON.stringify(block.content).includes("快捷搬走"));
    }, "快捷键把句子移走");
    await until(async () => (await page.getByText("快捷搬走", { exact: true }).count()) === 0, "原页不再显示快捷搬走");
  } finally {
    await page.close();
  }
});

test("颜色子菜单滚到背景蓝色后停住", async () => {
  const created = await createPage("滚动颜色");
  await putBlocks(created.id, [paragraph("scroll1", "a0", "滚这句")]);
  const page = await browser.newPage({ viewport: { width: 1280, height: 640 } });
  try {
    await openPage(page, created.id);
    await openHandle(page, "滚这句");
    await page.getByRole("menuitem", { name: "颜色", exact: true }).click();
    await page.getByText("背景颜色", { exact: true }).waitFor();
    const stayed = await page.evaluate(async () => {
      const body = document.querySelector(".block-ops-body");
      if (!(body instanceof HTMLElement)) {
        return { ok: false, reason: "no-body" };
      }
      const panel = body.parentElement;
      body.scrollTop = body.scrollHeight;
      const top = body.scrollTop;
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      const blue = [...body.querySelectorAll("[role=menuitem]")].find((el) => (el.textContent ?? "").includes("背景 蓝色"));
      const rect = blue instanceof HTMLElement ? blue.getBoundingClientRect() : null;
      const box = body.getBoundingClientRect();
      const ok = blue instanceof HTMLElement
        && top > 0
        && body.scrollTop >= top - 1
        && rect !== null
        && rect.top >= box.top - 1
        && rect.bottom <= box.bottom + 1;
      return {
        ok,
        top,
        scrollTop: body.scrollTop,
        scrollHeight: body.scrollHeight,
        clientHeight: body.clientHeight,
        panelMax: panel instanceof HTMLElement ? panel.style.maxHeight : "",
        blueTop: rect?.top ?? null,
        blueBottom: rect?.bottom ?? null,
        boxTop: box.top,
        boxBottom: box.bottom,
      };
    });
    assert.equal(stayed.ok, true, JSON.stringify(stayed));
  } finally {
    await page.close();
  }
});

test("06 输入后 100 ms 快速切页，最后一个字已提交", async () => {
  const first = await createPage("快速切页甲");
  const second = await createPage("快速切页乙");
  const page = await browser.newPage();
  try {
    await openPage(page, first.id);
    await page.locator(".bn-editor").click();
    await page.keyboard.type("保留末字");
    await page.waitForTimeout(100);
    await page.evaluate((id) => { location.hash = "#/library/" + id; }, second.id);
    await page.locator(".bn-editor").filter({ hasNotText: "保留末字" }).waitFor({ timeout: 5000 });
    assert.match(JSON.stringify(await getBlocks(first.id)), /保留末字/);
  } finally {
    await page.close();
  }
});

test("06 旧请求返回时有新输入，第二次失败不能显示已保存，拒绝切页后重试", async () => {
  const first = await createPage("旧回执");
  const next = await createPage("稍后再去");
  const page = await browser.newPage();
  try {
    await openPage(page, first.id);
    const start = Promise.withResolvers();
    const release = Promise.withResolvers();
    let writes = 0;
    await page.route("**/blocks", async (route) => {
      if (route.request().method() !== "PUT") return route.continue();
      if (++writes === 1) {
        const response = await route.fetch();
        start.resolve();
        await release.promise;
        return route.fulfill({ response });
      }
      return route.fulfill({ status: 503, json: {} });
    });
    await page.locator(".bn-editor").click();
    await page.keyboard.type("第一次");
    await start.promise;
    await page.keyboard.type("第二次");
    release.resolve();
    await page.getByText(/没能保存正文/).waitFor();
    assert.equal(await page.getByText("已保存", { exact: true }).count(), 0);
    await page.evaluate((id) => { location.hash = "#/library/" + id; }, next.id);
    await until(() => page.url().endsWith(first.id), "保存失败应该取消切页");
    assert.match(await page.locator(".bn-editor").innerText(), /第二次/);
    await page.unroute("**/blocks");
    await page.getByRole("button", { name: "重试保存" }).click();
    await waitSaved(page, first.id, ["第一次", "第二次"]);
  } finally {
    await page.close();
  }
});

test("06 冲突后重开只能比较、另存或保留，不能覆盖其他版本", async () => {
  const first = await createPage("本地草稿");
  const page = await browser.newPage();
  try {
    await putBlocks(first.id, [paragraph("stale-draft", "a0", "旧文")]);
    await openPage(page, first.id);
    await page.getByText("旧文", { exact: true }).click();
    await putBlocks(first.id, [{ ...paragraph("stale-draft", "a0", "已变更"), baseVersion: 1 }]);
    await page.keyboard.press("End");
    await page.keyboard.type("本地末字");
    await page.getByText(/已保留本地草稿/).waitFor();
    await page.getByText(/在别处被改过/).waitFor();
    await page.reload();
    await page.getByText(/最近写入时间/).waitFor();
    assert.equal(await page.getByRole("button", { name: "恢复草稿" }).count(), 0);
    await page.getByRole("button", { name: "比较版本" }).click();
    const versions = await page.locator(".draft-comparison").innerText();
    assert.match(versions, /本地末字/);
    assert.match(versions, /已变更/);
    const download = page.waitForEvent("download");
    await page.getByRole("button", { name: "另存草稿" }).click();
    assert.match(await readFile(await (await download).path(), "utf8"), /本地末字/);
    assert.doesNotMatch(JSON.stringify(await getBlocks(first.id)), /本地末字/);
  } finally {
    await page.close();
  }
});

test("06 真实编辑器粘贴 49、50、51、500 段，每次整组提交并可整组删除", async () => {
  const page = await browser.newPage();
  try {
    for (const count of [49, 50, 51, 500]) {
      const created = await createPage("粘贴" + count);
      await page.goto("about:blank");
      await openPage(page, created.id);
      const editor = page.locator(".bn-editor");
      await editor.click();
      const writes = [];
      const watch = (request) => {
        if (request.method() === "PUT" && request.url().includes(created.id + "/blocks")) writes.push(request.postDataJSON());
      };
      page.on("request", watch);
      await editor.evaluate((element, n) => {
        const data = new DataTransfer();
        const lines = Array.from({ length: n }, (_, i) => "粘贴段落" + (i + 1));
        data.setData("text/plain", lines.join("\n\n"));
        data.setData("text/html", lines.map((text) => `<p>${text}</p>`).join(""));
        element.dispatchEvent(new ClipboardEvent("paste", { clipboardData: data, bubbles: true, cancelable: true }));
      }, count);
      await waitSaved(page, created.id, ["粘贴段落" + count]);
      assert.equal(writes.length, 1);
      assert.ok(writes[0].upserts.length >= count);
      await page.keyboard.press("Control+a");
      await page.keyboard.press("Control+a");
      await page.keyboard.press("Backspace");
      await until(async () => writes.length >= 2 && (await page.getByText("已保存", { exact: true }).count()) > 0, "整组删除已保存");
      assert.equal(writes.length, 2);
      assert.doesNotMatch(JSON.stringify(await getBlocks(created.id)), /粘贴段落/);
      page.off("request", watch);
    }
  } finally {
    await page.close();
  }
});

test("06 重开时忽略仅补全默认样式的重复草稿，保留真正的样式变更", async () => {
  const created = await createPage("草稿样式");
  const page = await browser.newPage();
  try {
    const stored = paragraph("default-props", "a0", "正文相同");
    await putBlocks(created.id, [stored]);
    await openPage(page, created.id);
    // Simulate a crash between committing an undo and clearing the local checkpoint.
    async function seed(color) {
      await page.evaluate(async ({ id, stored, color }) => {
        const db = await new Promise((resolve, reject) => {
          const open = indexedDB.open("workbench-editor");
          open.onsuccess = () => resolve(open.result);
          open.onerror = () => reject(open.error);
        });
        const tx = db.transaction("drafts", "readwrite");
        tx.objectStore("drafts").put({
          key: JSON.stringify([null, null, id, "body"]) + "/undo",
          schema: 1, revision: 2, persistedAt: Date.now(), base: JSON.stringify([[stored.id, 1]]),
          value: [{ ...stored, version: 1, loaded: true, props: {
            backgroundColor: "default", textColor: color, textAlignment: "left",
          } }],
        });
        await new Promise((resolve, reject) => {
          tx.oncomplete = () => resolve();
          tx.onabort = () => reject(tx.error);
        });
        db.close();
      }, { id: created.id, stored, color });
    }
    await seed("default");
    await page.reload();
    await page.locator(".bn-editor").getByText("正文相同", { exact: true }).waitFor();
    await seed("red");
    await page.reload();
    await page.getByRole("button", { name: "恢复草稿" }).waitFor();
    assert.deepEqual((await getBlocks(created.id))[0].props, {});
  } finally {
    await page.close();
  }
});

test("06 撤销后即使草稿清理事务中断，重载也不会把旧删除当成未保存修改", async () => {
  const created = await createPage("撤销清理");
  await putBlocks(created.id, [paragraph("undo-abort", "a0", "撤销保留")]);
  const page = await browser.newPage();
  try {
    await openPage(page, created.id);
    await openHandle(page, "撤销保留");
    await page.getByRole("menuitem", { name: "移至垃圾箱", exact: true }).click();
    await page.getByText(/已保留本地草稿/).waitFor();
    await page.evaluate(() => {
      const original = IDBObjectStore.prototype.delete;
      IDBObjectStore.prototype.delete = function (key) {
        const request = original.call(this, key);
        if (this.name === "drafts") {
          this.transaction.abort();
          window.cleanupInterrupted = true;
        }
        return request;
      };
    });
    await page.locator(".bn-editor").click();
    await page.keyboard.press("Control+z");
    await page.getByText("撤销保留", { exact: true }).waitFor();
    assert.equal(await page.evaluate(() => window.cleanupInterrupted), true);
    await page.reload();
    await page.locator(".bn-editor, [aria-label=恢复草稿]").first().waitFor();
    assert.equal(await page.getByRole("region", { name: "恢复草稿" }).count(), 0);
    await page.locator(".bn-editor").getByText("撤销保留", { exact: true }).waitFor();
  } finally {
    await page.close();
  }
});
