import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { register } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parse } from "smol-toml";
import { launchDesktopSession, resolveKaoyanRepo } from "../scripts/desktop-session.mjs";
import { seedKaoyanWorkspace } from "../scripts/kaoyan-test.mjs";
import { realTmpdir } from "../scripts/test-helpers.mjs";

register("../scripts/load-ts.mjs", import.meta.url);
const { discoverKaoyan } = await import("../apps/desktop/src/quick-setup.ts");
const { editCodex, mcpCommand, updateCodex } = await import("../apps/desktop/src/mcp-config.ts");

async function temp(t) {
  const dir = await mkdtemp(path.join(realTmpdir(), "工作台 Agent "));
  t.after(() => rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));
  return dir;
}

test("自动发现遵循活动指针和显式配置，路径失效或多个候选时不会误绑定", async (t) => {
  const home = await temp(t);
  const locations = {
    home, dataDir: path.join(home, "workbench"), documents: path.join(home, "docs"), appDir: path.join(home, "bin"),
    env: { KAOYAN_SKILLS_REPO: resolveKaoyanRepo() },
  };
  assert.deepEqual(await discoverKaoyan(locations), { state: "missing-profile" });
  const profiles = ["my-kaoyan-data", "kaoyan-data"].map((name) => path.join(home, name, "profile.json"));
  for (const profile of profiles) {
    await mkdir(path.dirname(profile));
    await writeFile(profile, "{}");
  }
  assert.deepEqual(await discoverKaoyan(locations), { state: "ambiguous" });
  const pointer = path.join(home, ".config", "kaoyan-skills", "active-profile.json");
  await mkdir(path.dirname(pointer), { recursive: true });
  await writeFile(pointer, "\ufeff" + JSON.stringify({ profile_path: profiles[1] }));
  assert.equal((await discoverKaoyan(locations)).config.profilePath, profiles[1]);
  locations.env.KAOYAN_PROFILE = profiles[0];
  assert.equal((await discoverKaoyan(locations)).config.profilePath, profiles[0]);
  locations.env.KAOYAN_PROFILE = path.join(home, "missing");
  assert.deepEqual(await discoverKaoyan(locations), { state: "invalid" });
  delete locations.env.KAOYAN_PROFILE;
  delete locations.env.KAOYAN_SKILLS_REPO;
  assert.deepEqual(await discoverKaoyan(locations), { state: "missing-skills" });
  await writeFile(pointer, "invalid");
  assert.deepEqual(await discoverKaoyan(locations), { state: "invalid" });
});

test("Codex 配置保留注释和其他服务，可重复接入、迁移程序和撤销，拒绝覆盖自定义服务或损坏文件", async (t) => {
  const home = await temp(t);
  const file = path.join(home, "config.toml");
  const old = '# 我的配置\n[mcp_servers.other]\ncommand = "other"\n';
  const command = mcpCommand("C:\\学习 工作台\\workbench.exe", path.join(home, "dist"), home);
  const added = editCodex(old, command, false);
  assert.ok(added.startsWith(old));
  assert.equal(editCodex(added, command, false), added);
  assert.equal(parse(added).mcp_servers.learning_workbench.command, command.command);
  const moved = { ...command, command: "new" };
  const updated = editCodex(added, moved, false);
  assert.equal(parse(updated).mcp_servers.learning_workbench.command, "new");
  assert.equal(editCodex(updated, moved, true).trim(), old.trim());
  for (const conflict of ["[broken", '[mcp_servers.learning_workbench]\ncommand="manual"\n', added.replace("args =", "# 保留\nargs =")]) {
    await writeFile(file, conflict);
    await assert.rejects(updateCodex(file, moved));
    assert.equal(await readFile(file, "utf8"), conflict);
  }
});

test("从桌面一键接入实际 MCP 客户端，取消、只读绑定、重启、跨库隔离和撤销", async (t) => {
  const root = await temp(t);
  const userDataDir = path.join(root, "应用数据");
  const dataDir = path.join(root, "学习 资料");
  const other = path.join(root, "另一个库");
  const codex = path.join(root, "Codex");
  for (const dir of [userDataDir, dataDir, other, codex]) await mkdir(dir);
  const configFile = path.join(codex, "config.toml");
  const original = '# 用户的配置\n[mcp_servers.other]\ncommand = "keep"\n';
  await writeFile(configFile, original);
  await writeFile(path.join(userDataDir, "desktop-settings.json"), JSON.stringify({ dataDir }));
  const { profilePath } = await seedKaoyanWorkspace(path.join(root, "个人题库"));
  const profileBefore = await readFile(profilePath);
  const options = { userDataDir, env: {
    CODEX_HOME: codex, KAOYAN_PROFILE: profilePath, KAOYAN_SKILLS_REPO: resolveKaoyanRepo(),
  } };
  let session = await launchDesktopSession(options);
  const client = new Client({ name: "workbench-integration", version: "1.0.0" });
  try {
    const { page, app } = session;
    await page.locator("nav.side").waitFor();
    await page.evaluate(() => { window.location.hash = "#/settings"; });
    const card = page.locator("[data-quick-setup]");
    const button = (name) => card.getByRole("button", { name, exact: true });
    await card.waitFor();
    assert.equal(await page.getByRole("button", { name: "选择 Python" }).count(), 0);
    assert.equal(await page.locator(".settings-sheet .primary").count(), 1);
    assert.equal(await page.locator("[data-dir-details]").evaluate((el) => el.open), false);
    assert.equal(await page.locator(".backup-more").evaluate((el) => el.open), false);
    if (process.env.WORKBENCH_SHOT_DIR) {
      await page.setViewportSize({ width: 1200, height: 920 });
      await page.screenshot({ animations: "disabled", path: path.join(process.env.WORKBENCH_SHOT_DIR, "setup-initial.png") });
    }
    await app.evaluate(({ dialog }) => { dialog.showMessageBox = async () => ({ response: 1 }); });
    await button("一键配置").click();
    await card.getByText(/已跳过考研连接/).waitFor();
    await card.getByText(/已有可用备份/).waitFor();
    await assert.rejects(readFile(path.join(dataDir, "kaoyan-config.json")), { code: "ENOENT" });
    await assert.rejects(readFile(path.join(userDataDir, "agent-access.json")), { code: "ENOENT" });
    await card.getByRole("button", { name: /连接 Agent/ }).click();
    await button("一键接入 Codex").click();
    await card.getByText(/已写入 Codex 配置/).waitFor();
    const config = parse(await readFile(configFile, "utf8")).mcp_servers;
    assert.equal(config.other.command, "keep");
    const launch = config.learning_workbench;
    assert.equal(launch.env.ELECTRON_RUN_AS_NODE, "1");
    assert.equal(path.basename(launch.args[0]), "mcp.cjs");
    await button("启用并复制 MCP 配置").click();
    await card.getByText(/已复制本机 MCP 配置/).waitFor();
    const copied = await app.evaluate(async ({ clipboard }) => JSON.parse(await clipboard.readText()));
    assert.deepEqual(copied.mcpServers.learning_workbench, JSON.parse(JSON.stringify(launch)));
    await button("复制配置指令").click();
    await card.getByText(/已复制。把这段话/).waitFor();
    assert.match(await app.evaluate(({ clipboard }) => clipboard.readText()), /workbench_setup/);
    await client.connect(new StdioClientTransport(launch));
    assert.deepEqual((await client.listTools()).tools.map((tool) => tool.name).sort(), [
      "workbench_diagnostics", "workbench_setup", "workbench_status", "workbench_study_summary",
    ]);
    const call = (name, args = {}) => client.callTool({ name, arguments: args });
    assert.equal((await call("workbench_setup", { pythonPath: "bad" })).isError, true);
    assert.equal((await call("workbench_status")).structuredContent.kaoyan, "unconfigured");
    assert.equal((await call("workbench_setup", { profilePath })).isError, true);
    const suggestion = { profilePath, skillsRoot: resolveKaoyanRepo() };
    const declined = await call("workbench_setup", suggestion);
    assert.equal(declined.structuredContent.kaoyan, "cancelled");
    await assert.rejects(readFile(path.join(dataDir, "kaoyan-config.json")), { code: "ENOENT" });
    await app.evaluate(({ dialog }) => {
      dialog.showMessageBox = async (_win, options) => ({ response: options.detail.includes("个人题库") ? 0 : 1 });
    });
    const result = await call("workbench_setup", suggestion);
    assert.equal(result.structuredContent.kaoyan, "connected", JSON.stringify(result));
    assert.equal(result.structuredContent.backup, "ready");
    await page.locator("[data-ky-verify]").waitFor();
    const status = () => page.evaluate(async () => (await fetch("/api/kaoyan/status")).json());
    const previous = await status();
    assert.equal(previous.binding.writable, false);
    assert.equal((await call("workbench_setup")).structuredContent.kaoyan, "existing");
    assert.equal((await status()).binding.id, previous.binding.id);
    assert.deepEqual(await readFile(profilePath), profileBefore);
    assert.equal((await readdir(path.join(userDataDir, "backups"))).length, 1);
    const summary = await call("workbench_study_summary");
    assert.ok(summary.structuredContent.counts.vocab > 0);
    const diagnostics = await call("workbench_diagnostics");
    assert.ok(Array.isArray(diagnostics.structuredContent.records));
    assert.doesNotMatch(JSON.stringify([result, summary, diagnostics]), /个人题库|应用数据|学习 资料|profile\.json|secret/);
    if (process.env.WORKBENCH_SHOT_DIR) {
      for (const [width, theme] of [[1200, "light"], [1200, "dark"], [560, "light"]]) {
        await page.setViewportSize({ width, height: 920 });
        await page.emulateMedia({ colorScheme: theme, reducedMotion: "reduce" });
        await page.locator("html[data-theme=" + theme + "]").waitFor();
        assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth));
        await page.screenshot({ animations: "disabled", path: path.join(process.env.WORKBENCH_SHOT_DIR, "setup-" + width + "-" + theme + ".png") });
      }
    }
    await session.close();
    assert.equal((await call("workbench_status")).isError, true);
    session = await launchDesktopSession(options);
    await session.page.locator("nav.side").waitFor();
    assert.equal((await call("workbench_status")).structuredContent.kaoyan, "configured");
    await session.app.evaluate(({ dialog }, next) => {
      dialog.showOpenDialog = async () => ({ canceled: false, filePaths: [next] });
    }, other);
    const navigation = session.page.waitForEvent("load");
    await session.page.evaluate(() => window.workbenchDesktop.pickDataDir());
    await navigation;
    assert.equal((await call("workbench_status")).isError, true);
    await session.page.evaluate(() => window.workbenchDesktop.agentAccess("disable"));
    assert.equal((await readFile(configFile, "utf8")).trim(), original.trim());
    assert.equal((await call("workbench_status")).isError, true);
  } finally {
    await client.close();
    await session.close();
  }
});
