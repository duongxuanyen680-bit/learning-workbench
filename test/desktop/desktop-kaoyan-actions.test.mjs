import assert from "node:assert/strict";
import { copyFile, mkdir, mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { launchDesktopSession } from "../../scripts/desktop-session.mjs";
import { call, cleanUp, HTML_FIXTURES, trackProcesses, waitForShell } from "../helpers/desktop-suite.mjs";
import { until } from "../helpers/wait.mjs";
import {
  ACTIONS, bindKaoyan, boundBody, copySkills, findPycache, KAOYAN_REPO, mathManifest, prepareUserData, seedKaoyanWorkspace, verifyFixture,
} from "../helpers/kaoyan.mjs";
import { treeSha256 } from "../helpers/files.mjs";

const BODIES = {
  "vocab-grade": { records: [{ word: "obscure", result: "uncertain", session_id: "ui-d1", phase: "first", quiz_type: "meaning", answer: "", expected: "", error_type: "" }] },
  "vocab-upsert": { records: [{ word: "tentative", meaning: "试探性的", pos: "adj.", source: "2024-T4" }] },
  "major-feedback": { date: "2026-12-25", batch_id: "ui-major-d1", entries: [{ id: "Q1", rating: "模糊", complete: true, expected_version: 2, issue: "", raw: "" }] },
  "reading-redo": { exam: "en2", year: "2024", module: "新题型", unit: "新题型", variant: "多项对应", item: 41, status: "重做已对" },
  "politics-upsert": {
    records: [{
      confirmed: true, batch_id: "m3-pol-d1", source_version: "2027", source: "自编习题集", source_chapter: "第一章",
      subject: "马原", qtype: "单选", mapped_unit: "导论", confirmed_concept: "实践观", performance: "单选误选",
      root_cause: "概念混淆", my_answer: "A", correct_answer: "C", lesson: "区分实践与认识", seen_date: "2026-12-25",
      attempt_type: "initial", question_no: 2, evidence_paths: "p.jpg",
    }],
  },
  "weekly-build": { now: "2026-12-25" },
};

test("桌面端舱 2 写回：主框七条 actions 可达、未配置 400 UNCONFIGURED、local-html 七条均 403、真实写回后回读", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "workbench-kaoyan-actions-e2e-"));
  const sessions = [];
  const repoBefore = await treeSha256(KAOYAN_REPO);
  const processes = trackProcesses();
  const { ownBridges, ownElectron } = processes;
  try {
    BODIES["math-manifest"] = { manifest: mathManifest("m3|第3题") };
    const fixture = await seedKaoyanWorkspace(path.join(tmp, "ws"));
    const skillsRoot = path.join(tmp, "kaoyan-skills-copy");
    await copySkills(skillsRoot);

    // 1. 未配置：七条 actions 在合法 Origin 下到达处理器并返回 400 UNCONFIGURED
    const userU = path.join(tmp, "user-unconfigured");
    await prepareUserData(userU);
    let session = await launchDesktopSession({ userDataDir: userU });
    sessions.push(session);
    await waitForShell(session.page);
    for (const action of ACTIONS) {
      const res = await call(session.page, "/api/kaoyan/actions/" + action, "POST", BODIES[action]);
      assert.equal(res.status, 400, action + " 未配置应 400：" + res.text);
      assert.equal(res.body.error.code, "UNCONFIGURED", action + "：" + res.text);
    }
    assert.equal((await call(session.page, "/api/kaoyan/actions/weekly-build", "GET")).status, 405);
    await session.close();

    // 2. 已配置：主框真实写回七类，并核对 local-html 403
    const userA = path.join(tmp, "user-a");
    await prepareUserData(userA);
    await bindKaoyan(userA, { profilePath: fixture.profilePath, skillsRoot });
    session = await launchDesktopSession({ userDataDir: userA });
    sessions.push(session);
    const { app, page } = session;
    await waitForShell(page);
    assert.equal((await call(page, "/api/kaoyan/status")).body.state, "ready");

    await verifyFixture(page, fixture.workspace);
    for (const action of ACTIONS) {
      const before = (await call(page, "/api/kaoyan/model")).body.input_hash;
      const res = await call(page, "/api/kaoyan/actions/" + action, "POST", await boundBody(page, BODIES[action]));
      assert.equal(res.status, 200, action + " 桌面写回应成功：" + res.text.slice(0, 600));
      assert.equal(res.body.ok, true);
      assert.equal(res.body.action, action);
      assert.equal(res.body.cli.exitCode, 0);
      assert.notEqual(res.body.model.input_hash, before, action + " 回读 input_hash 未变化");
    }
    const conflict = await call(page, "/api/kaoyan/actions/major-feedback", "POST", await boundBody(page, {
      date: "2026-12-25", batch_id: "ui-major-d2", entries: [{ id: "Q1", rating: "忘记", complete: true, expected_version: 99 }],
    }));
    assert.equal(conflict.status, 409, conflict.text);
    assert.equal(conflict.body.error.code, "VERSION_CONFLICT");
    assert.match(conflict.body.error.message, /答案版本已变化/);
    const fixtureAfterWrites = await treeSha256(fixture.workspace);

    // 3. 舱 3 iframe 从 local-html:// 对七条 actions 分别 fetch -> 403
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
    const probe = await frame.evaluate(async (bodies) => {
      const out = {};
      for (const [action, body] of Object.entries(bodies)) {
        try {
          const res = await fetch("workbench://app/api/kaoyan/actions/" + action, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(body),
          });
          out[action] = { status: res.status, text: await res.text() };
        } catch (err) {
          out[action] = { status: "FETCH_THREW", text: String(err) };
        }
      }
      return out;
    }, BODIES);
    for (const action of ACTIONS) {
      assert.ok(probe[action].status === 403 || probe[action].status === "FETCH_THREW", action + " 从 local-html 应为 403 或 FETCH_THREW，实际 " + JSON.stringify(probe[action]));
      assert.equal(probe[action].text.includes("input_hash"), false);
    }
    assert.deepEqual(await treeSha256(fixture.workspace), fixtureAfterWrites, "local-html 403 请求不应改动夹具");

    // 4. 主框随后 status 仍可用
    const status = await call(page, "/api/kaoyan/status");
    assert.equal(status.status, 200);
    assert.equal(status.body.state, "ready", status.text);

    await session.close();
    await until(async () => ownBridges().length === 0, "退出后仍有桥接进程");
    await until(async () => ownElectron().length === 0, "退出后仍有 Electron 进程");
    assert.deepEqual(await findPycache(skillsRoot), [], "副本 skillsRoot 新增了 __pycache__");
    assert.deepEqual(await treeSha256(KAOYAN_REPO), repoBefore, "kaoyan-skills 发生变化");
  } finally {
    await cleanUp({ sessions, processes, dir: tmp });
  }
});
