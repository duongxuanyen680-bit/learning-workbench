import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { resolveKaoyanRepo, resolvePythonBin } from "../../scripts/desktop-session.mjs";
import { createPythonAuditWrapper } from "../../scripts/test-helpers.mjs";

export const KAOYAN_REPO = resolveKaoyanRepo();
export const DASHBOARD_SCRIPTS = path.join(KAOYAN_REPO, "skills", "kaoyan-dashboard", "scripts");
export const BRIDGE_PY = path.resolve(import.meta.dirname, "../../rust/desktop/python/kaoyan-bridge.py");
export const PYTHON_BIN = resolvePythonBin();
export const PY_ENV = { PYTHONDONTWRITEBYTECODE: "1", PYTHONUTF8: "1" };

/** 七个写回动作。 */
export const ACTIONS = ["vocab-grade", "vocab-upsert", "major-feedback", "reading-redo", "politics-upsert", "math-manifest", "weekly-build"];
export const SUBJECTS = ["math", "vocab", "reading", "writing", "politics", "major"];
/** 种子数据的日期都以这一天为今天。 */
export const TEST_DATE = "2026-12-25";
export const CLOCK_ENV = { WORKBENCH_ALLOW_TEST_CLOCK: "1", WORKBENCH_TEST_DATE: TEST_DATE };

function python(args, options) {
  return execFileSync(PYTHON_BIN, ["-B", ...args], { encoding: "utf8", env: { ...process.env, ...PY_ENV }, ...options });
}

/** 真实的解释器路径。命令名可能指向按目录切换版本的转发程序。 */
export const REAL_PYTHON_EXE = python(["-c", "import sys; print(sys.executable)"]).trim();

/** 直接运行看板命令行，得到应与界面和接口一致的结果。 */
export function cliInspect(profilePath, now = TEST_DATE) {
  return JSON.parse(python([path.join(DASHBOARD_SCRIPTS, "dashboard.py"), "inspect", "--config", profilePath, "--now", now, "--format", "json"]));
}

/**
 * 用看板自带的种子数据建一个完整的考研工作区，enabled 是启用的科目。
 * 种子留了一次中断的评分，写回会先拒绝，默认清掉；keepInterrupted 为 true 时保留。
 */
export async function seedKaoyanWorkspace(workspace, { enabled = SUBJECTS, keepInterrupted = false } = {}) {
  await mkdir(workspace, { recursive: true });
  python([
    "-c",
    [
      "import sys, json",
      "sys.path.insert(0, sys.argv[1])",
      "import test_dashboard as t",
      "from pathlib import Path",
      "ws = Path(sys.argv[2])",
      "t.seed_full_workspace(ws)",
      "def edit(file, change):",
      "    data = json.loads(file.read_text(encoding='utf-8'))",
      "    change(data)",
      "    file.write_text(json.dumps(data, ensure_ascii=False, indent=2) + '\\n', encoding='utf-8')",
      "edit(ws / 'profile.json', lambda d: d.update(enabled_subjects=json.loads(sys.argv[3])))",
      // 种子的背诵库没有 batches，写回命令要求它存在。
      "edit(ws / 'data' / 'major' / 'recite-store.json', lambda d: d.setdefault('batches', {}))",
    ].join("\n"),
    DASHBOARD_SCRIPTS, workspace, JSON.stringify(enabled),
  ]);
  if (!keepInterrupted) await rm(path.join(workspace, "data", "vocab", ".grade-pending"), { recursive: true, force: true });
  return { workspace, profilePath: path.join(workspace, "profile.json") };
}

/** 停用政治的只读工作区。停用目录里有一个不该被读到的文件。 */
export async function seedWithoutPolitics(baseDir) {
  const fixture = await seedKaoyanWorkspace(path.join(baseDir, "kaoyan-ws"), {
    enabled: SUBJECTS.filter((subject) => subject !== "politics"),
    keepInterrupted: true,
  });
  const disabledDir = path.join(fixture.workspace, "data", "politics");
  await mkdir(disabledDir, { recursive: true });
  await writeFile(path.join(disabledDir, "SENTINEL_DISABLED.txt"), "disabled subject sentinel\n", "utf8");
  return { ...fixture, disabledDir };
}

/** 复制一份干净的技能库。 */
export async function copySkills(dest) {
  await cp(KAOYAN_REPO, dest, { recursive: true });
  for (const hit of await findPycache(dest)) await rm(hit, { recursive: true, force: true });
  assert.deepEqual(await findPycache(dest), []);
  return dest;
}

/** 让桌面以 dataDir 为数据目录启动，不出现首次选择。 */
export async function prepareUserData(userDataDir, dataDir = userDataDir) {
  await mkdir(userDataDir, { recursive: true });
  await mkdir(dataDir, { recursive: true });
  await writeFile(path.join(userDataDir, "desktop-settings.json"), JSON.stringify({ dataDir }, null, 2) + "\n", "utf8");
  return userDataDir;
}

/** 让 dataDir 里的资料绑定考研工作区。 */
export function bindKaoyan(dataDir, { profilePath, skillsRoot = KAOYAN_REPO }) {
  return writeFile(path.join(dataDir, "kaoyan-config.json"), JSON.stringify({ profilePath, skillsRoot }, null, 2), "utf8");
}

/** 让桌面用记录访问的 Python 启动，时钟固定在 TEST_DATE。日志位置由 extra 指定。 */
export async function auditedPythonEnv(dir, extra) {
  const { pythonBin, siteDir } = await createPythonAuditWrapper(dir, REAL_PYTHON_EXE, { audit: true });
  const env = { WORKBENCH_KAOYAN_PYTHON: pythonBin, ...CLOCK_ENV, ...PY_ENV, ...extra };
  if (siteDir !== null) env.PYTHONPATH = [siteDir, process.env.PYTHONPATH].filter(Boolean).join(path.delimiter);
  return env;
}

function sortDeep(value) {
  if (Array.isArray(value)) return value.map(sortDeep);
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, sortDeep(value[key])]));
}

/** 一道数学错题的写回清单，哈希按看板的规则算好。before 是写入前应有的内容。 */
export function mathManifest(stable, { title = "新题", before = null, mastery = "C｜被动理解" } = {}) {
  const manifest = {
    protocol: "kaoyan-math-write-manifest-v3",
    batch_id: "batch-" + stable,
    operations: [
      {
        kind: "row",
        stable_key: stable,
        before,
        expected: {
          properties: {
            题目: title,
            题号: "3",
            题目标识: stable,
            卷种: "数学二",
            模块: "高等数学",
            章节: "极限",
            错误类型: "计算错误",
            掌握等级: mastery,
            "date:首次复盘:start": TEST_DATE,
            "date:最近复盘:start": TEST_DATE,
            复盘次数: 1,
          },
          body: `### 作答记录｜${TEST_DATE}\n测试`,
        },
      },
    ],
  };
  manifest.manifest_hash = createHash("sha256").update(JSON.stringify(sortDeep(manifest))).digest("hex");
  return manifest;
}

export async function findPycache(dir) {
  const entries = await readdir(dir, { recursive: true, withFileTypes: true });
  return entries
    .filter((entry) => entry.name === "__pycache__" || entry.name.endsWith(".pyc"))
    .map((entry) => path.join(entry.parentPath, entry.name));
}

export function pidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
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
