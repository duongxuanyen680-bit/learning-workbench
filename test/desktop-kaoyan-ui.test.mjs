import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { launchDesktopSession, listProcesses, resolveKaoyanRepo, resolvePythonBin } from "../scripts/desktop-session.mjs";
import { realTmpdir } from "../scripts/test-helpers.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const KAOYAN_REPO = resolveKaoyanRepo();
const PYTHON_BIN = resolvePythonBin();
const REAL_PYTHON_EXE = execFileSync(PYTHON_BIN, ["-B", "-c", "import sys; print(sys.executable)"], {
  encoding: "utf8",
  env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" },
}).trim();
const DASHBOARD_SCRIPTS = path.join(KAOYAN_REPO, "skills", "kaoyan-dashboard", "scripts");
const PY_ENV = { PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" };
const BAD_FORMULA = "\\badcmd{x";

async function until(check, message, ms = 15000) {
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
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(last ? message + ": " + last : message);
}

function api(page, pathname, init = {}) {
  return page.evaluate(
    async ({ pathname, init }) => {
      const response = await fetch(pathname, init);
      const text = await response.text();
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {
        body = null;
      }
      return { status: response.status, body, text };
    },
    { pathname, init },
  );
}

async function waitForShell(page) {
  await page.locator("nav.side").waitFor({ timeout: 15000 });
}

async function dismissFirstLaunchIfPresent(page) {
  const dialog = page.getByRole("dialog", { name: "选择数据目录" });
  try {
    await dialog.waitFor({ timeout: 3000 });
    await dialog.getByRole("button", { name: "使用默认目录", exact: true }).click();
    await dialog.waitFor({ state: "detached", timeout: 15000 });
  } catch {
    // already configured
  }
}

async function prepareUserData(dir, dataDir) {
  await mkdir(dir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(dir, "desktop-settings.json"), JSON.stringify({ dataDir }, null, 2) + "\n", "utf8");
}

/** 临时夹具：完整种子工作区，启用 math/vocab/reading/writing/major，政治停用并放哨兵；math-0 复盘正文加入坏公式与四级标题。 */
async function createKaoyanFixture(baseDir) {
  const ws = path.join(baseDir, "kaoyan-ws");
  await mkdir(ws, { recursive: true });
  execFileSync(
    PYTHON_BIN,
    [
      "-B",
      "-c",
      [
        "import sys, json",
        "sys.path.insert(0, sys.argv[1])",
        "import test_dashboard as t",
        "from pathlib import Path",
        "ws = Path(sys.argv[2])",
        "t.seed_full_workspace(ws)",
        "p = ws / 'profile.json'",
        "d = json.loads(p.read_text(encoding='utf-8'))",
        "d['enabled_subjects'] = ['math', 'vocab', 'reading', 'writing', 'major']",
        "p.write_text(json.dumps(d, ensure_ascii=False, indent=2) + '\\n', encoding='utf-8')",
        "(ws / 'data' / 'politics').mkdir(parents=True, exist_ok=True)",
        "(ws / 'data' / 'politics' / 'SENTINEL_DISABLED.txt').write_text('disabled subject sentinel\\n', encoding='utf-8')",
        "body = ws / 'data' / 'math' / '正文' / '错题' / t.hashed_name('book/a|第1题')",
        "body.write_text(body.read_text(encoding='utf-8') + '\\n\\n#### 四级标题检查\\n\\n$' + sys.argv[3] + '$\\n', encoding='utf-8')",
      ].join("\n"),
      DASHBOARD_SCRIPTS,
      ws,
      BAD_FORMULA,
    ],
    { env: { ...process.env, ...PY_ENV }, cwd: baseDir, encoding: "utf8" },
  );
  return { workspace: ws, profilePath: path.join(ws, "profile.json") };
}

async function treeSha256(dir) {
  const out = {};
  async function walk(current) {
    for (const entry of await readdir(current, { withFileTypes: true })) {
      const full = path.join(current, entry.name);
      const rel = path.relative(dir, full);
      if (entry.isDirectory()) {
        out[rel + "/"] = "dir";
        await walk(full);
      } else if (entry.isSymbolicLink()) {
        out[rel] = "symlink";
      } else {
        out[rel] = createHash("sha256").update(await readFile(full)).digest("hex");
      }
    }
  }
  await walk(dir);
  return out;
}

function processesMatching(needle) {
  return listProcesses(needle).map((item) => item.pid);
}

async function overflow(page) {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const main = document.querySelector("main");
    return {
      doc: doc.scrollWidth - doc.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth,
      main: main ? main.scrollWidth - main.clientWidth : 0,
      width: window.innerWidth,
    };
  });
}

function assertNoOverflow(result, label) {
  assert.ok(result.doc <= 0, label + " 文档横向溢出 " + JSON.stringify(result));
  assert.ok(result.body <= 0, label + " body 横向溢出 " + JSON.stringify(result));
  assert.ok(result.main <= 0, label + " main 横向溢出 " + JSON.stringify(result));
}

async function gotoHash(page, hash) {
  await page.evaluate((value) => {
    window.location.hash = value;
  }, hash);
}

test("桌面舱 2 界面：未配置引导、四视图、薄弱点下钻、KaTeX 抽屉、复制到我的笔记与只读校验", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-kaoyan-ui-"));
  const sessions = [];
  const baselineBridges = new Set(processesMatching("kaoyan-bridge.py"));
  const ownBridges = () => processesMatching("kaoyan-bridge.py").filter((pid) => !baselineBridges.has(pid));
  const repoBefore = await treeSha256(KAOYAN_REPO);
  try {
    // 1. 未配置：显示配置引导，舱 1 仍可用
    const userU = path.join(tmp, "user-unconfigured");
    await prepareUserData(userU, userU);
    let session = await launchDesktopSession({ userDataDir: userU });
    sessions.push(session);
    await waitForShell(session.page);
    await dismissFirstLaunchIfPresent(session.page);
    await session.page.locator('nav a[href="#/today"]').click();
    await session.page.locator('[data-ky-state="unconfigured"]').waitFor({ timeout: 15000 });
    assert.equal(await session.page.getByRole("button", { name: "一键配置", exact: true }).isVisible(), true);
    const manual = session.page.locator('[data-ky-state="unconfigured"] details');
    assert.equal(await manual.evaluate((el) => el.open), false);
    await manual.getByText("手动配置", { exact: true }).click();
    assert.equal(await manual.evaluate((el) => el.open), true);
    // 展开动画的第一帧可能还未绘制。两个选择按钮都要实际可见、可点击。
    for (const name of ["选择 profile.json", "选择 kaoyan-skills 目录"]) {
      const picker = manual.getByRole("button", { name, exact: true });
      await picker.click({ trial: true, timeout: 15000 });
      assert.equal(await picker.isVisible(), true);
    }
    assert.equal(await session.page.locator('nav a[href="#/skills"]').count(), 1, "桌面侧栏应有技能题库");
    await session.page.locator('nav a[href="#/library"]').click();
    await session.page.getByRole("button", { name: "新建页面", exact: true }).click();
    await session.page.getByLabel("页面标题").waitFor({ timeout: 15000 });
    await session.close();

    // 2. 已配置夹具
    const fixture = await createKaoyanFixture(tmp);
    const fixtureBefore = await treeSha256(fixture.workspace);
    const userA = path.join(tmp, "user-a");
    const dataA = path.join(tmp, "data-a");
    await prepareUserData(userA, dataA);
    await writeFile(
      path.join(dataA, "kaoyan-config.json"),
      JSON.stringify({ profilePath: fixture.profilePath, skillsRoot: KAOYAN_REPO }, null, 2),
      "utf8",
    );
    session = await launchDesktopSession({ userDataDir: userA });
    sessions.push(session);
    const { app, page } = session;
    await waitForShell(page);
    await dismissFirstLaunchIfPresent(page);

    const model = await api(page, "/api/kaoyan/model");
    assert.equal(model.body.enabled_subjects.includes("politics"), false);
    const mathItem = model.body.tables.math.find((row) => row.id === "math-0");
    assert.ok(mathItem.body_md.includes(BAD_FORMULA), "夹具 math-0 应含坏公式：" + mathItem.body_md);

    // 四个视图
    await page.locator('nav a[href="#/today"]').click();
    await page.getByRole("heading", { level: 1, name: "今天", exact: true }).waitFor({ timeout: 15000 });
    await page.locator('[data-ky-view="今天"] [data-ky-card]').first().waitFor({ timeout: 15000 });
    assert.equal(await page.locator("[data-ky-card]").count(), 5);
    assert.equal(typeof model.body.days_left === "number", await page.locator("[data-ky-days-left]").count() === 1);

    await page.locator('nav a[href="#/trend"]').click();
    await page.locator("[data-ky-heat]").waitFor({ timeout: 15000 });
    const mathTrendNote = await page.locator('[data-ky-trend="math"] .note').first().innerText();
    assert.ok(mathTrendNote.includes("快照"), mathTrendNote);

    await page.locator('nav a[href="#/weak"]').click();
    await page.locator("[data-ky-weak-bar]").first().waitFor({ timeout: 15000 });

    await page.locator('nav a[href="#/skills"]').click();
    await page.locator("[data-ky-tabs]").waitFor({ timeout: 15000 });
    const tabs = await page.locator("[data-ky-tabs] [data-ky-subject]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-ky-subject")));
    assert.deepEqual(tabs, model.body.enabled_subjects);
    assert.equal(tabs.includes("politics"), false, "停用科目不应出现 tab");
    const skillsText = await page.locator("main").innerText();
    assert.equal(skillsText.includes("政治"), false);

    // 薄弱点下钻：members 与题库过滤结果一致
    await page.locator('nav a[href="#/weak"]').click();
    const bar = page.locator('[data-ky-weakness="reading"] [data-ky-weak-bar]').first();
    await bar.waitFor({ timeout: 15000 });
    const members = (await bar.getAttribute("data-ky-members")).split(",");
    assert.ok(members.length > 0);
    await bar.click();
    await page.locator("[data-ky-member-chip]").waitFor({ timeout: 15000 });
    await until(async () => (await page.locator("[data-ky-row]").count()) === members.length, "题库过滤行数应等于 members 数");
    const shown = await page.locator("[data-ky-row]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-ky-row")));
    assert.deepEqual([...shown].sort(), [...members].sort());
    assert.equal(await page.locator('[data-ky-tabs] [aria-selected="true"]').getAttribute("data-ky-subject"), "reading");
    await page.locator("[data-ky-member-chip] a").click();
    await page.locator("[data-ky-member-chip]").waitFor({ state: "detached", timeout: 15000 });

    // 抽屉：KaTeX、坏公式回退、渲染/源码切换、答案默认隐藏
    await page.locator('[data-ky-tabs] [data-ky-subject="math"]').click();
    await page.locator('[data-ky-row="math-0"] .ky-row-button').click();
    const drawer = page.locator("[data-ky-drawer]");
    await drawer.waitFor({ timeout: 15000 });
    await drawer.locator('[data-ky-rendered] .katex').first().waitFor({ timeout: 15000 });
    assert.ok((await drawer.locator('[aria-label="题干"] .katex').count()) >= 1, "题干行内公式应渲染");
    assert.equal(await drawer.locator("[data-ky-answer-toggle]").getAttribute("aria-expanded"), "false");
    assert.equal(await drawer.locator('[aria-label="答案与复盘"] [data-ky-rendered]').count(), 0, "答案默认隐藏");
    await drawer.locator("[data-ky-answer-toggle]").click();
    await drawer.locator('[aria-label="答案与复盘"] [data-ky-rendered]').waitFor({ timeout: 15000 });
    assert.ok((await drawer.locator(".ky-md-formula-block .katex-display").count()) >= 1, "块级公式应渲染");
    assert.equal(await drawer.locator('[data-ky-rendered] h4', { hasText: "四级标题检查" }).count(), 1);
    const fallback = drawer.locator("[data-math-error] code");
    assert.equal(await fallback.count(), 1);
    assert.equal((await fallback.innerText()).trim(), BAD_FORMULA);
    assert.equal(await fallback.evaluate((el) => getComputedStyle(el).userSelect || getComputedStyle(el).webkitUserSelect), "all");
    assert.equal(await drawer.locator("script, img").count(), 0, "原始 HTML 不应成为元素");
    assert.ok((await drawer.locator('[aria-label="答案与复盘"]').innerText()).includes("<img src=x onerror=alert(1)>"));

    await drawer.getByRole("button", { name: "源码", exact: true }).click();
    await drawer.locator("[data-ky-source]").first().waitFor({ timeout: 15000 });
    assert.equal(await drawer.locator("[data-ky-rendered]").count(), 0);
    assert.ok((await drawer.locator("[data-ky-source]").first().innerText()).includes("\\lim"));
    await drawer.getByRole("button", { name: "渲染", exact: true }).click();
    await drawer.locator("[data-ky-rendered]").first().waitFor({ timeout: 15000 });

    // 浅色、深色、560px：无横向溢出
    const overflows = {};
    for (const scheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: scheme });
      await page.setViewportSize({ width: 1280, height: 860 });
      for (const [hash, ready] of [["#/today", "[data-ky-card]"], ["#/trend", "[data-ky-heat]"], ["#/weak", "[data-ky-weak-bar]"]]) {
        await gotoHash(page, hash);
        await page.locator(ready).first().waitFor({ timeout: 15000 });
        overflows[scheme + " " + hash] = await overflow(page);
      }
      await gotoHash(page, "#/skills");
      await page.locator('[data-ky-row="math-0"] .ky-row-button').click();
      await drawer.waitFor({ timeout: 15000 });
      overflows[scheme + " #/skills+drawer"] = await overflow(page);
    }
    await page.setViewportSize({ width: 560, height: 860 });
    for (const [hash, ready] of [["#/today", "[data-ky-card]"], ["#/trend", "[data-ky-heat]"], ["#/weak", "[data-ky-weak-bar]"]]) {
      await gotoHash(page, hash);
      await page.locator(ready).first().waitFor({ timeout: 15000 });
      overflows["560 " + hash] = await overflow(page);
    }
    await gotoHash(page, "#/skills");
    await page.locator('[data-ky-row="math-0"] .ky-row-button').click();
    await drawer.waitFor({ timeout: 15000 });
    overflows["560 #/skills+drawer"] = await overflow(page);
    console.log("overflow", JSON.stringify(overflows));
    for (const [label, result] of Object.entries(overflows)) {
      assert.equal(result.width <= 600 || !label.startsWith("560"), true, label);
      assertNoOverflow(result, label);
    }
    await page.setViewportSize({ width: 1280, height: 860 });
    await page.emulateMedia({ colorScheme: "light" });

    // 复制到我的笔记：舱 1 新页面 + mirror 文件 2 秒内出现
    const pagesBefore = (await api(page, "/api/pages?pageSize=50")).body.pages.map((p) => p.id);
    await drawer.locator("[data-ky-copy]").click();
    await drawer.locator("[data-ky-copy-done] a").waitFor({ timeout: 15000 });
    const href = await drawer.locator("[data-ky-copy-done] a").getAttribute("href");
    const noteId = decodeURIComponent(href.replace("#/library/", ""));
    assert.equal(pagesBefore.includes(noteId), false);
    const pagesAfter = (await api(page, "/api/pages?pageSize=50")).body.pages;
    const created = pagesAfter.find((p) => p.id === noteId);
    assert.ok(created, "舱 1 应出现新页面");
    assert.equal(created.title, "极限题A");
    const mirrorFile = path.join(dataA, "mirror", "pages", noteId + ".md");
    await until(() => existsSync(mirrorFile), "mirror 未在 2 秒内写入复制的笔记", 2000);
    const mirrored = await readFile(mirrorFile, "utf8");
    assert.ok(mirrored.includes("极限题A"), mirrored);
    assert.ok(mirrored.includes("\\lim_{x\\to 0}"), "镜像应保留行内公式：" + mirrored);
    const blocks = await api(page, "/api/pages/" + noteId + "/blocks");
    assert.ok(blocks.body.blocks.some((b) => b.type === "mathBlock"), "复制的笔记应含块级公式块");
    await drawer.locator("[data-ky-copy-done] a").click();
    await page.locator(".bn-editor").waitFor({ timeout: 15000 });
    await until(async () => (await page.locator(".bn-editor").innerText()).includes("作答记录"), "打开复制的笔记");

    // 设置卡片可见，并验证自定义 Python 路径输入、拒绝相对路径、保存与清空回到自动探测
    await gotoHash(page, "#/settings");
    const settingsCard = page.locator("[data-ky-settings]");
    await settingsCard.waitFor({ timeout: 15000 });
    await settingsCard.getByText("手动配置", { exact: true }).click();
    const pyInput = settingsCard.getByLabel("自定义 Python 路径");
    await pyInput.waitFor({ timeout: 15000 });
    assert.equal(await settingsCard.getByRole("button", { name: "选择 Python", exact: true }).isVisible(), true);
    await pyInput.fill("relative/python3");
    await settingsCard.getByRole("button", { name: "保存配置", exact: true }).click();
    await settingsCard.getByRole("alert").waitFor({ timeout: 15000 });
    assert.ok((await settingsCard.getByRole("alert").innerText()).includes("绝对路径"));
    await pyInput.fill(REAL_PYTHON_EXE);
    await settingsCard.getByRole("button", { name: "保存配置", exact: true }).click();
    await until(async () => {
      const cfg = JSON.parse(await readFile(path.join(dataA, "kaoyan-config.json"), "utf8"));
      return typeof cfg.pythonPath === "string" && cfg.pythonPath.toLowerCase() === REAL_PYTHON_EXE.toLowerCase();
    }, "自定义 Python 路径应写入 kaoyan-config.json");
    await settingsCard.getByRole("button", { name: "清空", exact: true }).click();
    await settingsCard.getByRole("button", { name: "保存配置", exact: true }).click();
    await until(async () => {
      const cfg = JSON.parse(await readFile(path.join(dataA, "kaoyan-config.json"), "utf8"));
      return cfg.pythonPath === undefined;
    }, "清空后保存应移除 pythonPath 回到自动探测");

    await session.close();
    await until(() => ownBridges().length === 0, "退出后仍有桥接进程");

    assert.deepEqual(await treeSha256(fixture.workspace), fixtureBefore, "夹具目录发生变化");
    assert.deepEqual(await treeSha256(KAOYAN_REPO), repoBefore, "kaoyan-skills 发生变化");
    console.log("sha256 unchanged: fixture", Object.keys(fixtureBefore).length, "files+dirs; repo", Object.keys(repoBefore).length);
  } finally {
    for (const s of sessions) {
      await s.close().catch(() => undefined);
    }
    for (const pid of ownBridges()) {
      try {
        process.kill(pid, "SIGKILL");
      } catch {
        // gone
      }
    }
    await rm(tmp, { recursive: true, force: true });
  }
});
