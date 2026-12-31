import type { KaoyanActionId } from "@workbench/desktop-contract";
import { ApiError, load, path } from "./http";
import {
  numOrZero, readBinding, readKaoyanModel, readStatus, rec, str,
  type KaoyanBinding, type KaoyanModel, type KaoyanStatus,
} from "./kaoyan-model";
import { record } from "./read";

export type KaoyanLoad =
  | { kind: "ready"; model: KaoyanModel }
  | { kind: "unconfigured" }
  | { kind: "python-missing"; message: string }
  | { kind: "error"; message: string };

function failureMessage(error: unknown, what: string): string {
  if (!(error instanceof ApiError)) return what + "响应无法识别";
  return error.status === 0 ? "无法连接考研只读接口" : "读取" + what + "失败（HTTP " + String(error.status) + "）";
}

export async function fetchKaoyanStatus(): Promise<KaoyanStatus> {
  try {
    return readStatus(await load("/api/kaoyan/status", record));
  } catch (error) {
    return { state: "error", message: failureMessage(error, "考研状态") };
  }
}

function readLoad(body: Record<string, unknown>): KaoyanLoad {
  if (body.state === "unconfigured") return { kind: "unconfigured" };
  if (body.state === "python-missing") return { kind: "python-missing", message: str(body.message) };
  if (body.state === "error") return { kind: "error", message: str(body.message) };
  if (body.enabled_subjects === undefined) return { kind: "error", message: "考研题库响应无法识别" };
  return { kind: "ready", model: readKaoyanModel(body) };
}

export async function fetchKaoyanModel(refresh = false): Promise<KaoyanLoad> {
  try {
    return readLoad(await (refresh ? load("/api/kaoyan/refresh", record, { method: "POST" }) : load("/api/kaoyan/model", record)));
  } catch (error) {
    return { kind: "error", message: failureMessage(error, "考研题库") };
  }
}

/** 台账没变时返回 unchanged；连接状态变了仍会重读。 */
export async function refreshKaoyanModelIfChanged(model: KaoyanModel): Promise<KaoyanLoad | { kind: "unchanged" }> {
  try {
    const body = await load("/api/kaoyan/refresh", record, { method: "POST", json: { knownHash: model.input_hash } });
    if (body.unchanged !== true) return readLoad(body);
    const binding = readBinding(body.binding);
    const same = binding.id === model.binding.id && binding.writable === model.binding.writable && binding.pending === model.binding.pending;
    return same ? { kind: "unchanged" } : fetchKaoyanModel();
  } catch (error) {
    return { kind: "error", message: failureMessage(error, "考研题库") };
  }
}

export type VocabResult = "mastered" | "uncertain" | "missed";

type KaoyanActionBody = {
  "vocab-grade": {
    records: {
      word: string;
      result: VocabResult;
      session_id: string;
      phase: string;
      quiz_type: string;
      answer: string;
      expected: string;
      error_type: string;
    }[];
  };
  "vocab-upsert": { records: { word: string; meaning: string; pos: string; source: string }[] };
  "major-feedback": {
    date: string;
    batch_id: string;
    plan_id?: string;
    entries: { id: string; rating: string; complete: boolean; expected_version: number; issue: string; raw: string }[];
  };
  "reading-redo": {
    exam?: string;
    year: string;
    module: string;
    unit: string;
    variant: string;
    item: number;
    status: string;
  };
  "politics-upsert": { records: Record<string, unknown>[] };
  "math-manifest": { manifest: unknown };
  "weekly-build": { now?: string };
};

type KaoyanCli = { exitCode: number; stdout: string; stderr: string };

type KaoyanActionResult =
  | { ok: true; model: KaoyanModel; already: boolean }
  | { ok: false; status: number; code: string; message: string; cli: KaoyanCli | null };

function readCli(value: unknown): KaoyanCli | null {
  if (typeof value !== "object" || value === null) return null;
  const cli = rec(value);
  return { exitCode: numOrZero(cli.exitCode), stdout: str(cli.stdout), stderr: str(cli.stderr) };
}

/** 结果待核对时先停掉写回，看板其余数据不变。 */
export function lockKaoyanModel(model: KaoyanModel): KaoyanModel {
  const full = model.full ?? model;
  return { ...full, binding: { ...full.binding, writable: false } };
}

/** 核对通过返回 null，否则返回原因。没连上服务时抛 ApiError。 */
export async function checkKaoyanWorkspace(binding: KaoyanBinding, backup?: string): Promise<string | null> {
  const url = backup ? "/api/kaoyan/verify-backup" : "/api/kaoyan/reconcile";
  try {
    const { ok } = await load(url, record, {
      method: "POST", json: { workspaceId: binding.id, backup, requestId: binding.pending },
    });
    return ok === true ? null : "核对失败，请检查配置";
  } catch (error) {
    if (error instanceof ApiError && error.status !== 0) return error.message || "核对失败，请检查配置";
    throw error;
  }
}

/** 只有服务明确确认写入或明确拒绝时才算有结果，其余一律按“待核对”处理，不能重复提交。 */
export async function postKaoyanAction<A extends KaoyanActionId>(
  model: KaoyanModel, action: A, body: KaoyanActionBody[A],
): Promise<KaoyanActionResult> {
  const requestId = crypto.randomUUID();
  const operation = { workspaceId: model.binding.id, asOf: model.as_of, inputHash: model.input_hash, requestId };
  try {
    const payload = await load(path`/api/kaoyan/actions/${action}`, record, { method: "POST", json: { ...body, operation } });
    if (payload.ok === true && payload.action === action && payload.requestId === requestId &&
        rec(rec(payload.model).binding).id === model.binding.id &&
        (payload.outcome === "written" || payload.outcome === "already_processed")) {
      return { ok: true, model: readKaoyanModel(payload.model), already: payload.outcome === "already_processed" };
    }
  } catch (error) {
    if (error instanceof ApiError && error.message) {
      return { ok: false, status: error.status, code: error.code, message: error.message, cli: readCli(error.body.cli) };
    }
  }
  return {
    ok: false, status: 0, code: "UNCERTAIN", cli: null,
    message: "结果待核对，不要重复提交。到设置里点「核对原题库」，操作编号 " + requestId,
  };
}
