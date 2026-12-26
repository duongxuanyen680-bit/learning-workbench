import {
  MAX_BLOCK_DIFF_BYTES,
  parseBlockDiff,
  type UserData,
} from "@workbench/domain";
import { jsonError, listQuery, missing, parsePathId, readBoundedJson } from "./http";

function versionRolledBack(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /constraint failed/i.test(message);
}

export async function routeBlocks(request: Request, url: URL, data: UserData): Promise<Response | null> {
  const match = url.pathname.match(/^\/api\/pages\/([^/]+)\/blocks$/);
  if (!match) {
    return null;
  }
  const pageId = parsePathId(match[1] ?? "");
  if (request.method === "GET") {
    const page = await data.listPageBlocks(pageId, listQuery(url));
    if (!page) {
      return missing();
    }
    return Response.json({ blocks: page.items, nextCursor: page.nextCursor });
  }
  if (request.method === "PUT") {
    const diff = parseBlockDiff(
      await readBoundedJson(request, MAX_BLOCK_DIFF_BYTES, "Block diff is too large", "Block diff must be JSON"),
    );
    try {
      const written = await data.applyBlockDiff(pageId, diff);
      if (!written) {
        return missing();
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
