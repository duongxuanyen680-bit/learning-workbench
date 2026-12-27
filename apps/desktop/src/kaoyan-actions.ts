import { spawn } from "node:child_process";
import { constants } from "node:fs";
import { access, lstat, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import os from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

/**
 * 舱 2 受控写回：6 个动作各自对应一个白名单内的 skill 原生 CLI。
 * Node 只在 os.tmpdir() 下写临时输入文件，用户工作区的 CSV/JSON/MD 只由这些 CLI 修改。
 */

export type KaoyanActionId =
  | "vocab-grade"
  | "major-feedback"
  | "reading-redo"
  | "politics-upsert"
  | "math-manifest"
  | "weekly-build";

type Subject = "vocab" | "major" | "reading" | "politics" | "math";

interface ActionSpec {
  /** 相对 skillsRoot 的脚本路径，白名单唯一来源。 */
  script: string;
  /** null 表示不绑定单科（weekly-build 由 CLI 自己按 profile 的启用科目抽题）。 */
  subject: Subject | null;
}

const ACTIONS: Record<KaoyanActionId, ActionSpec> = {
  "vocab-grade": { script: join("skills", "kaoyan-vocab", "scripts", "review.py"), subject: "vocab" },
  "major-feedback": { script: join("skills", "kaoyan-major-recite", "scripts", "review.py"), subject: "major" },
  "reading-redo": { script: join("skills", "kaoyan-reading", "scripts", "stats.py"), subject: "reading" },
  "politics-upsert": { script: join("skills", "kaoyan-politics", "scripts", "politics.py"), subject: "politics" },
  "math-manifest": { script: join("skills", "kaoyan-math-review", "scripts", "local_store.py"), subject: "math" },
  "weekly-build": { script: join("skills", "kaoyan-weekly-review", "scripts", "weekly_review.py"), subject: null },
};

const ALL_SUBJECTS = ["math", "vocab", "reading", "writing", "politics", "major"];
const VOCAB_FIELDS = ["word", "result", "session_id", "phase", "quiz_type", "answer", "expected", "error_type"];
const READING_EXAMS = ["en1", "en2", "待确认"];
const READING_MODULES = ["阅读", "完型", "新题型", "翻译"];
const READING_STATUSES = ["未重做", "重做已对", "重做仍错"];
const CLI_TIMEOUT_MS = 120_000;

export interface CliInvocation {
  exitCode: number;
  stdout: string;
  stderr: string;
}

export type ParsedAction =
  | { ok: true; action: KaoyanActionId; body: Record<string, unknown> }
  | { ok: false; status: number; code: string; message: string };

export interface ActionOutcome {
  status: number;
  body: unknown;
}

type ReadbackResult =
  | { state: "ok"; model: unknown }
  | { state: "python-missing"; message: string }
  | { state: "error"; message: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isActionId(value: string): value is KaoyanActionId {
  return Object.hasOwn(ACTIONS, value);
}

export function subjectForAction(action: KaoyanActionId): Subject | null {
  return ACTIONS[action].subject;
}

function bad(message: string): ParsedAction {
  return { ok: false, status: 400, code: "BAD_REQUEST", message };
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "";
}

function isIsoDate(value: unknown): value is string {
  return typeof value === "string" && /^\d{4}-\d{2}-\d{2}$/.test(value);
}

/** 边界校验：路径段 -> 动作，请求体 -> 该动作允许的形状。 */
export function parseActionRequest(segment: string, body: unknown): ParsedAction {
  if (!isActionId(segment)) {
    return { ok: false, status: 404, code: "NOT_FOUND", message: "Not Found" };
  }
  if (!isRecord(body)) {
    return bad("请求体必须是 JSON 对象");
  }
  const action = segment;
  switch (action) {
    case "vocab-grade": {
      const records = body.records;
      if (!Array.isArray(records) || records.length === 0) {
        return bad("records 必须是非空数组");
      }
      for (const record of records) {
        if (!isRecord(record) || !nonEmptyString(record.word) || !nonEmptyString(record.result)) {
          return bad("records 每项必须包含字符串 word 与 result");
        }
        for (const [key, value] of Object.entries(record)) {
          if (!VOCAB_FIELDS.includes(key) || typeof value !== "string") {
            return bad("评分记录只允许字段 " + VOCAB_FIELDS.join(", ") + "，且值必须是字符串");
          }
        }
      }
      return { ok: true, action, body };
    }
    case "major-feedback": {
      if (!isIsoDate(body.date)) {
        return bad("date 必须是 YYYY-MM-DD");
      }
      if (!nonEmptyString(body.batch_id)) {
        return bad("batch_id 必须是非空字符串");
      }
      if (body.plan_id !== undefined && !nonEmptyString(body.plan_id)) {
        return bad("plan_id 必须是非空字符串");
      }
      if (!Array.isArray(body.entries) || body.entries.length === 0) {
        return bad("entries 必须是非空数组");
      }
      for (const entry of body.entries) {
        if (!isRecord(entry) || !nonEmptyString(entry.id) || !nonEmptyString(entry.rating)) {
          return bad("entries 每项必须包含字符串 id 与 rating");
        }
      }
      return { ok: true, action, body };
    }
    case "reading-redo": {
      const yearIsNumber = typeof body.year === "number" && Number.isInteger(body.year);
      if (!nonEmptyString(body.year) && !yearIsNumber) {
        return bad("year 必须是非空字符串或整数");
      }
      if (typeof body.status !== "string" || !READING_STATUSES.includes(body.status)) {
        return bad("status 必须是 " + READING_STATUSES.join("、"));
      }
      if (body.exam !== undefined && (typeof body.exam !== "string" || !READING_EXAMS.includes(body.exam))) {
        return bad("exam 必须是 en1、en2 或 待确认");
      }
      if (typeof body.module !== "string" || !READING_MODULES.includes(body.module)) {
        return bad("module 必填，且必须是 " + READING_MODULES.join("、"));
      }
      if (!nonEmptyString(body.unit)) {
        return bad("unit 必填，且必须是非空字符串");
      }
      if (body.variant !== undefined && typeof body.variant !== "string") {
        return bad("variant 必须是字符串");
      }
      if (!(typeof body.item === "number" && Number.isInteger(body.item))) {
        return bad("item 必填，且必须是整数");
      }
      return { ok: true, action, body: { ...body, year: String(body.year) } };
    }
    case "politics-upsert": {
      const records = body.records;
      if (!Array.isArray(records) || records.length === 0 || !records.every(isRecord)) {
        return bad("records 必须是非空对象数组");
      }
      if (records.some((record) => record.confirmed !== true)) {
        return {
          ok: false,
          status: 400,
          code: "NOT_CONFIRMED",
          message: "记录未明确 confirmed=true；不得写入暂定诊断",
        };
      }
      return { ok: true, action, body };
    }
    case "math-manifest": {
      if (!isRecord(body.manifest)) {
        return bad("manifest 必须是 JSON 对象");
      }
      return { ok: true, action, body };
    }
    case "weekly-build": {
      if (body.now !== undefined && !isIsoDate(body.now)) {
        return bad("now 必须是 YYYY-MM-DD");
      }
      return { ok: true, action, body };
    }
    default: {
      const exhaustive: never = action;
      return bad("未知动作：" + String(exhaustive));
    }
  }
}

function jsonLines(records: unknown[]): string {
  return records.map((record) => JSON.stringify(record)).join("\n") + "\n";
}

/**
 * 生成 CLI 参数：第一项是脚本绝对路径，其后是业务参数。
 * files 是本次调用在临时目录里的输入文件路径。
 */
export function buildCliArgv(
  action: KaoyanActionId,
  body: Record<string, unknown>,
  scriptPath: string,
  context: { inputPath: string; profilePath: string; weeklyOutputDir: string },
): { argv: string[]; input: string | null } {
  switch (action) {
    case "vocab-grade":
      return {
        argv: [scriptPath, "grade-batch", "--input", context.inputPath],
        input: jsonLines(body.records as unknown[]),
      };
    case "major-feedback": {
      const request = {
        op: "feedback",
        date: body.date,
        batch_id: body.batch_id,
        ...(typeof body.plan_id === "string" && body.plan_id.trim() !== "" ? { plan_id: body.plan_id.trim() } : {}),
        entries: body.entries,
      };
      return { argv: [scriptPath, "--input", context.inputPath], input: JSON.stringify(request) };
    }
    case "reading-redo": {
      const argv = [scriptPath, "update-redo"];
      if (typeof body.exam === "string") argv.push("--exam", body.exam);
      argv.push("--year", String(body.year));
      if (typeof body.module === "string") argv.push("--module", body.module);
      if (typeof body.unit === "string") argv.push("--unit", body.unit);
      if (typeof body.variant === "string") argv.push("--variant", body.variant);
      if (typeof body.item === "number") argv.push("--item", String(body.item));
      argv.push("--status", String(body.status));
      return { argv, input: null };
    }
    case "politics-upsert":
      return {
        argv: [scriptPath, "upsert", "--input", context.inputPath],
        input: jsonLines(body.records as unknown[]),
      };
    case "math-manifest":
      return { argv: [scriptPath, "--manifest", context.inputPath], input: JSON.stringify(body.manifest) };
    case "weekly-build": {
      const argv = [scriptPath, "build", "--config", context.profilePath, "--output-dir", context.weeklyOutputDir];
      if (typeof body.now === "string") {
        argv.push("--now", body.now);
      } else if (process.env.WORKBENCH_ALLOW_TEST_CLOCK === "1") {
        const testDate = process.env.WORKBENCH_TEST_DATE;
        if (isIsoDate(testDate)) argv.push("--now", testDate);
      }
      return { argv, input: null };
    }
    default: {
      const exhaustive: never = action;
      throw new Error("未知动作：" + String(exhaustive));
    }
  }
}

/** CLI 非 0 退出 -> HTTP 状态与错误码。message 保留 CLI 原文。 */
export function mapCliFailure(result: CliInvocation): { status: number; code: string; message: string } {
  const text = (result.stderr.trim() || result.stdout.trim()) || "CLI 退出码 " + result.exitCode;
  const both = result.stderr + "\n" + result.stdout;
  if (both.includes("答案版本已变化")) return { status: 409, code: "VERSION_CONFLICT", message: text };
  if (/无法获取[^：:\n]*写锁/.test(both) || both.includes("存在未完成或正在执行的评分")) {
    return { status: 409, code: "LOCK_CONFLICT", message: text };
  }
  if (both.includes("目标记录数量应为 1")) return { status: 409, code: "RECORD_COUNT", message: text };
  if (both.includes("confirmed=true")) return { status: 400, code: "NOT_CONFIRMED", message: text };
  if (both.includes("CONFLICT:")) return { status: 409, code: "MANIFEST_CONFLICT", message: text };
  return { status: 409, code: "CLI_REJECTED", message: text };
}

export type PythonLaunch =
  | { ok: true; command: string; prefixArgs: readonly string[] }
  | { ok: false; message: string };

export interface ResolvePythonOptions {
  explicit?: string;
  configuredPath?: string;
  platform?: NodeJS.Platform;
  env?: NodeJS.ProcessEnv;
}

const PROBE_TIMEOUT_MS = 5_000;
const PROBE_CODE = "import sys; assert sys.version_info >= (3, 10)";
const PYTHON_MISSING_HINT = "请安装 Python 3.10+，或在「设置 -> 考研驾驶舱」中指定自定义 Python 路径。";
const pythonLaunchCache = new Map<string, PythonLaunch>();

export function invalidatePythonLaunchCache(): void {
  pythonLaunchCache.clear();
}

const WINDOWS_BATCH_RE = /\.(bat|cmd)$/i;

export async function isExecutableCandidate(filePath: string, platform: NodeJS.Platform): Promise<boolean> {
  if (platform === "win32" && WINDOWS_BATCH_RE.test(filePath)) {
    return false;
  }
  try {
    const info = await stat(filePath);
    if (!info.isFile() || info.size === 0) return false;
    await access(filePath, platform === "win32" ? constants.F_OK : constants.X_OK);
    return true;
  } catch (error) {
    // Windows 10/11 商店版 Python 的 WindowsApps App Execution Alias 调用 stat() 会抛 EACCES，
    // 但 lstat() 为符号链接/重解析点且 access(F_OK) 可通过、直接 spawn 可正常运行；交给 probePython 实跑判定。
    if (platform === "win32" && isRecord(error) && (error.code === "EACCES" || error.code === "EPERM")) {
      try {
        const link = await lstat(filePath);
        if (link.isSymbolicLink() || link.isFile()) {
          await access(filePath, constants.F_OK);
          return true;
        }
      } catch {
        return false;
      }
    }
    return false;
  }
}

export function probePython(
  command: string,
  prefixArgs: readonly string[],
  env: NodeJS.ProcessEnv,
): Promise<boolean> {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(command, [...prefixArgs, "-B", "-c", PROBE_CODE], {
        env: {
          ...env,
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONUTF8: "1",
        },
        stdio: ["ignore", "ignore", "pipe"],
        windowsHide: true,
      });
    } catch {
      resolvePromise(false);
      return;
    }
    let settled = false;
    const finish = (ok: boolean): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise(ok);
    };
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      finish(false);
    }, PROBE_TIMEOUT_MS);
    child.stderr.resume();
    child.once("error", () => finish(false));
    child.once("close", (code, signal) => finish(signal === null && code === 0));
  });
}

async function findCandidatesOnPath(
  name: string,
  platform: NodeJS.Platform,
  env: NodeJS.ProcessEnv,
): Promise<string[]> {
  const dirs = (env.PATH ?? env.Path ?? "").split(delimiter).filter((dir) => dir !== "");
  const extensions = platform === "win32" ? [".exe", ""] : [""];
  const matches: string[] = [];
  const seen = new Set<string>();
  for (const dir of dirs) {
    for (const ext of extensions) {
      const fullPath = join(dir, name + ext);
      if (seen.has(fullPath)) continue;
      seen.add(fullPath);
      if (await isExecutableCandidate(fullPath, platform)) {
        matches.push(fullPath);
      }
    }
  }
  return matches;
}

/**
 * 只读桥与写回 CLI 共用的解释器解析：
 * 优先级：explicit（测试覆盖）> configuredPath（自定义路径）> WORKBENCH_KAOYAN_PYTHON > PATH 真实探活。
 * explicit 与 WORKBENCH_KAOYAN_PYTHON 跳过 -c 探活以兼容测试 audit 包装器。
 * 仅缓存成功结果，避免中途安装 Python 后刷新仍命中失败缓存。
 */
export async function resolvePythonLaunch(input: ResolvePythonOptions = {}): Promise<PythonLaunch> {
  const platform = input.platform ?? process.platform;
  const env = input.env ?? process.env;
  const explicit = input.explicit?.trim() ?? "";
  const configuredPath = input.configuredPath?.trim() ?? "";
  const envBin = env.WORKBENCH_KAOYAN_PYTHON?.trim() ?? "";
  const pathVar = env.PATH ?? env.Path ?? "";
  const cacheKey = JSON.stringify([platform, explicit, configuredPath, envBin, pathVar]);
  const cached = pythonLaunchCache.get(cacheKey);
  if (cached !== undefined) {
    return cached;
  }

  let result: PythonLaunch;
  if (explicit !== "") {
    result = { ok: true, command: explicit, prefixArgs: [] };
  } else if (configuredPath !== "") {
    if (platform === "win32" && WINDOWS_BATCH_RE.test(configuredPath)) {
      result = {
        ok: false,
        message: `Windows 下不支持直接启动 .bat 或 .cmd 包装脚本，请选择真实的 python.exe：${configuredPath}。${PYTHON_MISSING_HINT}`,
      };
    } else {
      const valid =
        (await isExecutableCandidate(configuredPath, platform)) && (await probePython(configuredPath, [], env));
      result = valid
        ? { ok: true, command: configuredPath, prefixArgs: [] }
        : {
            ok: false,
            message: `自定义 Python 路径不可用（需要 Python 3.10+）：${configuredPath}。${PYTHON_MISSING_HINT}`,
          };
    }
  } else if (envBin !== "") {
    result = { ok: true, command: envBin, prefixArgs: [] };
  } else {
    const candidates: readonly { name: string; prefixArgs: readonly string[] }[] =
      platform === "win32"
        ? [
            { name: "python", prefixArgs: [] },
            { name: "py", prefixArgs: ["-3"] },
            { name: "python3", prefixArgs: [] },
          ]
        : [
            { name: "python3", prefixArgs: [] },
            { name: "python", prefixArgs: [] },
          ];
    let found: PythonLaunch | null = null;
    for (const candidate of candidates) {
      const files = await findCandidatesOnPath(candidate.name, platform, env);
      for (const file of files) {
        if (await probePython(file, candidate.prefixArgs, env)) {
          found = { ok: true, command: file, prefixArgs: candidate.prefixArgs };
          break;
        }
      }
      if (found !== null) break;
    }
    result =
      found ?? {
        ok: false,
        message: `未找到可用的 Python 3.10+ 解释器。${PYTHON_MISSING_HINT}`,
      };
  }

  if (result.ok) {
    pythonLaunchCache.set(cacheKey, result);
  }
  return result;
}

type ProfileRead =
  | { ok: true; profile: Record<string, unknown>; enabled: string[] }
  | { ok: false; message: string };

async function readProfile(profilePath: string): Promise<ProfileRead> {
  let parsed: unknown;
  try {
    parsed = JSON.parse((await readFile(profilePath, "utf8")).replace(/^\uFEFF/, ""));
  } catch (error) {
    return { ok: false, message: "无法读取 profile.json：" + String(error) };
  }
  if (!isRecord(parsed)) {
    return { ok: false, message: "profile.json 顶层必须是 JSON 对象" };
  }
  const raw = parsed.enabled_subjects;
  if (raw === undefined || raw === null) {
    return { ok: true, profile: parsed, enabled: [...ALL_SUBJECTS] };
  }
  if (!Array.isArray(raw)) {
    return { ok: false, message: "profile.json 的 enabled_subjects 必须是列表" };
  }
  const enabled = [...new Set(raw.map((item) => String(item).trim()))].filter((item) => ALL_SUBJECTS.includes(item));
  return { ok: true, profile: parsed, enabled };
}

/** 白名单脚本必须真实存在于 skillsRoot 内（解析符号链接后仍在其中）。只检查脚本，不触碰科目数据目录。 */
async function resolveScript(skillsRoot: string, action: KaoyanActionId): Promise<string | null> {
  try {
    const root = await realpath(skillsRoot);
    const script = await realpath(resolve(root, ACTIONS[action].script));
    const rel = relative(root, script);
    if (rel.startsWith("..") || isAbsolute(rel) || rel.split(sep).join("/") !== ACTIONS[action].script.split(sep).join("/")) {
      return null;
    }
    return (await stat(script)).isFile() ? script : null;
  } catch {
    return null;
  }
}

function weeklyOutputDir(profile: Record<string, unknown>, profilePath: string): string {
  const base = dirname(profilePath);
  const paths = isRecord(profile.paths) ? profile.paths : {};
  const raw = paths.weekly_output_dir;
  if (typeof raw !== "string" || raw.trim() === "") {
    return resolve(base, "weekly-reviews");
  }
  const expanded = raw.startsWith("~") ? join(os.homedir(), raw.slice(1)) : raw;
  return isAbsolute(expanded) ? resolve(expanded) : resolve(base, expanded);
}

function runCli(
  launch: { command: string; prefixArgs: readonly string[] },
  argv: string[],
  options: { cwd: string; profilePath: string },
): Promise<CliInvocation | { missing: string }> {
  return new Promise((resolvePromise) => {
    let child;
    try {
      child = spawn(launch.command, [...launch.prefixArgs, "-B", ...argv], {
        cwd: options.cwd,
        env: {
          ...process.env,
          PYTHONDONTWRITEBYTECODE: "1",
          PYTHONUTF8: "1",
          KAOYAN_PROFILE: options.profilePath,
        },
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      const code = isRecord(error) ? error.code : undefined;
      if (code === "ENOENT") {
        resolvePromise({ missing: "未找到 Python 解释器：" + launch.command });
      } else {
        resolvePromise({
          exitCode: -1,
          stdout: "",
          stderr: "无法启动 Python 解释器：" + (error instanceof Error ? error.message : String(error)),
        });
      }
      return;
    }
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => (stdout += chunk));
    child.stderr.on("data", (chunk: string) => (stderr += chunk));
    const timer = setTimeout(() => child.kill("SIGKILL"), CLI_TIMEOUT_MS);
    child.once("error", (error: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      // spawn 失败（如 ENOENT）之后仍会触发 close，这里先摘掉 close 监听，避免重复结算。
      child.removeAllListeners("close");
      if (error.code === "ENOENT") {
        resolvePromise({ missing: "未找到 Python 解释器：" + launch.command });
      } else {
        resolvePromise({ exitCode: -1, stdout, stderr: stderr + String(error.message) });
      }
    });
    child.once("close", (code, signal) => {
      clearTimeout(timer);
      if (signal !== null) {
        stderr += "\nCLI 被信号 " + signal + " 终止（可能超时 " + CLI_TIMEOUT_MS + "ms）";
      }
      resolvePromise({ exitCode: code ?? -1, stdout, stderr });
    });
  });
}

function failure(status: number, code: string, message: string, cli?: CliInvocation): ActionOutcome {
  return { status, body: cli === undefined ? { error: { code, message } } : { error: { code, message }, cli } };
}

/**
 * 执行一个已解析的写回动作：科目门闩 -> 白名单 CLI -> 回读完整模型。
 * 调用方负责把它放进与只读请求相同的串行队列。
 */
export async function runKaoyanAction(
  parsed: { action: KaoyanActionId; body: Record<string, unknown> },
  config: { profilePath: string; skillsRoot: string; pythonPath?: string },
  deps: { pythonBin?: string; readback: () => Promise<ReadbackResult> },
): Promise<ActionOutcome> {
  const { action, body } = parsed;
  const profile = await readProfile(config.profilePath);
  if (!profile.ok) {
    return failure(400, "BAD_REQUEST", profile.message);
  }
  const subject = subjectForAction(action);
  if (subject !== null && !profile.enabled.includes(subject)) {
    return failure(403, "SUBJECT_DISABLED", "科目 " + subject + " 未在 profile.json 的 enabled_subjects 中启用");
  }
  const scriptPath = await resolveScript(config.skillsRoot, action);
  if (scriptPath === null) {
    return failure(400, "BAD_REQUEST", "skillsRoot 中缺少白名单脚本或脚本越出 skillsRoot：" + ACTIONS[action].script);
  }
  const launch = await resolvePythonLaunch({ explicit: deps.pythonBin, configuredPath: config.pythonPath });
  if (!launch.ok) {
    return failure(400, "PYTHON_MISSING", launch.message);
  }
  const tempDir = await mkdtemp(join(os.tmpdir(), "workbench-kaoyan-action-"));
  let cli: CliInvocation;
  try {
    const inputPath = join(tempDir, action === "vocab-grade" || action === "politics-upsert" ? "input.jsonl" : "input.json");
    const built = buildCliArgv(action, body, scriptPath, {
      inputPath,
      profilePath: config.profilePath,
      weeklyOutputDir: weeklyOutputDir(profile.profile, config.profilePath),
    });
    if (built.input !== null) {
      await writeFile(inputPath, built.input, "utf8");
    }
    const result = await runCli(launch, built.argv, { cwd: tempDir, profilePath: config.profilePath });
    if ("missing" in result) {
      return failure(400, "PYTHON_MISSING", result.missing);
    }
    cli = result;
  } finally {
    await rm(tempDir, { recursive: true, force: true });
  }
  if (cli.exitCode !== 0) {
    const mapped = mapCliFailure(cli);
    return failure(mapped.status, mapped.code, mapped.message, cli);
  }
  const readback = await deps.readback();
  if (readback.state === "ok") {
    return { status: 200, body: { ok: true, action, cli, model: readback.model } };
  }
  return {
    status: 500,
    body: {
      error: {
        code: "READBACK_FAILED",
        message: "写回已由 CLI 执行成功，但回读模型失败，数据可能已写入，请手动刷新：" + readback.message,
      },
      cli,
    },
  };
}
