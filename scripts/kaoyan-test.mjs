import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { resolveKaoyanRepo, resolvePythonBin } from "./desktop-session.mjs";

/** 用看板自带的种子数据建一个完整的考研工作区。 */
export async function seedKaoyanWorkspace(workspace) {
  await mkdir(workspace, { recursive: true });
  execFileSync(resolvePythonBin(), [
    "-B", "-c",
    "import sys; sys.path.insert(0, sys.argv[1]); import test_dashboard as t; from pathlib import Path; t.seed_full_workspace(Path(sys.argv[2]))",
    path.join(resolveKaoyanRepo(), "skills", "kaoyan-dashboard", "scripts"), workspace,
  ], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" } });
  // 种子留了一次中断的评分，写回会先拒绝，这里从正常状态开始。
  await rm(path.join(workspace, "data", "vocab", ".grade-pending"), { recursive: true, force: true });
  return { workspace, profilePath: path.join(workspace, "profile.json") };
}

export async function verifyFixture(page, workspace) {
  const backup = await mkdtemp(path.join(path.dirname(workspace), "recovered-"));
  await cp(workspace, backup, { recursive: true });
  const result = await page.evaluate(async (profile) => {
    const model = await (await fetch("/api/kaoyan/model")).json();
    const response = await fetch("/api/kaoyan/verify-backup", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ workspaceId: model.binding.id, backup: profile }),
    });
    return response.json();
  }, path.join(backup, "profile.json"));
  assert.equal(result.ok, true, JSON.stringify(result));
}

/** 用接口核验副本后，题库会先渲染首页缓存的只读状态。提示消失时标签栏会移动。 */
export async function openWritableVocabTab(page) {
  await page.evaluate(() => { window.location.hash = "#/skills"; });
  const tab = page.locator('[data-ky-tabs] [data-ky-subject="vocab"]');
  await tab.waitFor({ timeout: 15000 });
  await page.locator("[data-ky-read-only]").waitFor({ state: "detached", timeout: 15000 });
  await tab.click();
  await page.locator('[data-ky-tabs] [data-ky-subject="vocab"][aria-selected="true"]').waitFor({ timeout: 15000 });
}

export async function boundBody(page, body) {
  const model = await page.evaluate(async () => (await fetch("/api/kaoyan/model")).json());
  return { ...body, operation: {
    requestId: crypto.randomUUID(), workspaceId: model.binding.id,
    inputHash: model.input_hash, asOf: model.as_of,
  } };
}
