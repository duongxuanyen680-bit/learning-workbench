import assert from "node:assert/strict";
import { cp, mkdtemp, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { launchDesktopSession } from "../../scripts/desktop-session.mjs";
import { sha256File } from "../../scripts/pack-info.mjs";
import { call, cleanUp, gotoHash, modelOf, openRow, openSkillsTab, overflow, trackProcesses, waitForShell } from "../helpers/desktop-suite.mjs";
import { treeSha256 } from "../helpers/files.mjs";
import { bindKaoyan, CLOCK_ENV, copySkills, findPycache, KAOYAN_REPO, mathManifest, prepareUserData, seedKaoyanWorkspace, SUBJECTS, TEST_DATE } from "../helpers/kaoyan.mjs";
import { until } from "../helpers/wait.mjs";

test("桌面舱 2 写回界面：六类写回成功后按回读 model 刷新、冲突 alert 原文、停用科目隐藏", async () => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), "workbench-kaoyan-write-ui-"));
  const sessions = [];
  const repoBefore = await treeSha256(KAOYAN_REPO);
  const processes = trackProcesses();
  const { ownBridges, ownElectron } = processes;
  try {
    const fixture = await seedKaoyanWorkspace(path.join(tmp, "ws"));
    const skillsRoot = await copySkills(path.join(tmp, "kaoyan-skills-copy"));
    const userA = await prepareUserData(path.join(tmp, "user-a"));
    await bindKaoyan(userA, { profilePath: fixture.profilePath, skillsRoot });
    let session = await launchDesktopSession({ userDataDir: userA, env: CLOCK_ENV });
    sessions.push(session);
    const { page } = session;
    await waitForShell(page);
    assert.equal((await call(page, "/api/kaoyan/status")).body.state, "ready");

    // 11. 只浏览、不点写回：夹具全树 SHA-256 不变；顺带确认设置卡片标题是「考研题库」
    const browseBefore = await treeSha256(fixture.workspace);
    for (const subject of SUBJECTS) {
      await openSkillsTab(page, subject);
      const first = page.locator("[data-ky-row] .ky-row-button").first();
      if ((await first.count()) > 0) {
        await first.click();
        await page.locator("[data-ky-drawer]").waitFor({ timeout: 15000 });
      }
    }
    await gotoHash(page, "#/settings");
    await page.locator("[data-ky-settings]").waitFor({ timeout: 15000 });
    assert.equal((await page.locator("[data-ky-settings] h2").innerText()).trim(), "考研题库");
    assert.deepEqual(await treeSha256(fixture.workspace), browseBefore, "只浏览不应改动夹具");

    // 预览不会更改配置。重新确认路径后仍需核验副本。
    const settings = page.locator("[data-ky-settings]");
    await settings.locator("[data-ky-verify]").waitFor({ timeout: 15000 });
    const previous = await modelOf(page);
    assert.equal(previous.binding.writable, false);
    await session.app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, fixture.profilePath);
    await settings.getByText("手动配置", { exact: true }).click();
    await settings.getByRole("button", { name: "选择 profile.json", exact: true }).click();
    await settings.getByRole("button", { name: "预览路径", exact: true }).click();
    await settings.getByRole("button", { name: "确认路径并保存" }).waitFor({ timeout: 15000 });
    assert.ok((await settings.locator("[data-ky-config]").innerText()).includes(previous.binding.paths.vocab));
    assert.equal((await modelOf(page)).binding.id, previous.binding.id);
    await settings.getByRole("button", { name: "确认路径并保存" }).click();
    await settings.getByText("已保存配置，当前只读。", { exact: true }).waitFor({ timeout: 15000 });
    const saved = await modelOf(page);
    assert.notEqual(saved.binding.id, previous.binding.id);
    assert.equal(saved.binding.writable, false);

    // 通过设置页选择独立恢复的副本。本次连接才有写权限。
    const backup = path.join(tmp, "recovered");
    await cp(fixture.workspace, backup, { recursive: true });
    await session.app.evaluate(({ dialog }, file) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [file] });
    }, path.join(backup, "profile.json"));
    await page.locator("[data-ky-verify]").click();
    await page.getByText("题库备份已核验，本次连接可写回评分（会改动原题库）。", { exact: true }).waitFor({ timeout: 15000 });

    // 1. vocab 抽屉点「模糊」
    const vocabCsv = path.join(fixture.workspace, "data", "vocab", "vocab.csv");
    const vocabBefore = sha256File(vocabCsv);
    const vocabModelBefore = (await modelOf(page)).tables.vocab.find((row) => row.id === "vocab-0");
    let drawer = await openRow(page, "vocab", "vocab-0");
    await drawer.locator('[data-ky-write-vocab="uncertain"]').click();
    await drawer.locator("[data-ky-write-done]").waitFor({ timeout: 30000 });
    const vocabModelAfter = (await modelOf(page)).tables.vocab.find((row) => row.id === "vocab-0");
    assert.ok(
      vocabModelAfter.status !== vocabModelBefore.status || vocabModelAfter.next_review !== vocabModelBefore.next_review,
      "vocab 写回后 status 或 next_review 应变化：" + JSON.stringify([vocabModelBefore, vocabModelAfter]),
    );
    await until(async () => (await drawer.locator("[data-ky-meta]").innerText()).includes(vocabModelAfter.status), "抽屉状态未随回读 model 更新");
    assert.notEqual(sha256File(vocabCsv), vocabBefore, "vocab.csv 哈希应变化");
    await drawer.getByRole("button", { name: "关闭", exact: true }).click();

    // 2. major 抽屉提交评级
    const majorStore = path.join(fixture.workspace, "data", "major", "recite-store.json");
    const majorBefore = sha256File(majorStore);
    drawer = await openRow(page, "major", "major-0");
    await drawer.locator('[data-ky-write-major="模糊"]').click();
    await drawer.locator("[data-ky-write-done]").waitFor({ timeout: 30000 });
    assert.notEqual(sha256File(majorStore), majorBefore, "major store 应变化");
    const majorAfter = (await modelOf(page)).tables.major.find((row) => row.id === "major-0");
    await until(async () => (await page.locator('[data-ky-row="major-0"]').innerText()).includes(majorAfter.status), "major 列表状态未刷新");
    const majorMeta = await drawer.locator("[data-ky-meta]").innerText();
    assert.ok(majorMeta.includes(majorAfter.status), "major 抽屉状态未刷新：" + majorMeta);
    await drawer.getByRole("button", { name: "关闭", exact: true }).click();

    // 3. reading 抽屉标记「重做已对」
    drawer = await openRow(page, "reading", "reading-0");
    await drawer.locator('[data-ky-write-reading="重做已对"]').click();
    await drawer.locator("[data-ky-write-done]").waitFor({ timeout: 30000 });
    await until(async () => (await page.locator('[data-ky-row="reading-0"] td').nth(1).innerText()).trim() === "重做已对", "reading 行状态未变为 重做已对");
    assert.equal((await modelOf(page)).tables.reading.find((row) => row.id === "reading-0").status, "重做已对");
    await drawer.getByRole("button", { name: "关闭", exact: true }).click();

    // 4. major 版本冲突：抽屉打开后外部把答案版本 +1，提交时 expected_version 过期
    drawer = await openRow(page, "major", "major-0");
    {
      const store = JSON.parse(await readFile(majorStore, "utf8"));
      store.questions.Q1.version += 1;
      await writeFile(majorStore, JSON.stringify(store), "utf8");
    }
    const majorConflictBefore = sha256File(majorStore);
    await drawer.locator('[data-ky-write-major="忘记"]').click();
    const majorAlert = drawer.locator('[data-ky-write-error][role="alert"]');
    await majorAlert.waitFor({ timeout: 30000 });
    assert.match(await majorAlert.innerText(), /答案版本已变化/);
    assert.equal(await drawer.locator("[data-ky-write-done]").count(), 0, "冲突后不应出现成功状态");
    assert.equal(await drawer.isVisible(), true, "冲突后抽屉保持打开");
    assert.equal(sha256File(majorStore), majorConflictBefore, "冲突后 major store 不应变化");
    await drawer.getByRole("button", { name: "关闭", exact: true }).click();

    // 5. reading 记录数冲突：抽屉打开后外部删掉该题记录，使目标记录数为 0
    const readingErrors = path.join(fixture.workspace, "data", "reading", "errors.csv");
    drawer = await openRow(page, "reading", "reading-2");
    {
      const lines = (await readFile(readingErrors, "utf8")).replace(/\n$/, "").split("\n");
      const kept = lines.filter((line, index) => index === 0 || !line.includes(",43,"));
      assert.equal(kept.length, lines.length - 1, "应删掉第 43 题记录");
      await writeFile(readingErrors, kept.join("\n") + "\n", "utf8");
    }
    const readingConflictBefore = sha256File(readingErrors);
    await drawer.locator('[data-ky-write-reading="重做仍错"]').click();
    const readingAlert = drawer.locator('[data-ky-write-error][role="alert"]');
    await readingAlert.waitFor({ timeout: 30000 });
    assert.match(await readingAlert.innerText(), /目标记录数量应为 1/);
    assert.equal(await drawer.locator("[data-ky-write-done]").count(), 0);
    assert.equal(sha256File(readingErrors), readingConflictBefore, "冲突后 reading errors.csv 不应变化");
    await drawer.getByRole("button", { name: "关闭", exact: true }).click();

    await page.reload(); // 重新获取上两次外部修改后的基线。
    // 6. 政治表单：不勾选 confirmed 不发请求；勾选后成功写入
    await openSkillsTab(page, "politics");
    const polForm = page.locator("[data-ky-politics-form]");
    await polForm.waitFor({ timeout: 15000 });
    const politicsDir = path.join(fixture.workspace, "data", "politics");
    const polValues = {
      batch_id: "m3-ui-pol-1", source_version: "2027", source: "自编习题集", source_chapter: "第一章",
      question_no: "2", mapped_unit: "导论", confirmed_concept: "实践观", root_cause: "概念混淆",
      my_answer: "A", correct_answer: "C", lesson: "区分实践与认识", seen_date: "2026-12-25", evidence_paths: "p.jpg",
    };
    for (const [key, value] of Object.entries(polValues)) await polForm.locator(`[data-ky-pol="${key}"]`).fill(value);
    let actionPosts = 0;
    const countPosts = (request) => {
      if (request.method() === "POST" && request.url().includes("/api/kaoyan/actions/")) actionPosts += 1;
    };
    page.on("request", countPosts);
    const polBefore = await treeSha256(politicsDir);
    await polForm.locator("[data-ky-pol-submit]").click();
    await polForm.locator('[data-ky-write-error][role="alert"]').waitFor({ timeout: 15000 });
    assert.equal((await polForm.locator("[data-ky-write-error]").innerText()).trim(), "未确认的诊断不能写入");
    assert.equal(await polForm.locator("[data-ky-write-done]").count(), 0, "未确认时不应出现成功状态");
    assert.equal(actionPosts, 0, "未确认时前端不应发出写回请求");
    assert.deepEqual(await treeSha256(politicsDir), polBefore, "未确认时政治目录不应变化");
    assert.equal(await polForm.locator('[data-ky-pol="batch_id"]').inputValue(), "m3-ui-pol-1", "失败后保留输入");

    await polForm.locator("[data-ky-pol-confirmed]").check();
    await polForm.locator("[data-ky-pol-submit]").click();
    await polForm.locator("[data-ky-write-done]").waitFor({ timeout: 30000 });
    assert.equal(actionPosts, 1);
    page.off("request", countPosts);
    assert.notDeepEqual(await treeSha256(politicsDir), polBefore, "确认后政治目录应变化");
    await until(async () => (await page.locator("[data-ky-row]").count()) === (await modelOf(page)).tables.politics.length, "政治列表未按回读 model 刷新");
    assert.equal((await modelOf(page)).tables.politics.length, 2);

    // 7. 数学 manifest：文件选择后提交成功；再提交基线冲突 manifest 显示 CONFLICT 原文
    await openSkillsTab(page, "math");
    const mathForm = page.locator("[data-ky-math-form]");
    await mathForm.waitFor({ timeout: 15000 });
    const mathDir = path.join(fixture.workspace, "data", "math");
    const mathRowsBefore = (await modelOf(page)).tables.math.length;
    const okManifest = path.join(tmp, "math-ok.json");
    await writeFile(okManifest, JSON.stringify(mathManifest("m3|第3题")), "utf8");
    const mathBefore = await treeSha256(mathDir);
    await mathForm.locator("[data-ky-math-file]").setInputFiles(okManifest);
    await mathForm.locator("[data-ky-math-picked]").waitFor({ timeout: 15000 });
    await mathForm.locator("[data-ky-math-submit]").click();
    await mathForm.locator("[data-ky-write-done]").waitFor({ timeout: 30000 });
    assert.notDeepEqual(await treeSha256(mathDir), mathBefore, "数学目录应变化");
    await until(async () => (await page.locator("[data-ky-row]").count()) === mathRowsBefore + 1, "数学列表未按回读 model 刷新");

    const conflictManifest = path.join(tmp, "math-conflict.json");
    await writeFile(
      conflictManifest,
      JSON.stringify(mathManifest("m3|第4题", { before: { properties: { 题目: "旧基线" }, body: "旧" } })),
      "utf8",
    );
    const mathConflictBefore = await treeSha256(mathDir);
    await mathForm.locator("[data-ky-math-file]").setInputFiles(conflictManifest);
    await until(async () => (await mathForm.locator("[data-ky-math-picked]").innerText()).includes("math-conflict.json"), "未读取冲突清单");
    await mathForm.locator("[data-ky-math-submit]").click();
    const mathAlert = mathForm.locator('[data-ky-write-error][role="alert"]');
    await mathAlert.waitFor({ timeout: 30000 });
    assert.match(await mathAlert.innerText(), /CONFLICT:/);
    assert.equal(await mathForm.locator("[data-ky-write-done]").count(), 0);
    assert.deepEqual(await treeSha256(mathDir), mathConflictBefore, "冲突后数学目录不应变化");

    // 8. 生成本周练习
    const weekly = page.locator("[data-ky-weekly]");
    const sheetsBefore = await weekly.locator(".ky-weekly-sheet").count();
    await weekly.locator("[data-ky-weekly-build]").click();
    await weekly.locator("[data-ky-write-done]").waitFor({ timeout: 30000 });
    const sheetsAfterModel = (await modelOf(page)).weekly.sheets.length;
    assert.ok(sheetsAfterModel > sheetsBefore, "周复盘卷数量应增加");
    await until(async () => (await weekly.locator(".ky-weekly-sheet").count()) === sheetsAfterModel, "周复盘列表未刷新");
    assert.ok((await weekly.innerText()).includes(TEST_DATE), "周复盘区域应出现新的日期条目");

    // 9. 写回后「今天」数字与 GET /api/kaoyan/model 一致
    await gotoHash(page, "#/today");
    await page.locator("[data-ky-card]").first().waitFor({ timeout: 15000 });
    const fresh = await modelOf(page);
    for (const card of fresh.cards) {
      const text = await page.locator(`[data-ky-card="${card.subject}"] .ky-headline .ky-num`).innerText();
      assert.equal(text.trim(), String(card.headline), card.subject + " 卡片数字与 model 不一致");
    }

    // READBACK_FAILED：拦截一次 vocab-grade 响应为 500 READBACK_FAILED，界面原样显示后端 message（含“数据可能已写入，请手动刷新”）
    {
      drawer = await openRow(page, "vocab", "vocab-1");
      const readbackMessage = "写回已由 CLI 执行成功，但回读模型失败，数据可能已写入，请手动刷新：桥接超时";
      // Playwright 的 route 拦不到 workbench:// 协议请求，这里在页面内临时替换 fetch，只对 vocab-grade 返回 500。
      await page.evaluate((message) => {
        const original = window.fetch;
        window.__restoreFetch = () => {
          window.fetch = original;
        };
        window.fetch = (input, init) => {
          const url = typeof input === "string" ? input : input instanceof Request ? input.url : String(input);
          if (url.includes("/api/kaoyan/actions/vocab-grade")) {
            return Promise.resolve(
              new Response(JSON.stringify({ error: { code: "READBACK_FAILED", message }, cli: { exitCode: 0, stdout: "", stderr: "" } }), {
                status: 500,
                headers: { "content-type": "application/json" },
              }),
            );
          }
          return original.call(window, input, init);
        };
      }, readbackMessage);
      await drawer.locator('[data-ky-write-vocab="mastered"]').click();
      const rbAlert = drawer.locator('[data-ky-write-error][role="alert"]');
      await rbAlert.waitFor({ timeout: 15000 });
      assert.equal((await rbAlert.innerText()).trim(), readbackMessage);
      assert.equal(await drawer.locator("[data-ky-write-done]").count(), 0);
      await page.evaluate(() => window.__restoreFetch());
      await drawer.getByRole("button", { name: "关闭", exact: true }).click();
    }

    // 10. 浅色、深色、560px：技能题库加抽屉（含写回控件）无横向溢出
    const overflows = {};
    for (const scheme of ["light", "dark"]) {
      await page.emulateMedia({ colorScheme: scheme });
      for (const width of [1280, 560]) {
        await page.setViewportSize({ width, height: 860 });
        for (const [subject, id] of [["vocab", "vocab-0"], ["major", "major-0"], ["reading", "reading-0"]]) {
          await openRow(page, subject, id);
          await page.locator("[data-ky-write]").waitFor({ timeout: 15000 });
          overflows[`${scheme} ${width} ${subject}`] = await overflow(page);
          await page.locator("[data-ky-drawer]").getByRole("button", { name: "关闭", exact: true }).click();
        }
        for (const subject of ["politics", "math"]) {
          await openSkillsTab(page, subject);
          overflows[`${scheme} ${width} ${subject}`] = await overflow(page);
        }
      }
    }
    console.log("overflow", JSON.stringify(overflows));
    for (const [label, result] of Object.entries(overflows)) {
      assert.ok(result.doc <= 0 && result.body <= 0 && result.main <= 0, label + " 横向溢出 " + JSON.stringify(result));
    }
    await session.close();

    // 停用科目：政治、数学停用时不出现 tab 与写回表单
    const off = await seedKaoyanWorkspace(path.join(tmp, "ws-off"), { enabled: ["vocab", "reading", "writing", "major"] });
    const offSkills = await copySkills(path.join(tmp, "kaoyan-skills-copy-off"));
    const userOff = await prepareUserData(path.join(tmp, "user-off"));
    await bindKaoyan(userOff, { profilePath: off.profilePath, skillsRoot: offSkills });
    session = await launchDesktopSession({ userDataDir: userOff, env: CLOCK_ENV });
    sessions.push(session);
    await waitForShell(session.page);
    await gotoHash(session.page, "#/skills");
    await session.page.locator("[data-ky-tabs]").waitFor({ timeout: 15000 });
    const tabs = await session.page.locator("[data-ky-tabs] [data-ky-subject]").evaluateAll((nodes) => nodes.map((n) => n.getAttribute("data-ky-subject")));
    assert.equal(tabs.includes("politics"), false);
    assert.equal(tabs.includes("math"), false);
    assert.equal(await session.page.locator("[data-ky-politics-form], [data-ky-math-form]").count(), 0, "停用科目不应出现写回表单");
    await session.close();

    await until(async () => ownBridges().length === 0, "退出后仍有桥接进程");
    await until(async () => ownElectron().length === 0, "退出后仍有 Electron 进程");
    assert.deepEqual(await findPycache(skillsRoot), [], "副本 skillsRoot 新增了 __pycache__");
    assert.deepEqual(await findPycache(offSkills), [], "副本 skillsRoot 新增了 __pycache__");
    assert.deepEqual(await treeSha256(KAOYAN_REPO), repoBefore, "kaoyan-skills 发生变化");
  } finally {
    await cleanUp({ sessions, processes, dir: tmp });
  }
});
