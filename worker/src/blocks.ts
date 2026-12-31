import { MAX_BLOCK_DIFF_BYTES, REFUSALS, parseBlockDiff, type UserData } from "@workbench/domain";
import { jsonError, listQuery, notFound, parsePathId, readJson } from "./http";

/** 本机整页原子保存的请求上限。 */
const MAX_ATOMIC_DIFF_BYTES = 40_000_000;

function versionRolledBack(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /constraint failed/i.test(message);
}

export async function routeBlocks(request: Request, url: URL, data: UserData, local = false): Promise<Response | null> {
  const match = url.pathname.match(/^\/api\/pages\/([^/]+)\/blocks$/);
  if (!match) {
    return null;
  }
  const pageId = parsePathId(match[1] ?? "");
  if (request.method === "GET") {
    const page = await data.listPageBlocks(pageId, listQuery(url));
    if (!page) {
      return notFound();
    }
    return Response.json({ blocks: page.items, nextCursor: page.nextCursor });
  }
  if (request.method === "PUT") {
    const atomic = local && request.headers.get("x-workbench-atomic") === "1";
    const body = await readJson(request, {
      limit: atomic ? MAX_ATOMIC_DIFF_BYTES : MAX_BLOCK_DIFF_BYTES,
      tooLarge: REFUSALS.blockDiffTooLarge,
      invalid: "Block diff must be JSON",
    });
    const diff = parseBlockDiff(body, atomic);
    try {
      const written = await data.applyBlockDiff(pageId, diff);
      if (!written) {
        return notFound();
      }
      return Response.json({ blocks: written });
    } catch (error) {
      if (versionRolledBack(error)) {
        return jsonError(409, "CONFLICT", "Block version conflict");
      }
      throw error;
    }
  }
  return null;
}
