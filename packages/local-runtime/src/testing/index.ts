import { forUser, purgeExpiredPages } from "@workbench/dal";
import { handle, jsonError, mapError, notFound } from "@workbench/worker";
import type { FetchHandler } from "../http-node";
import type { LocalHandlerDeps } from "../prod-handler";
import {
  dangleReviewSubject,
  ensureTestUser,
  resetReviewFixture,
  resolveTestIdentity,
  resolveTestNow,
} from "./identity";
import { buildReviewSeed } from "./review-seed";
import { rawWorkspace } from "./raw-workspace";

function dangleField(payload: unknown, key: string): string | null {
  if (typeof payload !== "object" || payload === null || !(key in payload)) {
    return null;
  }
  const value = Reflect.get(payload, key);
  return typeof value === "string" && value !== "" ? value : null;
}

/** 测试用处理器：按请求头切换用户和时钟，并提供查看原始行的接口。不得被产品代码引用。 */
export function createTestHandler(deps: LocalHandlerDeps): FetchHandler {
  return async (request: Request): Promise<Response> => {
    try {
      const pathname = new URL(request.url).pathname;
      const now = resolveTestNow(request);
      if (pathname === "/__scheduled") {
        await purgeExpiredPages(deps.db, deps.objects, now);
        return new Response("Ran scheduled event", { status: 200 });
      }
      const userId = resolveTestIdentity(request);
      await ensureTestUser(deps.db, userId);
      if (pathname === "/api/x-workbench-test-review-seed" && request.method === "GET") {
        return Response.json(buildReviewSeed());
      }
      if (pathname === "/api/x-workbench-test-review-reset" && request.method === "POST") {
        await resetReviewFixture(deps.db, userId);
        return Response.json({ reset: true });
      }
      if (pathname === "/api/x-workbench-test-review-dangle" && request.method === "POST") {
        const payload: unknown = await request.json();
        const itemId = dangleField(payload, "itemId");
        const subjectId = dangleField(payload, "subjectId");
        if (itemId === null || subjectId === null) {
          return jsonError(400, "VALIDATION_ERROR", "Invalid dangle");
        }
        const ok = await dangleReviewSubject(deps.db, userId, itemId, subjectId);
        return ok ? Response.json({ dangled: true }) : notFound();
      }
      if (pathname === "/api/x-workbench-test-workspace") {
        return Response.json(await rawWorkspace(deps.db, deps.objects, userId));
      }
      return await handle(
        request,
        deps.assets,
        userId,
        forUser(deps.db, userId, deps.objects, () => now),
        deps.objects,
        { localAtomic: true },
      );
    } catch (error) {
      return mapError(error);
    }
  };
}
