import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import path from "node:path";
import { test } from "node:test";
import { launchDesktopSession } from "../../scripts/desktop-session.mjs";
import { realTmpdir } from "../../scripts/test-helpers.mjs";
import { call, cleanUp, HTML_FIXTURES, trackProcesses, waitForShell } from "../helpers/desktop-suite.mjs";
import { treeSha256 } from "../helpers/files.mjs";
import { bindKaoyan, cliInspect, CLOCK_ENV, KAOYAN_REPO, pidAlive, prepareUserData, seedWithoutPolitics } from "../helpers/kaoyan.mjs";
import { until } from "../helpers/wait.mjs";

test("桌面端舱 2：未配置与 Python 缺失降级、inspect 一致、local-html 403、切换目录回收旧桥接进程", async () => {
  const tmp = await mkdtemp(path.join(realTmpdir(), "workbench-kaoyan-e2e-"));
  const sessions = [];
  const processes = trackProcesses();
  const { ownBridges } = processes;
  try {
    const fixture = await seedWithoutPolitics(tmp);
    const before = { fixture: await treeSha256(fixture.workspace), repo: await treeSha256(KAOYAN_REPO) };
    const expected = cliInspect(fixture.profilePath);

    // 1. 未配置
    const userU = path.join(tmp, "user-unconfigured");
    await prepareUserData(userU);
    let session = await launchDesktopSession({ userDataDir: userU });
    sessions.push(session);
    await waitForShell(session.page);
    const unconfigured = await call(session.page, "/api/kaoyan/status");
    assert.equal(unconfigured.status, 200, unconfigured.text);
    assert.deepEqual(unconfigured.body, { state: "unconfigured" });
    assert.equal((await call(session.page, "/api/pages")).status, 200);
    assert.equal((await call(session.page, "/api/kaoyan/status", "POST")).status, 405);
    assert.equal((await call(session.page, "/api/kaoyan/unknown")).status, 404);
    assert.deepEqual(ownBridges(), [], "未配置时不应有桥接进程");
    await session.close();

    // 2. Python 缺失
    const userM = path.join(tmp, "user-nopython");
    const dataM = path.join(tmp, "data-nopython");
    await prepareUserData(userM, dataM);
    await bindKaoyan(dataM, { profilePath: fixture.profilePath });
    const emptyBin = path.join(tmp, "empty-bin");
    await mkdir(emptyBin, { recursive: true });
    session = await launchDesktopSession({ userDataDir: userM, env: { PATH: emptyBin, } });
    sessions.push(session);
    await waitForShell(session.page);
    const missing = await call(session.page, "/api/kaoyan/status");
    assert.equal(missing.status, 200);
    assert.equal(missing.body.state, "python-missing", missing.text);
    assert.equal((await call(session.page, "/api/kaoyan/model")).body.state, "python-missing");
    assert.equal((await call(session.page, "/api/pages")).status, 200);
    await session.close();

    // 3. 目录 A 已配置
    const userA = path.join(tmp, "user-a");
    const dirA = path.join(tmp, "data-a");
    const dirB = path.join(tmp, "data-b");
    await prepareUserData(userA, dirA);
    await mkdir(dirB, { recursive: true });
    await bindKaoyan(dirA, { profilePath: fixture.profilePath });
    session = await launchDesktopSession({
      userDataDir: userA,
      env: CLOCK_ENV,
    });
    sessions.push(session);
    const { app, page } = session;
    await waitForShell(page);

    const status = await call(page, "/api/kaoyan/status");
    assert.equal(status.status, 200);
    assert.equal(status.body.state, "ready", status.text);
    assert.deepEqual(status.body.inspect, expected);
    const model = await call(page, "/api/kaoyan/model");
    assert.equal(model.status, 200);
    assert.deepEqual(model.body.enabled_subjects, expected.enabled_subjects);
    assert.deepEqual(model.body.subject_status, expected.subject_status);
    assert.deepEqual(
      Object.fromEntries(Object.entries(model.body.tables).map(([k, rows]) => [k, rows.length])),
      expected.counts,
    );
    assert.deepEqual(model.body.quality_warnings, expected.quality_warnings);
    assert.equal(model.body.input_hash, expected.input_hash);
    const refreshed = await call(page, "/api/kaoyan/refresh", "POST");
    assert.equal(refreshed.status, 200);
    assert.equal(refreshed.body.input_hash, expected.input_hash);

    const bridgesA = ownBridges();
    const pidSetA = new Set(bridgesA.map((p) => p.pid));
    // Windows venv 启动器（PEP 397）会衍生一个底层 python.exe 子进程，按根进程计数应恰为 1。
    const rootBridgesA = bridgesA.filter((p) => !pidSetA.has(p.ppid));
    assert.equal(rootBridgesA.length, 1, "目录 A 应恰有一个桥接根进程：" + JSON.stringify(bridgesA));
    const pidsA = bridgesA.map((p) => p.pid);

    // 4. 舱 3 local-html iframe 请求 /api/kaoyan/* 得到 403
    const standDir = path.join(tmp, "stand");
    await mkdir(standDir, { recursive: true });
    const standFile = path.join(standDir, "dashboard.html");
    await copyFile(path.join(HTML_FIXTURES, "dashboard.html"), standFile);
    await copyFile(path.join(HTML_FIXTURES, "stamp.js"), path.join(standDir, "stamp.js"));
    await page.locator('nav a[href="#/html"]').click();
    await page.getByRole("heading", { level: 1, name: "展台", exact: true }).waitFor({ timeout: 15000 });
    await app.evaluate(({ dialog }, stub) => {
      dialog.showOpenDialog = async () => stub;
    }, { canceled: false, filePaths: [standFile] });
    await page.getByRole("button", { name: "登记文件", exact: true }).click();
    const item = page.locator("[data-html-entry-list] li").filter({ hasText: "dashboard" });
    await item.waitFor({ timeout: 15000 });
    const entryId = await item.getAttribute("data-entry-id");
    assert.ok(entryId);
    let frame = null;
    await until(async () => {
      frame = page.frames().find((f) => f.url().startsWith("local-html://" + entryId + "/")) ?? null;
      return frame !== null;
    }, "local-html iframe 未加载");
    const probe = await frame.evaluate(async () => {
      const out = {};
      for (const [key, url, init] of [
        ["status", "workbench://app/api/kaoyan/status", undefined],
        ["model", "workbench://app/api/kaoyan/model", undefined],
        ["refresh", "workbench://app/api/kaoyan/refresh", { method: "POST" }],
      ]) {
        try {
          const res = await fetch(url, init);
          out[key] = { status: res.status, text: await res.text() };
        } catch (err) {
          out[key] = { status: "FETCH_THREW", text: String(err) };
        }
      }
      return out;
    });
    for (const key of ["status", "model", "refresh"]) {
      assert.ok(probe[key].status === 403 || probe[key].status === "FETCH_THREW", key + " 应为 403 或 FETCH_THREW，实际 " + JSON.stringify(probe[key]));
      assert.equal(probe[key].text.includes("input_hash"), false);
    }
    assert.equal((await call(page, "/api/kaoyan/status")).body.state, "ready", "主框架仍可访问");

    // 5. 切换到未配置的目录 B：status 反映 B，A 的桥接进程退出
    await app.evaluate(({ dialog }, stub) => {
      dialog.showOpenDialog = async () => stub;
    }, { canceled: false, filePaths: [dirB] });
    await page.evaluate(() => {
      window.location.hash = "#/settings";
    });
    await page.getByRole("heading", { level: 1, name: "设置", exact: true }).waitFor({ timeout: 15000 });
    const navigated = page.waitForEvent("framenavigated", {
      predicate: (f) => f === page.mainFrame(),
      timeout: 15000,
    });
    await page.getByText("管理目录和镜像", { exact: true }).click();
    await page.getByRole("button", { name: "更换目录", exact: true }).click();
    await navigated;
    await page.waitForLoadState("domcontentloaded");
    await waitForShell(page);
    const statusB = await call(page, "/api/kaoyan/status");
    assert.deepEqual(statusB.body, { state: "unconfigured" }, statusB.text);
    await until(async () => pidsA.every((pid) => !pidAlive(pid)), "切换目录后 A 的桥接进程仍在");
    assert.deepEqual(ownBridges(), []);
    assert.equal((await call(page, "/api/pages")).status, 200);

    // 6. 退出应用后无残留桥接进程
    await session.close();
    await until(async () => ownBridges().length === 0, "退出后仍有桥接进程");

    assert.deepEqual(await treeSha256(fixture.workspace), before.fixture, "夹具目录发生变化");
    assert.deepEqual(await treeSha256(KAOYAN_REPO), before.repo, "kaoyan-skills 发生变化");
  } finally {
    await cleanUp({ sessions, processes, dir: tmp });
  }
});
