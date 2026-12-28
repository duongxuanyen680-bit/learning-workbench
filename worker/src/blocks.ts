import {
  MAX_BLOCK_DIFF_BYTES,
  ValidationError,
  parseBlockDiff,
  type UserData,
} from "@workbench/domain";
import { jsonError, pageSizeOf, parsePathId } from "./http";

function listQuery(url: URL) {
  return {
    cursor: url.searchParams.get("cursor"),
    pageSize: pageSizeOf(url),
  };
}

function missing(): Response {
  return jsonError(404, "NOT_FOUND", "Not found");
}

async function readBlockDiff(request: Request, limit: number): Promise<unknown> {
  const declared = request.headers.get("content-length");
  if (declared !== null && /^[0-9]+$/.test(declared) && Number(declared) > limit) {
    throw new ValidationError("Block diff is too large");
  }
  const text = await request.text();
  if (new TextEncoder().encode(text).byteLength > limit) {
    throw new ValidationError("Block diff is too large");
  }
  try {
    return JSON.parse(text);
  } catch {
    throw new ValidationError("Block diff must be JSON");
  }
}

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
      return missing();
    }
    return Response.json({ blocks: page.items, nextCursor: page.nextCursor });
  }
  if (request.method === "PUT") {
    const atomic = local && request.headers.get("x-workbench-atomic") === "1";
    const diff = parseBlockDiff(await readBlockDiff(request, atomic ? 40_000_000 : MAX_BLOCK_DIFF_BYTES), atomic);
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
