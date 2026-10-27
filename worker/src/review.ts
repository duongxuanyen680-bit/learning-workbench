import {
  parseAnswer,
  parseLibraryPatch,
  parseReviewCreate,
  parseReviewSubject,
  parseUndo,
  type UserData,
} from "@workbench/domain";
import { jsonError, parsePathId, readJson } from "./http";

function missing(): Response {
  return jsonError(404, "NOT_FOUND", "Not found");
}

export async function routeReview(request: Request, url: URL, data: UserData): Promise<Response | null> {
  const path = url.pathname;
  const method = request.method;
  if (path === "/api/review/logs" || path.startsWith("/api/review/logs/")) {
    if (method === "PATCH" || method === "PUT" || method === "DELETE") {
      return jsonError(405, "APPEND_ONLY", "Review log is append-only");
    }
  }
  if (!path.startsWith("/api/review")) {
    return null;
  }

  if (path === "/api/review/library") {
    if (method === "POST") {
      const library = await data.ensureReviewLibrary();
      return Response.json(library, { status: library.created ? 201 : 200 });
    }
    if (method === "GET") {
      const library = await data.getReviewLibrary();
      return library ? Response.json(library) : missing();
    }
    if (method === "PATCH") {
      const library = await data.patchReviewLibrary(parseLibraryPatch(await readJson(request)));
      return library ? Response.json(library) : missing();
    }
  }

  if (path === "/api/review/items" && method === "POST") {
    const created = await data.createReviewItem(parseReviewCreate(await readJson(request)));
    return created ? Response.json(created, { status: 201 }) : missing();
  }
  if (path === "/api/review/items" && method === "GET") {
    return Response.json({ items: await data.listReviewItems() });
  }

  const answer = path.match(/^\/api\/review\/items\/([^/]+)\/answer$/);
  if (answer && method === "POST") {
    const stored = await data.answerReviewItem(parsePathId(answer[1] ?? ""), parseAnswer(await readJson(request)));
    return stored ? Response.json(stored) : missing();
  }
  const trash = path.match(/^\/api\/review\/items\/([^/]+)\/trash$/);
  if (trash && method === "POST") {
    const stored = await data.trashReviewItem(parsePathId(trash[1] ?? ""));
    return stored ? Response.json(stored) : missing();
  }
  const restore = path.match(/^\/api\/review\/items\/([^/]+)\/restore$/);
  if (restore && method === "POST") {
    const stored = await data.restoreReviewItem(parsePathId(restore[1] ?? ""));
    return stored ? Response.json(stored) : missing();
  }
  const rejoin = path.match(/^\/api\/review\/items\/([^/]+)\/rejoin$/);
  if (rejoin && method === "POST") {
    const stored = await data.rejoinReviewItem(parsePathId(rejoin[1] ?? ""));
    return stored ? Response.json(stored) : missing();
  }
  const item = path.match(/^\/api\/review\/items\/([^/]+)$/);
  if (item && method === "GET") {
    const stored = await data.getReviewItem(parsePathId(item[1] ?? ""));
    return stored ? Response.json(stored) : missing();
  }
  if (item && method === "PATCH") {
    const stored = await data.patchReviewSubject(parsePathId(item[1] ?? ""), parseReviewSubject(await readJson(request)));
    return stored ? Response.json(stored) : missing();
  }
  if (item && method === "DELETE") {
    const removed = await data.purgeReviewItem(parsePathId(item[1] ?? ""));
    return removed ? Response.json({ deleted: true }) : missing();
  }

  if (path === "/api/review/session" && method === "POST") {
    return Response.json({ sessionId: await data.openReviewSession() }, { status: 201 });
  }
  if (path === "/api/review/logs" && method === "GET") {
    return Response.json({ logs: await data.listReviewLogs() });
  }
  if (path === "/api/review/queue" && method === "GET") {
    const queue = await data.reviewQueue();
    return queue ? Response.json(queue) : missing();
  }
  if (path === "/api/review/due" && method === "GET") {
    const due = await data.reviewDue();
    return due ? Response.json({ items: due }) : missing();
  }
  if (path === "/api/review/summary" && method === "GET") {
    const summary = await data.reviewSummary();
    return summary ? Response.json(summary) : missing();
  }
  if (path === "/api/review/undo" && method === "POST") {
    const body = parseUndo(await readJson(request));
    return Response.json({ item: await data.undoReview(body.sessionId, body.logId) });
  }

  return null;
}
