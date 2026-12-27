import type { MirrorStatus } from "@workbench/local-runtime";
import { isHtmlAuthorizationPatch, type HtmlEntryKind, type HtmlEntryView, type HtmlRegistryStore } from "./html-registry";
import { emptySummary, type HtmlBlockedTracker } from "./local-html-protocol";

export interface DesktopWorkspaceApi {
  getStatus(): {
    dataDir: string;
    configured: boolean;
    workspaceId: string;
    directoryOwnership: string;
    mirror: MirrorStatus | null;
  } | null;
  rebuildMirror(): Promise<MirrorStatus | null>;
  switchMirrorDir(mirrorDirName: string): Promise<MirrorStatus | null>;
}

function jsonError(status: number, code: string, message: string): Response {
  return Response.json({ error: { code, message } }, { status });
}

async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
  let parsed: unknown;
  try {
    parsed = await request.json();
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return null;
  }
  return parsed as Record<string, unknown>;
}

const ENTRY_PATH_RE = /^\/api\/desktop\/html-registry\/entries\/([^/]+)(?:\/(blocked(?:\/clear)?|authorization|relocate))?$/;

export function createDesktopApiHandler(
  registry: HtmlRegistryStore,
  workspace?: DesktopWorkspaceApi,
  blocked?: HtmlBlockedTracker,
): (request: Request) => Promise<Response> {
  const summary = (id: string) => blocked?.getSummary(id) ?? emptySummary();
  const withBlocked = (entry: HtmlEntryView) => ({ ...entry, blocked: summary(entry.id) });
  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const { pathname } = url;

    if (workspace && pathname === "/api/desktop/workspace/status") {
      if (request.method !== "GET") {
        return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      }
      const status = workspace.getStatus();
      return status === null
        ? jsonError(503, "WORKSPACE_UNAVAILABLE", "当前工作区不可用")
        : Response.json(status);
    }

    if (workspace && (pathname === "/api/desktop/workspace/mirror/rebuild" ||
        pathname === "/api/desktop/workspace/mirror/alternate")) {
      if (request.method !== "POST") {
        return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      }
      if (pathname.endsWith("/rebuild")) {
        try {
          return Response.json({ mirror: await workspace.rebuildMirror() });
        } catch {
          return jsonError(500, "MIRROR_REBUILD_FAILED", "无法重建镜像，请检查目录和写入权限");
        }
      }
      const body = await readJsonBody(request);
      if (typeof body?.mirrorDirName !== "string" || !body.mirrorDirName.trim()) {
        return jsonError(400, "INVALID_INPUT", "请提供有效的镜像目录名");
      }
      try {
        return Response.json({ mirror: await workspace.switchMirrorDir(body.mirrorDirName) });
      } catch {
        return jsonError(400, "INVALID_INPUT", "无法切换镜像目录，请检查目录名和工作区元数据");
      }
    }

    if (pathname === "/api/desktop/html-registry") {
      if (request.method !== "GET") {
        return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      }
      const data = await registry.listViews();
      return Response.json({ ...data, entries: data.entries.map(withBlocked) });
    }

    if (pathname === "/api/desktop/html-registry/entries") {
      if (request.method !== "POST") {
        return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
      }
      const body = await readJsonBody(request);
      if (body === null || typeof body.path !== "string" || body.path.trim() === "") {
        return jsonError(400, "INVALID_INPUT", "请提供有效的文件或目录路径");
      }
      let kind: HtmlEntryKind | undefined;
      if (body.kind !== undefined) {
        if (body.kind !== "file" && body.kind !== "directory") {
          return jsonError(400, "INVALID_INPUT", "无效的条目类型");
        }
        kind = body.kind;
      }
      if (body.title !== undefined && typeof body.title !== "string") {
        return jsonError(400, "INVALID_INPUT", "标题必须是文本");
      }
      if (body.group !== undefined && typeof body.group !== "string") {
        return jsonError(400, "INVALID_INPUT", "分组必须是文本");
      }
      if (body.favorite !== undefined && typeof body.favorite !== "boolean") {
        return jsonError(400, "INVALID_INPUT", "收藏标记必须是布尔值");
      }
      const entry = await registry.add({
        path: body.path,
        kind,
        title: body.title,
        group: body.group,
        favorite: body.favorite,
      });
      if (entry === null) {
        return jsonError(400, "INVALID_PATH", "所选路径不是可用的 HTML 文件或目录");
      }
      return Response.json({ entry: withBlocked(entry) }, { status: 201 });
    }

    const match = ENTRY_PATH_RE.exec(pathname);
    if (match !== null) {
      let id: string;
      try {
        id = decodeURIComponent(match[1]!);
      } catch {
        return jsonError(400, "INVALID_ID", "无效的条目标识");
      }

      const action = match[2];
      if (action) {
        const method = action === "blocked" ? "GET" : action === "authorization" ? "PATCH" : "POST";
        if (request.method !== method) {
          return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
        }
        if (!registry.has(id)) return jsonError(404, "NOT_FOUND", "未找到该展台项目");
        if (action === "blocked") return Response.json(summary(id));
        if (action === "blocked/clear") {
          blocked?.clear(id);
          return Response.json({ blocked: summary(id) });
        }

        const body = await readJsonBody(request);
        let result;
        if (action === "authorization") {
          if (!isHtmlAuthorizationPatch(body)) {
            return jsonError(400, "INVALID_INPUT", "无效的授权设置");
          }
          result = await registry.updateAuthorization(id, body);
        } else {
          if (typeof body?.path !== "string" || !body.path.trim() || typeof body.trustConfirmed !== "boolean") {
            return jsonError(400, "INVALID_INPUT", "请提供新路径和信任确认标记");
          }
          result = await registry.relocate(id, { path: body.path, trustConfirmed: body.trustConfirmed });
        }
        if (!result.ok) {
          return jsonError(result.code === "NOT_FOUND" ? 404 : 400, result.code, result.message);
        }
        blocked?.clear(id);
        return Response.json({ entry: withBlocked(result.entry) });
      }

      if (request.method === "PATCH") {
        const body = await readJsonBody(request);
        if (body === null) {
          return jsonError(400, "INVALID_INPUT", "请求体必须是 JSON 对象");
        }
        const patch: { title?: string; group?: string; favorite?: boolean } = {};
        if (body.title !== undefined) {
          if (typeof body.title !== "string" || body.title.trim() === "") {
            return jsonError(400, "INVALID_INPUT", "标题不能为空");
          }
          patch.title = body.title;
        }
        if (body.group !== undefined) {
          if (typeof body.group !== "string") {
            return jsonError(400, "INVALID_INPUT", "分组必须是文本");
          }
          patch.group = body.group;
        }
        if (body.favorite !== undefined) {
          if (typeof body.favorite !== "boolean") {
            return jsonError(400, "INVALID_INPUT", "收藏标记必须是布尔值");
          }
          patch.favorite = body.favorite;
        }
        const updated = await registry.update(id, patch);
        if (updated === null) {
          return jsonError(404, "NOT_FOUND", "未找到该展台项目");
        }
        return Response.json({ entry: withBlocked(updated) }, { status: 200 });
      }

      if (request.method === "DELETE") {
        const removed = await registry.remove(id);
        if (!removed) {
          return jsonError(404, "NOT_FOUND", "未找到该展台项目");
        }
        blocked?.clear(id);
        return Response.json({ ok: true }, { status: 200 });
      }

      return jsonError(405, "METHOD_NOT_ALLOWED", "Method not allowed");
    }

    return jsonError(404, "NOT_FOUND", "Not Found");
  };
}
