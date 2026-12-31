import { useRef, useState } from "react";
import { ApiError } from "./http";

/** 新建类操作的幂等键。同一操作失败后重试沿用原来的键，连点或重试都只会建出一份。 */
const intents = new Map<string, { key: string; inflight: boolean }>();

class IntentBusy extends Error {}

/** 执行一次新建类操作。同一个 id 的上一次还没结束时不执行，直接失败。 */
export async function createOnce<T>(id: string, create: (idempotencyKey: string) => Promise<T>): Promise<T> {
  const existing = intents.get(id);
  if (existing?.inflight) {
    throw new IntentBusy();
  }
  const intent = { key: existing?.key ?? crypto.randomUUID(), inflight: true };
  intents.set(id, intent);
  try {
    const created = await create(intent.key);
    intents.delete(id);
    return created;
  } catch (error) {
    // 服务明确拒绝时什么都没建，下次换新键；其余失败可能已经建好，重试要沿用原键。
    if (error instanceof ApiError && (error.status === 400 || error.status === 404)) {
      intents.delete(id);
    }
    intent.inflight = false;
    throw error;
  }
}

/** createOnce 失败时给用户看的话。 */
export function createProblem(error: unknown, failed: string): string {
  return error instanceof IntentBusy ? "上一次还在处理，稍后再试" : failed;
}

/**
 * 新建按钮的状态。上一次还没结束时再点，只报告原因：不发第二次，按钮也保持忙。
 * request 里连同建成之后要做的事一起写，做完才算结束。
 */
export function useCreate() {
  const [busy, setBusy] = useState(false);
  const running = useRef<string | null>(null);

  async function create(
    /** report 收到要给用户看的话，新的一次开始时收到 null。 */
    { id, waiting, failed, report }: { id: string; waiting: string; failed: string; report: (problem: string | null) => void },
    request: (idempotencyKey: string) => Promise<void>,
  ): Promise<void> {
    if (busy || (running.current !== null && running.current !== id)) {
      report(waiting);
      return;
    }
    try {
      await createOnce(id, async (key) => {
        running.current = id;
        setBusy(true);
        report(null);
        try {
          await request(key);
        } finally {
          running.current = null;
          setBusy(false);
        }
      });
    } catch (error) {
      report(createProblem(error, failed));
    }
  }

  return { busy, create };
}
