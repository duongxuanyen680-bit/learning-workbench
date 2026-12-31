import assert from "node:assert/strict";
import { test } from "node:test";
import { launchBrowser } from "../../scripts/browser.mjs";
import { startLocalWorker } from "../../scripts/local-worker.mjs";

function model() {
  return {
    binding: { id: "workspace-a", writable: true },
    input_hash: "hash-a",
    enabled_subjects: ["math", "vocab"],
    subject_meta: { math: { label: "数学" }, vocab: { label: "难词" } },
    as_of: "2026-10-18",
    days_left: 62,
    today: {
      plan: [{ id: "plan", label: "已完成的计划", members: ["math-0"], subject: "math", done: true }],
      due: [{ id: "due", label: "到期词", subject: "vocab", members: ["vocab-1", "vocab-0"] }],
      suggested: [{ id: "suggested", label: "数学复盘", subject: "math", members: ["math-0"] }],
    },
    tables: {
      math: [{ id: "math-0", title: "求极限", stem_md: "求极限 $x$", body_md: "答案" }],
      vocab: [
        { id: "vocab-0", title: "first", body_md: "第一" },
        { id: "vocab-1", title: "second", body_md: "第二" },
      ],
    },
    weaknesses: {
      math: { groups: [{ title: "章节", bars: [
        { label: "函数", count: 1, denominator: 2, members: ["math-0"] },
        { label: "数列", count: 1, denominator: 2, members: [] },
      ] }] },
    },
  };
}

async function workbench(t, initial) {
  const server = await startLocalWorker();
  t.after(() => server.stop());
  const browser = await launchBrowser();
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  await page.addInitScript(() => {
    window.workbenchDesktop = {
      available: true,
      getStartupState: async () => ({ mode: "ready", workspaceId: "test", dataDir: "test" }),
      getDataDir: async () => ({ configured: true }),
      onSaveRequest: () => () => {},
      onSetupChange: () => () => {},
      onMirrorChange: () => () => {},
      agentAccess: async () => ({ enabled: false }),
      getKaoyanConfig: async () => ({ kind: "unconfigured" }),
      readDiagnostics: async () => [],
      getBackupStatus: async () => ({
        root: "backup", isDefault: true, location: "same", workspaceId: "test", backups: [], listFailed: false,
        lastRestore: null, lastError: null, job: null, restored: null,
      }),
    };
  });
  await page.route("**/api/kaoyan/model", (route) => route.fulfill({ json: initial }));
  await page.goto(server.origin + "/#/");
  return page;
}

test("独立模式从个人空间开始，切换主题和搜索后可新建笔记", async (t) => {
  const page = await workbench(t, { state: "unconfigured" });
  await page.locator(".personal-start").waitFor();
  assert.equal(await page.locator("nav .nav-search").count(), 1);
  await page.getByLabel("切换为深色").click();
  await page.locator('html[data-theme="dark"]').waitFor();
  await page.locator(".nav-search").click();
  await page.locator("#search-input").waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "新建笔记" }).click();
  await page.getByLabel("页面标题").waitFor();
  await page.locator('nav a[href="#/"]').click();
  await page.locator(".personal-start").waitFor();
});

test("今天按到期顺序开题，核对后评分，同轮回炉，下一词重新隐藏答案", async (t) => {
  const data = model();
  const page = await workbench(t, data);
  const records = [];
  await page.route("**/api/kaoyan/actions/vocab-grade", async (route) => {
    const { records: [record], operation } = route.request().postDataJSON();
    assert.equal(operation.workspaceId, "workspace-a");
    assert.equal(operation.inputHash, "hash-a");
    records.push(record);
    data.today.due = [];
    data.vocab_repairs = record.phase === "first" ? [{ id: "vocab-1", session_id: record.session_id, date: data.as_of }] : [];
    await route.fulfill({ json: { ok: true, action: "vocab-grade", outcome: "written", requestId: operation.requestId, model: data } });
  });
  await page.locator("[data-ky-priority]").waitFor();
  assert.match(await page.locator(".study-progress").innerText(), /1 \/ 1/);
  assert.equal(await page.locator("main .primary").count(), 1);
  await page.getByText("开始复习", { exact: true }).click();
  const drawer = page.locator("[data-ky-drawer]");
  await drawer.waitFor();
  assert.equal(await drawer.locator("h2").innerText(), "second");
  assert.match(await page.locator("[data-ky-member-chip]").innerText(), /今天/);
  assert.equal(await drawer.locator("[data-ky-write]").isVisible(), false);
  await drawer.locator("[data-ky-answer-toggle]").click();
  await drawer.locator("[data-ky-vocab-error-type]").selectOption("形近词");
  await drawer.locator('[data-ky-write-vocab="uncertain"]').click();
  await drawer.getByText("回炉重测", { exact: true }).click();
  assert.equal(await drawer.locator("[data-ky-answer-toggle]").getAttribute("aria-expanded"), "false");
  await drawer.locator("[data-ky-answer-toggle]").click();
  await drawer.locator('[data-ky-write-vocab="mastered"]').click();
  await drawer.getByText("下一个词", { exact: true }).click();
  await page.getByRole("heading", { name: "first", exact: true }).waitFor();
  assert.equal(await drawer.locator("[data-ky-answer-toggle]").getAttribute("aria-expanded"), "false");
  assert.deepEqual(records.map((row) => [row.word, row.phase, row.error_type]), [
    ["second", "first", "形近词"], ["second", "repair", "形近词"],
  ]);
  assert.ok(records[0].session_id);
  assert.equal(records[0].session_id, records[1].session_id);
  await page.locator("[data-ky-member-chip] .ky-origin").click();
  await page.locator("[data-ky-priority]").waitFor();
  assert.equal(await page.locator("[data-ky-priority] .primary").count(), 0);
});

test("窄窗按薄弱章节核对成员，关闭详情和复制到笔记后可以返回来源", async (t) => {
  const page = await workbench(t, model());
  await page.setViewportSize({ width: 560, height: 800 });
  await page.getByText("查看薄弱点", { exact: true }).click();
  await page.locator("[data-ky-weak-bar]").click();
  assert.equal(await page.locator(".ky-bar[aria-disabled=true]").getAttribute("href"), null);
  await page.locator(".weak-list .study-row").click();
  await page.locator("[data-ky-drawer]").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".ky-row-button").click();
  await page.locator("[data-ky-copy]").click();
  await page.locator("[data-ky-copy-done] a").click();
  await page.locator(".bn-editor").waitFor();
  await page.getByRole("button", { name: "返回题库" }).click();
  await page.locator("[data-ky-drawer]").waitFor();
  assert.equal(await page.locator("#ky-drawer-title").innerText(), "求极限");
  await page.locator("[data-ky-member-chip] .ky-origin").click();
  await page.locator(".weak-list").waitFor();
  assert.equal(await page.locator(".ky-bar[aria-expanded=true] .ky-bar-label").innerText(), "函数");
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 560);
});

test("刷新失败保留旧内容，空成员不展示复习按钮，未设考试日不显示倒计时", async (t) => {
  const data = model();
  data.days_left = null;
  data.today.due[0].members = ["missing"];
  const page = await workbench(t, data);
  await page.route("**/api/kaoyan/refresh", (route) => route.fulfill({ status: 503, json: {} }));
  await page.locator("[data-ky-priority]").waitFor();
  assert.equal(await page.locator("[data-ky-days-left]").count(), 0);
  assert.equal(await page.locator("[data-ky-priority] .primary").count(), 0);
  await page.getByRole("button", { name: "刷新考研数据" }).click();
  await page.locator("[data-ky-refresh-note]").waitFor();
  assert.match(await page.locator("[data-ky-refresh-note]").innerText(), /仍显示上一次/);
  assert.equal(await page.locator(".study-plans [data-done=true]").count(), 1);
});

test("学习足迹按日读出周复盘，切换范围后支持跨周、首尾日期和无记录日", async (t) => {
  const data = model();
  const heatmap = Array.from({ length: 14 }, (_, index) => {
    const subjects = index === 12 ? ["weekly"] : index === 13 ? ["math", "vocab"] : [];
    return { date: "2026-10-" + String(index + 5).padStart(2, "0"), subjects, count: subjects.length };
  });
  data.trends = { activity: { heatmap, days_last7: 2, streak: 2 } };
  const page = await workbench(t, data);
  const chart = page.getByRole("slider", { name: "查看每天的学习记录" });
  await chart.waitFor();
  assert.equal(await chart.locator("[data-day]").count(), 7);
  assert.equal(await chart.getAttribute("aria-valuetext"), "2026-10-18，数学、难词");
  await chart.press("ArrowLeft");
  assert.equal(await chart.getAttribute("aria-valuetext"), "2026-10-17，周复盘");
  await page.getByRole("button", { name: "2 周", exact: true }).click();
  assert.equal(await chart.locator("[data-day]").count(), 14);
  await chart.press("ArrowLeft");
  assert.equal(await chart.getAttribute("aria-valuetext"), "2026-10-11，暂无记录");
  await chart.press("Home");
  assert.equal(await chart.getAttribute("aria-valuenow"), "1");
  await chart.press("End");
  assert.equal(await chart.getAttribute("aria-valuenow"), "14");
  await chart.locator('[data-day="2026-10-17"]').click();
  await page.mouse.move(0, 0);
  assert.match(await page.locator(".activity-readout").innerText(), /周复盘/);
});

test("快速跳转与科目标签可用键盘浏览，确认前保留当前科目和搜索", async (t) => {
  const page = await workbench(t, model());
  await page.locator(".nav-search").click();
  const input = page.locator("#search-input");
  await input.press("ArrowDown");
  assert.equal(await input.getAttribute("aria-activedescendant"), "search-hit-1");
  assert.equal(await page.getByRole("option", { selected: true }).getAttribute("href"), "#/skills");
  await input.press("Enter");
  const search = page.getByLabel("搜索题库");
  await search.fill("无匹配");
  const math = page.getByRole("tab", { name: "数学" });
  await math.press("ArrowRight");
  const vocab = page.getByRole("tab", { name: "难词" });
  assert.ok(await vocab.evaluate((node) => node === document.activeElement));
  assert.equal(await math.getAttribute("aria-selected"), "true");
  assert.equal(await search.inputValue(), "无匹配");
  await page.getByRole("button", { name: "清空搜索和状态" }).click();
  assert.equal(await search.inputValue(), "");
  await math.press("End");
  await page.keyboard.press("Enter");
  assert.equal(await vocab.getAttribute("aria-selected"), "true");
  assert.equal(await page.getByRole("tabpanel", { name: "难词" }).isVisible(), true);
  await page.locator(".ky-row-button").first().click();
  assert.ok(await page.locator("[data-ky-write]").isVisible());
  await page.getByRole("button", { name: "专注复习" }).click();
  assert.equal(await page.locator("[data-ky-write]").isVisible(), false);
  await page.keyboard.press("Space");
  assert.ok(await page.locator("[data-ky-write]").isVisible());
  await page.keyboard.press("Control+k");
  await input.fill("设置");
  await input.press("Enter");
  await page.locator(".settings-sheet").waitFor();
  assert.equal(new URL(page.url()).hash, "#/settings");
});

test("专注复习保留错因输入，空格核对和左右切题不评分，Esc 先退出专注", async (t) => {
  const page = await workbench(t, model());
  let writes = 0;
  await page.route("**/api/kaoyan/actions/**", (route) => {
    writes++;
    return route.abort();
  });
  await page.getByText("开始复习", { exact: true }).click();
  await page.getByRole("button", { name: "专注复习" }).click();
  const toggle = page.locator("[data-ky-answer-toggle]");
  await page.keyboard.press("Space");
  assert.equal(await toggle.getAttribute("aria-expanded"), "true");
  const cause = page.locator("[data-ky-vocab-error-type]");
  await cause.selectOption("形近词");
  await page.keyboard.press("Control+k");
  await page.locator("#search-input").waitFor();
  await page.keyboard.press("Escape");
  assert.ok(await page.locator(".is-focused").isVisible());
  await page.keyboard.press("Escape");
  assert.equal(await page.locator(".is-focused").count(), 0);
  assert.equal(await cause.inputValue(), "形近词");
  await page.getByRole("button", { name: "专注复习" }).click();
  await page.keyboard.press("ArrowRight");
  assert.equal(await page.locator("#ky-drawer-title").innerText(), "first");
  assert.equal(await toggle.getAttribute("aria-expanded"), "false");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await page.locator("#ky-drawer-title").innerText(), "second");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  assert.equal(await page.locator("[data-ky-drawer]").count(), 0);
  assert.equal(writes, 0);
});

test("按状态筛选时评分，当前题留在原来的顺序里，可以继续下一题，关闭后列表重新筛选", async (t) => {
  const data = model();
  data.enabled_subjects = ["reading"];
  data.subject_meta = { reading: { label: "阅读" } };
  data.today = { plan: [], due: [], suggested: [] };
  data.weaknesses = {};
  data.tables = {
    reading: ["1", "2", "3"].map((no) => ({
      id: "reading-" + no, title: "阅读 " + no, stem_md: "题干", body_md: "答案", status: "未重做",
      date: "2026-10-0" + no, exam: "en1", year: "2020", module: "阅读", unit: "Text 1", variant: "", item_no: no,
    })),
  };
  const page = await workbench(t, data);
  const graded = [];
  await page.route("**/api/kaoyan/actions/reading-redo", async (route) => {
    const { item, status, operation } = route.request().postDataJSON();
    graded.push(item);
    const row = data.tables.reading.find((entry) => entry.item_no === String(item));
    // 状态不再符合筛选，日期也会让它换到排序的另一头。
    Object.assign(row, { status, date: "2026-10-18" });
    await route.fulfill({ json: { ok: true, action: "reading-redo", outcome: "written", requestId: operation.requestId, model: data } });
  });
  await page.goto(page.url().split("#")[0] + "#/skills");
  await page.getByLabel("按状态筛选").selectOption("未重做");
  await page.getByLabel("排序").selectOption("date-asc");
  await page.locator(".ky-row-button").first().click();
  await page.getByRole("button", { name: "专注复习" }).click();
  const drawer = page.locator("[data-ky-drawer]");
  const title = page.locator("#ky-drawer-title");
  const grade = async () => {
    await drawer.locator("[data-ky-answer-toggle]").click();
    await drawer.locator('[data-ky-write-reading="重做已对"]').click();
    await drawer.locator("[data-ky-write-done]").waitFor();
  };
  await grade();
  assert.match(await drawer.locator(".ky-drawer-head").innerText(), /1 \/ 3/);
  await drawer.getByText("下一题", { exact: true }).click();
  assert.equal(await title.innerText(), "阅读 2");
  await grade();
  await page.locator("#ky-drawer-title").click();
  await page.keyboard.press("ArrowRight");
  assert.equal(await title.innerText(), "阅读 3");
  await page.keyboard.press("ArrowLeft");
  assert.equal(await title.innerText(), "阅读 2");
  await page.keyboard.press("Escape");
  await page.keyboard.press("Escape");
  await drawer.waitFor({ state: "detached" });
  assert.deepEqual(graded, [1, 2]);
  assert.deepEqual(await page.locator(".ky-row-button").allInnerTexts(), ["阅读 3"]);
});

test("窄窗导航不挡住正文末尾，答题时收起，关闭详情后可切换视图", async (t) => {
  const page = await workbench(t, model());
  await page.setViewportSize({ width: 360, height: 650 });
  const dock = page.locator(".study-dock");
  await dock.waitFor();
  assert.equal(await dock.locator('[aria-current="page"]').innerText(), "今天");
  // 滚动的是整个窗口。滚到底时，正文最后一项要在底栏上方。
  const gap = await dock.evaluate(async (element) => {
    window.scrollTo({ top: document.documentElement.scrollHeight, behavior: "instant" });
    await new Promise((resolve) => requestAnimationFrame(resolve));
    const last = document.querySelector("main .ky-sheet").getBoundingClientRect().bottom;
    return { scrolled: window.scrollY, room: element.getBoundingClientRect().top - last };
  });
  assert.ok(gap.scrolled > 0 && gap.room >= 0, JSON.stringify(gap));
  await page.getByText("开始复习", { exact: true }).click();
  await page.getByRole("button", { name: "专注复习" }).click();
  assert.equal(await dock.isVisible(), false);
  assert.equal(await page.locator(".ky-origin").isVisible(), false);
  await page.keyboard.press("Escape");
  assert.ok(await page.locator(".ky-origin").isVisible());
  await page.keyboard.press("Escape");
  await dock.locator('a[href="#/weak"]').click();
  await page.locator("[data-ky-weak-bar]").waitFor();
  assert.equal(await dock.locator('[aria-current="page"]').innerText(), "薄弱点");
});

test("侧栏在图标模式保留常用链接，分组折叠与窄窗菜单互不覆盖", async (t) => {
  const page = await workbench(t, model());
  const nav = page.locator("#nav");
  await nav.getByRole("button", { name: "收起个人空间" }).click();
  assert.equal(await nav.locator("#side-personal").isVisible(), false);
  await page.getByRole("button", { name: "收起侧栏" }).click();
  const skills = nav.getByRole("link", { name: "技能题库" });
  assert.equal(await skills.getAttribute("title"), "技能题库");
  assert.equal(await skills.innerText(), "");
  assert.equal(await nav.locator('a[href="#/library"]').count(), 0);
  await page.reload();
  await page.getByRole("button", { name: "展开侧栏" }).waitFor();
  assert.equal((await nav.boundingBox()).width, 64);
  await skills.click();
  await page.waitForURL("**/#/skills");
  await nav.locator('a[aria-current="page"][href="#/skills"]').waitFor();
  await page.setViewportSize({ width: 390, height: 700 });
  await page.getByRole("button", { name: "打开侧栏" }).click();
  await nav.getByRole("button", { name: "展开个人空间" }).click();
  assert.equal(await skills.innerText(), "技能题库");
  await page.keyboard.press("Escape");
  await page.locator("#nav[aria-hidden=true]").waitFor({ state: "attached" });
  await page.setViewportSize({ width: 1280, height: 800 });
  await page.locator(".is-rail #nav").waitFor();
  await page.keyboard.press("Control+Backslash");
  await page.getByRole("button", { name: "收起侧栏" }).waitFor();
  assert.ok(await nav.getByRole("link", { name: "我的笔记" }).isVisible());
});

test("自定义侧栏支持键盘和拖动排序，保存后仍能搜索已隐藏的页面", async (t) => {
  const page = await workbench(t, model());
  const edit = page.getByRole("button", { name: "自定义侧栏" });
  const dialog = page.getByRole("dialog", { name: "自定义侧栏" });
  const button = (name) => dialog.getByRole("button", { name, exact: true });
  await edit.click();
  // 入场缩放结束后再测量拖动手柄的实际屏幕坐标。
  await dialog.evaluate((node) => Promise.allSettled(node.getAnimations().map((animation) => animation.finished)));
  await dialog.getByRole("checkbox", { name: "学习趋势" }).uncheck();
  await dialog.getByRole("checkbox", { name: "垃圾箱" }).uncheck();
  const from = await button("移动文件库").boundingBox();
  const to = await button("移动我的笔记").boundingBox();
  await page.mouse.move(from.x + 16, from.y + 16);
  await page.mouse.down();
  await page.mouse.move(to.x + 16, to.y + 16, { steps: 10 });
  await dialog.getByText("第 1 位", { exact: true }).waitFor({ state: "attached" });
  await page.mouse.up();
  await dialog.getByRole("region", { name: "个人空间" }).locator(".sidebar-sort-row").first().getByText("文件库").waitFor();
  await button("移动技能题库").press("Space");
  await dialog.getByText("第 2 位", { exact: true }).waitFor({ state: "attached" });
  // dnd-kit 在拿起后下一轮事件循环才注册方向键监听。
  await page.evaluate(() => new Promise((resolve) => requestAnimationFrame(() => resolve())));
  await page.keyboard.press("ArrowUp");
  await dialog.getByText("第 1 位", { exact: true }).waitFor({ state: "attached" });
  await page.keyboard.press("Space");
  await dialog.locator(".sidebar-sort-row").first().getByText("技能题库").waitFor();
  await button("保存").click();
  await dialog.waitFor({ state: "detached" });
  assert.ok(await edit.evaluate((element) => element === document.activeElement));
  await page.reload();
  await edit.waitFor();
  assert.deepEqual(await page.locator("#side-study a").allInnerTexts(), ["技能题库", "今天", "薄弱点"]);
  assert.deepEqual(await page.locator("#side-personal a").allInnerTexts(), ["文件库", "我的笔记", "展台"]);
  assert.equal(await page.locator('#nav a[href="#/trash"]').count(), 0);
  await page.keyboard.press("Control+k");
  await page.locator("#search-input").fill("学习趋势");
  await page.keyboard.press("Enter");
  await page.waitForURL("**/#/trend");
  await edit.click();
  await button("恢复默认").click();
  await page.keyboard.press("Escape");
  assert.equal(await page.locator('#nav a[href="#/trend"]').count(), 0);
  await edit.click();
  await button("恢复默认").click();
  await button("保存").click();
  await page.locator('#nav a[aria-current="page"][href="#/trend"]').waitFor();
  assert.deepEqual(await page.locator("#side-study a").allInnerTexts(), ["今天", "技能题库", "薄弱点", "学习趋势"]);
  assert.ok(await page.locator('#nav a[href="#/trash"]').isVisible());
});

test("窄窗可取消、保存侧栏偏好，完全隐藏时仍可搜索、展开和恢复默认", async (t) => {
  const page = await workbench(t, model());
  const button = (name) => page.getByRole("button", { name, exact: true });
  await page.setViewportSize({ width: 360, height: 640 });
  await button("打开侧栏").click();
  await button("自定义侧栏").click();
  await button("完全隐藏").click();
  await page.keyboard.press("Escape");
  await button("自定义侧栏").click();
  assert.equal(await button("仅留图标").getAttribute("aria-pressed"), "true");
  await button("完全隐藏").click();
  const dialog = page.locator(".sidebar-dialog");
  assert.equal(await dialog.evaluate((node) => node.scrollWidth - node.clientWidth), 0);
  await button("保存").click();
  await page.setViewportSize({ width: 1280, height: 800 });
  await button("收起侧栏").click();
  await page.reload();
  await button("展开侧栏").waitFor();
  assert.equal(await page.locator("#nav").isVisible(), false);
  await button("打开搜索").click();
  await page.locator("#search-input").press("Control+Backslash");
  assert.equal(await page.locator("#nav").isVisible(), false);
  await page.keyboard.press("Escape");
  await button("展开侧栏").click();
  await button("自定义侧栏").click();
  await button("恢复默认").click();
  await button("保存").click();
  await button("收起侧栏").click();
  await page.locator(".is-rail #nav").waitFor();
});

test("侧栏安全读取旧偏好，丢弃重复或未知的入口，补全新入口", async (t) => {
  const page = await workbench(t, model());
  await page.locator("#side-study").waitFor();
  await page.evaluate(() => localStorage.setItem("workbench.sidebar.v1", JSON.stringify({
    study: ["weak", "trash", "weak", "retired"], hidden: ["unknown", "html", "settings"], folded: null,
  })));
  await page.reload();
  await page.locator("#side-study").waitFor();
  assert.deepEqual(await page.locator("#side-study a").allInnerTexts(), ["薄弱点", "今天", "技能题库", "学习趋势"]);
  assert.equal(await page.locator('#nav a[href="#/html"]').count(), 0);
  assert.ok(await page.locator('#nav a[href="#/settings"]').isVisible());
  await page.evaluate(() => localStorage.setItem("workbench.sidebar.v1", "{"));
  await page.reload();
  await page.locator('#nav a[href="#/html"]').waitFor();
  assert.equal(await page.locator("#side-study a").first().innerText(), "今天");
});

test("关闭所有可选入口仍可调整布局，本机禁用存储时提示仅本次有效", async (t) => {
  const page = await workbench(t, model());
  const edit = page.getByRole("button", { name: "自定义侧栏" });
  const dialog = page.getByRole("dialog", { name: "自定义侧栏" });
  await edit.click();
  await page.evaluate(() => {
    const write = Storage.prototype.setItem;
    Storage.prototype.setItem = function (key, value) {
      if (key === "workbench.sidebar.v1") throw new DOMException("Full", "QuotaExceededError");
      return write.call(this, key, value);
    };
  });
  for (const checkbox of await dialog.getByRole("checkbox").all()) await checkbox.uncheck();
  await dialog.getByRole("button", { name: "保存" }).click();
  await page.getByRole("status").filter({ hasText: "侧栏偏好仅本次有效" }).waitFor();
  assert.equal(await page.locator("#nav .side-group").count(), 0);
  assert.ok(await page.locator('#nav a[href="#/settings"]').isVisible());
  await page.getByRole("button", { name: "收起侧栏" }).click();
  await edit.click();
  await dialog.getByRole("button", { name: "恢复默认" }).click();
  await dialog.getByRole("button", { name: "保存" }).click();
  await page.locator("#side-study").waitFor();
  assert.equal(await page.locator("#nav .side-group").count(), 2);
});
