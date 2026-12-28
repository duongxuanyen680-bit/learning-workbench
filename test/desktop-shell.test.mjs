import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { register } from "node:module";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";
import { electronBinary, launchDesktopSession, probeProductListeningPorts } from "../scripts/desktop-session.mjs";
import { TEXT_WORD, textPdf } from "../scripts/pdf-text-fixture.mjs";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")));

const {
  WORKBENCH_ORIGIN,
  handleWorkbenchRequest,
  isAllowedApiOrigin,
  isAllowedNavigationUrl,
} = await import(pathToFileURL(path.join(root, "apps", "desktop", "src", "workbench-protocol.ts")).href);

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
  throw new Error(last ? `${message}: ${last}` : message);
}

function walkTs(dir, files = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (entry === "node_modules" || entry === "dist") {
      continue;
    }
    if (statSync(full).isDirectory()) {
      walkTs(full, files);
    } else if (full.endsWith(".ts") || full.endsWith(".tsx")) {
      files.push(full);
    }
  }
  return files;
}

test("workbench:// 协议发起方校验：拒绝缺失、opaque \"null\" 与外源请求，放行 workbench://app", async () => {
  assert.equal(isAllowedApiOrigin(WORKBENCH_ORIGIN, null), true);
  assert.equal(isAllowedApiOrigin(WORKBENCH_ORIGIN, WORKBENCH_ORIGIN), true);
  assert.equal(isAllowedApiOrigin(undefined, null), false);
  assert.equal(isAllowedApiOrigin("", null), false);
  assert.equal(isAllowedApiOrigin("null", null), false);
  assert.equal(isAllowedApiOrigin("local-html://entry1", null), false);
  assert.equal(isAllowedApiOrigin("https://evil.example", null), false);
  assert.equal(isAllowedApiOrigin(WORKBENCH_ORIGIN, "null"), false);
  assert.equal(isAllowedApiOrigin(WORKBENCH_ORIGIN, "https://evil.example"), false);

  assert.equal(isAllowedNavigationUrl("workbench://app/"), true);
  assert.equal(isAllowedNavigationUrl("workbench://app/#/library"), true);
  assert.equal(isAllowedNavigationUrl("https://example.com/"), false);
  assert.equal(isAllowedNavigationUrl("file:///etc/passwd"), false);

  let forwarded = 0;
  const stubRuntime = async () => {
    forwarded += 1;
    return Response.json({ ok: true }, { status: 200 });
  };

  function makeReq(url, initiatorOrigin, originHeader) {
    const headers = new Headers();
    if (originHeader !== undefined) {
      headers.set("origin", originHeader);
    }
    const req = new Request(url, { headers });
    if (initiatorOrigin !== undefined) {
      Object.defineProperty(req, "initiatorOrigin", { value: initiatorOrigin });
    }
    return req;
  }

  for (const badOrigin of [undefined, "", "null", "local-html://demo", "https://evil.example"]) {
    const res = await handleWorkbenchRequest(
      makeReq("workbench://app/api/modules", badOrigin),
      stubRuntime,
    );
    assert.equal(res.status, 403, `expected 403 for initiatorOrigin=${String(badOrigin)}`);
  }
  assert.equal(forwarded, 0);

  const foreignHeaderRes = await handleWorkbenchRequest(
    makeReq("workbench://app/api/modules", WORKBENCH_ORIGIN, "https://evil.example"),
    stubRuntime,
  );
  assert.equal(foreignHeaderRes.status, 403);
  assert.equal(forwarded, 0);

  const wrongHostRes = await handleWorkbenchRequest(
    makeReq("workbench://other/api/modules", WORKBENCH_ORIGIN),
    stubRuntime,
  );
  assert.equal(wrongHostRes.status, 404);
  assert.equal(forwarded, 0);

  const okRes = await handleWorkbenchRequest(
    makeReq("workbench://app/api/modules", WORKBENCH_ORIGIN),
    stubRuntime,
  );
  assert.equal(okRes.status, 200);
  assert.equal(forwarded, 1);
});

test("apps/desktop 源码不引用 startHttpServer 且不硬编码个人路径", () => {
  const files = walkTs(path.join(root, "apps", "desktop", "src"));
  assert.ok(files.length >= 4);
  for (const file of files) {
    const text = readFileSync(file, "utf8");
    const rel = path.relative(root, file);
    assert.equal(text.includes("startHttpServer"), false, rel);
    assert.equal(text.includes("/home/"), false, rel);
    assert.equal(text.includes("/Users/"), false, rel);
  }
});

test("Electron 真实窗口接通 workbench://app、/api/modules、hash 路由、中文 PDF 与安全边界", async (t) => {
  const session = await launchDesktopSession({
    env: { WORKBENCH_LOG_API_ORIGIN: "1" },
  });
  try {
    const { app, page, userDataDir, stdoutLines } = session;
    const responses = [];
    page.on("response", (response) => {
      responses.push({ url: response.url(), status: response.status() });
    });

    await page.locator("nav.side").waitFor({ timeout: 15000 });

    const envInfo = await page.evaluate(() => ({
      origin: window.location.origin,
      href: window.location.href,
      desktopAvailable: window.workbenchDesktop?.available ?? false,
      hasRequire: typeof window.require !== "undefined",
      hasProcess: typeof window.process !== "undefined",
    }));
    assert.equal(envInfo.origin, "workbench://app");
    assert.equal(envInfo.desktopAvailable, true);
    assert.equal(envInfo.hasRequire, false);
    assert.equal(envInfo.hasProcess, false);

    // 窗口内 fetch("/api/modules") 返回 200，并核对主进程观测到的真实 initiatorOrigin 与 Origin
    const apiResult = await page.evaluate(async () => {
      const response = await fetch("/api/modules");
      const data = await response.json();
      return { status: response.status, hasModules: Array.isArray(data.modules) };
    });
    assert.equal(apiResult.status, 200);
    assert.equal(apiResult.hasModules, true);

    await until(
      () => stdoutLines.some((line) => line.startsWith("WORKBENCH_API_ORIGIN:") && line.includes("/api/modules")),
      "等待主进程记录 /api/modules 的 initiatorOrigin",
    );
    const modulesObsLine = stdoutLines.find(
      (line) => line.startsWith("WORKBENCH_API_ORIGIN:") && line.includes("/api/modules"),
    );
    const modulesObs = JSON.parse(modulesObsLine.slice("WORKBENCH_API_ORIGIN:".length));
    t.diagnostic(`实测 /api/modules 发起方: ${JSON.stringify(modulesObs)}`);
    assert.equal(modulesObs.initiatorOrigin, "workbench://app");
    assert.equal(modulesObs.allowed, true);

    // 临时数据目录下生成 workbench.sqlite 与 blobs/，仓库根目录未生成 workbench.sqlite
    assert.equal(existsSync(path.join(userDataDir, "workbench.sqlite")), true);
    assert.equal(existsSync(path.join(userDataDir, "blobs")), true);
    assert.equal(existsSync(path.join(root, "workbench.sqlite")), false);

    // Hash 路由到 #/library 正常工作，且静态 JS/CSS 均返回 200
    await page.evaluate(() => {
      window.location.hash = "#/library";
    });
    await until(
      async () => (await page.evaluate(() => window.location.hash)) === "#/library",
      "hash 切换到 #/library",
    );
    const assetChecks = await page.evaluate(async () => {
      const urls = [
        ...Array.from(document.querySelectorAll("script[src]"), (el) => el.src),
        ...Array.from(document.querySelectorAll('link[rel="stylesheet"][href]'), (el) => el.href),
      ];
      const results = [];
      for (const url of urls) {
        const res = await fetch(url);
        results.push({ url, status: res.status });
      }
      return results;
    });
    assert.ok(assetChecks.length >= 2, `应加载至少一个 JS 和 CSS 资源: ${JSON.stringify(assetChecks)}`);
    for (const item of assetChecks) {
      assert.ok(item.url.startsWith("workbench://app/"), item.url);
      assert.equal(item.status, 200, item.url);
    }

    // 安全边界：禁止新窗口与顶层外链跳转
    const popupOpened = await page.evaluate(() => window.open("https://example.com/", "_blank") !== null);
    assert.equal(popupOpened, false);
    assert.equal(app.windows().length, 1);

    await page.evaluate(() => {
      window.location.assign("https://example.com/");
    });
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.equal(await page.evaluate(() => window.location.origin), "workbench://app");

    // 中文 PDF 渲染与 pdfjs worker / cmaps 加载验证
    const cmapStatus = await page.evaluate(async () => {
      const response = await fetch("/pdfjs/cmaps/78-EUC-H.bcmap");
      return response.status;
    });
    assert.equal(cmapStatus, 200);

    const createdPage = await page.evaluate(async () => {
      const response = await fetch("/api/pages", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ title: "桌面 PDF 验证", icon: null, parentId: null }),
      });
      return { status: response.status, body: await response.json() };
    });
    assert.equal(createdPage.status, 201);

    await page.evaluate((id) => {
      window.location.hash = `#/library/${encodeURIComponent(id)}`;
    }, createdPage.body.id);
    await page.locator(".bn-editor").waitFor({ timeout: 15000 });

    const pdfBytes = textPdf(1);
    const prevented = await page.locator(".page-editor").evaluate((element, bytes) => {
      const transfer = new DataTransfer();
      transfer.items.add(new File([Uint8Array.from(bytes)], "chinese-sample.pdf", { type: "application/pdf" }));
      const over = new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer });
      if (!over.dataTransfer) {
        Object.defineProperty(over, "dataTransfer", { value: transfer });
      }
      element.dispatchEvent(over);
      const drop = new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer });
      if (!drop.dataTransfer) {
        Object.defineProperty(drop, "dataTransfer", { value: transfer });
      }
      element.dispatchEvent(drop);
      return drop.defaultPrevented;
    }, [...pdfBytes]);
    assert.equal(prevented, true);

    await until(async () => {
      const canvas = page.locator(".pdf-view canvas");
      if ((await canvas.count()) === 0) {
        return false;
      }
      return canvas.evaluate((node) => node instanceof HTMLCanvasElement && node.width > 0 && node.height > 0);
    }, "等待中文 PDF 在 workbench://app 下渲染出 canvas", 20000);

    // 验证 pdf.worker 脚本返回 200 且中文文字抽取命中
    assert.ok(
      responses.some((item) => item.url.includes("pdf.worker.min") && item.status === 200),
      `未观测到 pdf.worker.min 200 响应: ${JSON.stringify(responses.filter((r) => r.url.includes("pdf")))}`,
    );

    await until(async () => {
      const search = await page.evaluate(async (word) => {
        const res = await fetch(`/api/search?q=${encodeURIComponent(word)}`);
        return res.json();
      }, TEXT_WORD);
      return Array.isArray(search.results) && search.results.length > 0;
    }, `等待中文 PDF 文字「${TEXT_WORD}」完成抽取并可检索`, 20000);
  } finally {
    await session.close();
  }
});

test("非 Playwright 产品启动不监听任何业务 TCP 端口（ss -ltnp 零监听证明）", async (t) => {
  const probe = await probeProductListeningPorts();
  t.diagnostic(`被检查的 Electron 进程树 PID: ${probe.treePids.join(", ")}`);
  t.diagnostic(`完整 ss -ltnp 输出:\n${probe.ssOutput.trim()}`);
  assert.ok(probe.treePids.length >= 1);
  assert.deepEqual(probe.listeningLines, [], `检测到意外监听端口: ${probe.listeningLines.join("; ")}`);
});

test("B1.2 单实例锁：同一 --user-data-dir 的第二实例快速退出且主实例存活，不同 --user-data-dir 可并行", async (t) => {
  const { spawn } = await import("node:child_process");
  const { mkdtemp, rm } = await import("node:fs/promises");
  const os = await import("node:os");
  const { DatabaseSync } = await import("node:sqlite");
  const desktopDir = path.join(root, "apps", "desktop");
  const tmp = await mkdtemp(path.join(os.tmpdir(), "workbench-single-instance-"));
  const dirA = path.join(tmp, "user-a");
  const dirB = path.join(tmp, "user-b");
  const children = [];

  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;

  function launchRaw(userDataDir) {
    const child = spawn(electronBinary, [desktopDir, "--no-sandbox", "--user-data-dir=" + userDataDir], {
      cwd: root,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    children.push(child);
    return child;
  }

  function waitExit(child, ms) {
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve({ code: child.exitCode, signal: child.signalCode });
        return;
      }
      const timer = setTimeout(() => resolve(null), ms);
      child.once("exit", (code, signal) => {
        clearTimeout(timer);
        resolve({ code, signal });
      });
    });
  }

  async function stopRaw(child) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    child.kill("SIGTERM");
    if ((await waitExit(child, 5000)) === null) {
      child.kill("SIGKILL");
      await waitExit(child, 3000);
    }
  }

  let primary = null;
  let other = null;
  try {
    primary = await launchDesktopSession({ userDataDir: dirA });
    await until(() => primary.page.locator("nav.side").count().then((c) => c > 0), "primary shell");
    const sqliteA = path.join(dirA, "workbench.sqlite");
    await until(() => existsSync(sqliteA), "primary sqlite");

    // 同一 userData 的第二实例
    const second = launchRaw(dirA);
    const started = performance.now();
    const exit = await waitExit(second, 10000);
    const elapsed = Math.round(performance.now() - started);
    t.diagnostic("第二实例退出: " + JSON.stringify(exit) + "，耗时 " + elapsed + "ms");
    assert.ok(exit !== null, "second instance with same --user-data-dir must exit");
    assert.equal(exit.code, 0, "second instance must exit with code 0: " + JSON.stringify(exit));
    assert.ok(elapsed < 8000, "second instance exit took too long: " + elapsed + "ms");

    assert.equal(primary.app.process().exitCode, null, "primary instance must stay alive");
    const pagesStatus = await primary.page.evaluate(async () => (await fetch("/api/pages")).status);
    assert.equal(pagesStatus, 200, "primary window must stay responsive");
    const db = new DatabaseSync(sqliteA, { readOnly: true });
    try {
      const row = db.prepare("SELECT count(*) AS n FROM sqlite_master").get();
      assert.ok(row.n > 0, "primary workbench.sqlite must still open");
    } finally {
      db.close();
    }

    // 第二实例退出后，主实例仍持有锁：再开一个同目录实例仍应退出
    const third = launchRaw(dirA);
    const thirdExit = await waitExit(third, 10000);
    assert.ok(thirdExit !== null && thirdExit.code === 0, "third same-dir instance must exit 0: " + JSON.stringify(thirdExit));

    // 不同 userData 可并行
    other = await launchDesktopSession({ userDataDir: dirB });
    await until(() => other.page.locator("nav.side").count().then((c) => c > 0), "other shell");
    assert.equal(other.app.process().exitCode, null, "different --user-data-dir instance must stay alive");
    assert.equal(primary.app.process().exitCode, null, "primary must stay alive alongside other dir");
    assert.equal(await other.page.evaluate(async () => (await fetch("/api/pages")).status), 200);
    assert.equal(await primary.page.evaluate(async () => (await fetch("/api/pages")).status), 200);
    assert.equal(existsSync(path.join(dirB, "workbench.sqlite")), true);
  } finally {
    for (const child of children) {
      await stopRaw(child);
    }
    if (other) await other.close();
    if (primary) await primary.close();
    await rm(tmp, { recursive: true, force: true });
  }
});

test("04 无响应可继续等待，渲染进程崩溃可重载；关闭中重复启动只排一次重启并释放写锁", async () => {
  const { mkdtemp, rm } = await import("node:fs/promises");
  const { tmpdir } = await import("node:os");
  const userDataDir = await mkdtemp(path.join(tmpdir(), "workbench-health-"));
  let session;
  try {
    session = await launchDesktopSession({ userDataDir });
    await session.page.locator("nav.side").waitFor();
    const { app } = session;
    const first = await app.evaluate(async ({ BrowserWindow, dialog }) => {
      const win = BrowserWindow.getAllWindows()[0];
      const prompts = [];
      dialog.showMessageBox = async (_win, options) => {
        prompts.push(options.buttons);
        return { response: 0 };
      };
      win.emit("unresponsive");
      await Promise.resolve();
      win.emit("responsive");
      return prompts;
    });
    assert.deepEqual(first, [["继续等待", "重新加载", "退出"]]);
    await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.forcefullyCrashRenderer());
    const log = () => readFileSync(path.join(userDataDir, "workbench-recovery.log"), "utf8");
    await until(() => log().includes('"status":"recovered","code":"CRASH"'), "崩溃处理后应能重新载入工作台");
    assert.match(log(), /"status":"waiting","code":"UNRESPONSIVE"/);
    assert.match(log(), /"status":"reloading","code":"CRASH"/);
    assert.equal(await app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].webContents.isCrashed()), false);
    await app.evaluate(({ app }) => {
      app.relaunch = () => process.stdout.write("WO04_RELAUNCH\n");
      app.once("before-quit", () => {
        app.emit("second-instance");
        app.emit("second-instance");
      });
    });
    await session.close();
    assert.equal(session.stdoutLines.filter(l => l.includes("WO04_RELAUNCH")).length, 1);
    assert.equal(existsSync(path.join(userDataDir, ".workbench.lock")), false);
    assert.match(log(), /"phase":"restart","status":"scheduled"/);
    session = await launchDesktopSession({ userDataDir });
    await session.page.locator("nav.side").waitFor();
  } finally {
    await session?.close();
    await rm(userDataDir, { recursive: true, force: true });
  }
});
