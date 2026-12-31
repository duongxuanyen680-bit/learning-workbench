import { KAOYAN_PENDING_FILE } from "@workbench/local-runtime/data-files";
import type { KaoyanActionId, KaoyanConfig } from "@workbench/desktop-contract";
import { createHash, randomUUID } from "node:crypto";
import { readFile, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { mapCliFailure, runKaoyanAction, subjectForAction, type CliInvocation } from "./kaoyan-actions";
import type { KaoyanBridge, KaoyanBridgeResult } from "./kaoyan-bridge";

type Snapshot = Extract<KaoyanBridgeResult, { state: "ok" }>;
type Check = { action: KaoyanActionId; body: Record<string, unknown> };
type Pending = {
  requestId: string;
  fingerprint: string;
  inputHash: string;
  check: Check;
  counts?: number[];
};
type Result = { status: number; body: unknown };

function failure(status: number, code: string, message: string, requestId?: string, cli?: CliInvocation): Result {
  return { status, body: { error: { code, message }, outcome: code === "UNCERTAIN" ? "uncertain" :
    status === 409 ? "conflict" : "failed", requestId, cli } };
}

function confirmed(record: Pending, snapshot: Snapshot): boolean {
  const proof = snapshot.evidence;
  if (!proof?.matched || record.fingerprint !== snapshot.workspace.fingerprint ||
      record.inputHash === snapshot.inspect.input_hash) return false;
  if (record.check.action !== "vocab-grade") return true;
  // 只核对计次，评分与排程仍完全交给官方脚本。
  const records = record.check.body.records as { phase?: string }[];
  return records.every(({ phase }, i) => typeof record.counts?.[i] === "number" &&
    proof.counts?.[i] === record.counts[i] + (phase === "repair" ? 0 : 1));
}

function stale(): Result {
  return failure(409, "STALE_WORKSPACE", "工作区或路径已变化，请刷新并重新核对目标");
}

function uncertain(id: string, cli?: CliInvocation): Result {
  return failure(409, "UNCERTAIN", "结果待核对，已暂停写回。到设置里点「核对原题库」，操作编号 " + id, id, cli);
}

function bridgeFailure(result: Exclude<KaoyanBridgeResult, Snapshot>): Result {
  return failure(400, result.state === "python-missing" ? "PYTHON_MISSING" : "BAD_REQUEST", result.message);
}

function hash(value: unknown): string {
  return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

/** 生命周期与当前配置一致。只在 KaoyanService 串行队列中使用。 */
export class KaoyanWriteback {
  private readonly session = randomUUID();
  private verified = "";
  private completed = new Map<string, string>();

  constructor(private readonly dataDir: string) {}

  private id(snapshot: Snapshot): string {
    return hash([this.session, snapshot.workspace.fingerprint]);
  }

  private get file(): string {
    return join(this.dataDir, KAOYAN_PENDING_FILE);
  }

  private async pending(): Promise<Pending | null> {
    try {
      const record = JSON.parse(await readFile(this.file, "utf8")) as Pending;
      if (!record?.requestId || !record.check?.action || !record.fingerprint) throw new Error("待核对记录损坏");
      return record;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw error;
    }
  }

  async binding(snapshot: Snapshot) {
    const id = this.id(snapshot);
    const pending = await this.pending().catch(() => ({ requestId: "无法读取待核对记录，请检查工作台数据目录" }));
    return { ...snapshot.workspace, id, writable: this.verified === id && !pending, pending: pending?.requestId };
  }

  async model(snapshot: Snapshot) {
    return { ...snapshot.model as object, binding: await this.binding(snapshot) };
  }

  async verify(bridge: KaoyanBridge, config: KaoyanConfig, id: string, backup: string): Promise<Result> {
    if (!backup.trim()) return failure(400, "BAD_REQUEST", "选择一份题库备份里的 profile.json");
    const result = await bridge.request("inspect", config, { backup });
    if (result.state !== "ok") return bridgeFailure(result);
    if (id !== this.id(result)) return stale();
    if (await this.pending()) return failure(409, "PENDING", "有待核对的写回，先到设置里核对原题库");
    this.verified = id;
    return { status: 200, body: { ok: true } };
  }

  /** 仅回读，不重放。即使重启了应用也必须在原工作区找到目标结果。 */
  async reconcile(bridge: KaoyanBridge, config: KaoyanConfig, id: string, requestId: string): Promise<Result> {
    const pending = await this.pending();
    if (!pending || pending.requestId !== requestId) return stale();
    const current = await bridge.request("inspect", config);
    if (current.state !== "ok") return bridgeFailure(current);
    if (id !== this.id(current) || current.workspace.fingerprint !== pending.fingerprint) return stale();
    const result = await bridge.request("refresh", config, { check: pending.check });
    if (result.state !== "ok" || this.id(result) !== id || !confirmed(pending, result)) return uncertain(requestId);
    await unlink(this.file);
    this.completed.set(requestId, hash(pending.check));
    return { status: 200, body: { ok: true, requestId, outcome: "already_processed", model: await this.model(result) } };
  }

  async execute(
    bridge: KaoyanBridge, config: KaoyanConfig, parsed: Check, timeoutMs?: number,
  ): Promise<Result> {
    const { action } = parsed;
    const { operation, ...body } = parsed.body;
    const op = operation as Record<string, unknown> | undefined;
    const current = await bridge.request("inspect", config);
    if (current.state !== "ok") return bridgeFailure(current);
    const subject = subjectForAction(action);
    if (subject && !current.inspect.enabled_subjects.includes(subject)) {
      return failure(403, "SUBJECT_DISABLED", "科目 " + subject + " 未在 profile.json 的 enabled_subjects 中启用");
    }
    const id = this.id(current);
    if (!op || op.workspaceId !== id || typeof op.requestId !== "string" ||
        !/^[a-zA-Z0-9_-]{1,100}$/.test(op.requestId)) return stale();
    const requestId = op.requestId;
    const pending = await this.pending();
    if (pending) return uncertain(pending.requestId);
    if (id !== this.verified) return failure(403, "READ_ONLY", "当前只读，先到设置里核验题库备份");
    if (op.asOf !== current.inspect.as_of) return failure(409, "DATE_CHANGED", "业务日期已变化，请刷新并重新确认");
    if (action === "weekly-build") body.now ??= current.inspect.as_of;
    const check = { action, body };
    const before = await bridge.request("model", config, { check });
    if (before.state !== "ok") return bridgeFailure(before);
    if (this.id(before) !== id || !before.evidence) return stale();
    if (op.asOf !== before.inspect.as_of) return failure(409, "DATE_CHANGED", "业务日期已变化，请刷新并重新确认");
    const seen = this.completed.get(requestId);
    if (seen && (seen !== hash(check) || !before.evidence.matched)) {
      return failure(409, "REQUEST_CONFLICT", "该操作编号已使用，请核对原记录");
    }
    if (seen || (before.evidence.matched && ["weekly-build", "reading-redo", "vocab-grade", "vocab-upsert"].includes(action))) {
      return { status: 200, body: { ok: true, action, requestId, outcome: "already_processed", model: await this.model(before) } };
    }
    if (op.inputHash !== before.inspect.input_hash) {
      if (before.evidence.missing) return failure(409, "RECORD_COUNT", "目标记录数量应为 1，请刷新并重新选择");
      return failure(409, "VERSION_CONFLICT", action === "major-feedback"
        ? "答案版本已变化或题库已更新，刷新后重新确认" : "题库已更新，刷新后重新确认");
    }
    // 先落盘再启动 CLI。未能完成核对时保留原请求，禁止再次执行。
    const record: Pending = {
      requestId, check, fingerprint: before.workspace.fingerprint,
      inputHash: before.inspect.input_hash, counts: before.evidence.counts,
    };
    let started = false;
    try {
      const cli = await runKaoyanAction(check, config, before.workspace, {
        pythonBin: bridge.pythonOverride, timeoutMs,
        beforeLaunch: async () => {
          await writeFile(this.file, JSON.stringify(record), { flag: "wx", mode: 0o600, flush: true });
          started = true;
        },
      });
      if ("missing" in cli) {
        await unlink(this.file);
        return failure(400, "PYTHON_MISSING", cli.missing, requestId);
      }
      const after = await bridge.request("refresh", config, { check });
      if (cli.timedOut || cli.exitCode < 0 || after.state !== "ok" || this.id(after) !== id ||
          after.inspect.as_of !== op.asOf || !after.evidence) return uncertain(requestId, cli);
      const changed = after.inspect.input_hash !== before.inspect.input_hash;
      if (cli.exitCode !== 0) {
        const mapped = mapCliFailure(cli);
        if (changed || (mapped.code === "CLI_REJECTED" && /Traceback|Error:|中断|未完成/.test(cli.stderr))) {
          return uncertain(requestId, cli);
        }
        await unlink(this.file);
        return failure(mapped.status, mapped.code, mapped.message, requestId, cli);
      }
      if (!after.evidence.matched || (!before.evidence.matched && !confirmed(record, after))) return uncertain(requestId, cli);
      const outcome = before.evidence.matched ? "already_processed" : "written";
      this.completed.set(requestId, hash(check));
      await unlink(this.file);
      return { status: 200, body: { ok: true, action, requestId, outcome, cli, model: await this.model(after) } };
    } catch (error) {
      if (!started) return failure(500, "PREPARE_FAILED", "未启动写回：" + String(error), requestId);
      return uncertain(requestId);
    }
  }
}
