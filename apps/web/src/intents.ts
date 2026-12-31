import { ApiError } from "./api/http";

/** 新建类操作的幂等键。同一操作失败后重试沿用原来的键，连点或重试都只会建出一份。 */
const intents = new Map<string, { key: string; inflight: boolean }>();

/** 取这个操作的幂等键。上一次还没结束时返回 null。 */
export function claimIntent(id: string): string | null {
  const existing = intents.get(id);
  if (existing?.inflight) return null;
  const key = existing?.key ?? crypto.randomUUID();
  intents.set(id, { key, inflight: true });
  return key;
}

export function finishIntent(id: string): void {
  intents.delete(id);
}

/** 服务明确拒绝时什么都没建，下次换新键；其余失败可能已经建好，重试要沿用原键。 */
export function failIntent(id: string, error: unknown): void {
  const existing = intents.get(id);
  if (error instanceof ApiError && (error.status === 400 || error.status === 404)) intents.delete(id);
  else if (existing) existing.inflight = false;
}
