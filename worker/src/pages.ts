import {
  MAX_MARKDOWN_REQUEST_BYTES,
  parseFavoritePlace,
  parseIdempotencyKey,
  parseInsertTemplate,
  parseMarkdownImport,
  parsePageCreate,
  parsePageMove,
  parsePagePatch,
  parseRowId,
  parseSnapshotSource,
  parseTemplateCreate,
  ValidationError,
  type UserData,
} from "@workbench/domain";
import { contentDisposition, listQuery, notFound, parsePathId, readJson, readJsonOrEmpty } from "./http";

function templateFilter(url: URL): { kind: "page" } | { databaseId: string } {
  const kind = url.searchParams.get("kind");
  const databaseId = url.searchParams.get("databaseId");
  const hasKind = kind !== null && kind !== "";
  const hasDatabase = databaseId !== null && databaseId !== "";
  if (hasKind === hasDatabase) {
    throw new ValidationError("Invalid template query");
  }
  if (hasKind) {
    if (kind !== "page") {
      throw new ValidationError("Invalid template query");
    }
    return { kind: "page" };
  }
  return { databaseId: parseRowId(databaseId) };
}

export async function routePages(request: Request, url: URL, data: UserData): Promise<Response | null> {
  const path = url.pathname;
  if (request.method === "POST" && path === "/api/templates") {
    const created = await data.createTemplate(
      parseTemplateCreate(await readJson(request)),
      parseIdempotencyKey(request.headers.get("Idempotency-Key")),
    );
    return created ? Response.json(created, { status: 201 }) : notFound();
  }
  if (request.method === "GET" && path === "/api/templates") {
    const page = await data.listTemplates(templateFilter(url), listQuery(url));
    return Response.json({ templates: page.items, nextCursor: page.nextCursor });
  }
  if (request.method === "GET" && path === "/api/pages") {
    const page = await data.listPageTree(listQuery(url));
    return Response.json({ pages: page.items, nextCursor: page.nextCursor });
  }
  if (request.method === "POST" && path === "/api/pages") {
    const input = parsePageCreate(await readJson(request));
    const created = await data.createPage(
      input,
      input.templateId === null ? null : parseIdempotencyKey(request.headers.get("Idempotency-Key")),
    );
    if (!created) {
      return notFound();
    }
    return Response.json(created, { status: 201 });
  }
  if (request.method === "POST" && path === "/api/pages/import") {
    const input = parseMarkdownImport(
      await readJson(request, { limit: MAX_MARKDOWN_REQUEST_BYTES, tooLarge: "Import is too large" }),
    );
    const created = await data.importMarkdown(input.markdown, input.parentId, parseIdempotencyKey(request.headers.get("Idempotency-Key")));
    return created ? Response.json(created, { status: 201 }) : notFound();
  }
  if (request.method === "GET" && path === "/api/favorites") {
    const page = await data.listFavoritePages(listQuery(url));
    return Response.json({ pages: page.items, nextCursor: page.nextCursor });
  }
  if (request.method === "GET" && path === "/api/trash") {
    const page = await data.listTrash(listQuery(url));
    const blocks = await data.listTrashBlocks();
    return Response.json({ pages: page.items, nextCursor: page.nextCursor, blocks });
  }

  const duplicate = path.match(/^\/api\/pages\/([^/]+)\/duplicate$/);
  if (duplicate && request.method === "POST") {
    const created = await data.duplicatePage(parsePathId(duplicate[1] ?? ""));
    return created ? Response.json(created, { status: 201 }) : notFound();
  }

  const blockRestore = path.match(/^\/api\/trash\/blocks\/([^/]+)\/restore$/);
  if (blockRestore && request.method === "POST") {
    const stored = await data.restoreTrashBlock(parsePathId(blockRestore[1] ?? ""));
    return stored ? Response.json(stored) : notFound();
  }

  const blockPurge = path.match(/^\/api\/trash\/blocks\/([^/]+)$/);
  if (blockPurge && request.method === "DELETE") {
    const id = parsePathId(blockPurge[1] ?? "");
    const removed = await data.purgeTrashBlock(id);
    return removed ? Response.json({ id, deleted: true }) : notFound();
  }

  const pageDatabase = path.match(/^\/api\/pages\/([^/]+)\/database$/);
  if (pageDatabase && request.method === "GET") {
    const link = await data.pageDatabaseLink(parsePathId(pageDatabase[1] ?? ""));
    return link ? Response.json(link) : notFound();
  }

  const move = path.match(/^\/api\/pages\/([^/]+)\/move$/);
  if (move && request.method === "POST") {
    const page = await data.movePage(parsePathId(move[1] ?? ""), parsePageMove(await readJson(request)));
    return page ? Response.json(page) : notFound();
  }

  const favorite = path.match(/^\/api\/pages\/([^/]+)\/favorite$/);
  if (favorite) {
    const id = parsePathId(favorite[1] ?? "");
    if (request.method === "POST") {
      const place = parseFavoritePlace(await readJsonOrEmpty(request));
      const page = await data.favoritePage(id, place.beforeId);
      return page ? Response.json(page) : notFound();
    }
    if (request.method === "DELETE") {
      const page = await data.unfavoritePage(id);
      return page ? Response.json(page) : notFound();
    }
  }

  const restoreSnapshot = path.match(/^\/api\/pages\/([^/]+)\/snapshots\/([^/]+)\/restore$/);
  if (restoreSnapshot && request.method === "POST") {
    const restored = await data.restoreSnapshot(parsePathId(restoreSnapshot[1] ?? ""), parsePathId(restoreSnapshot[2] ?? ""));
    return restored ? Response.json({ restored: true }) : notFound();
  }

  const snapshot = path.match(/^\/api\/pages\/([^/]+)\/snapshots\/([^/]+)$/);
  if (snapshot && request.method === "GET") {
    const stored = await data.getSnapshot(parsePathId(snapshot[1] ?? ""), parsePathId(snapshot[2] ?? ""), listQuery(url));
    if (!stored) {
      return notFound();
    }
    return Response.json({
      id: stored.id,
      createdAt: stored.createdAt,
      source: stored.source,
      title: stored.title,
      icon: stored.icon,
      blocks: stored.blocks,
      nextCursor: stored.nextCursor,
    });
  }

  const snapshots = path.match(/^\/api\/pages\/([^/]+)\/snapshots$/);
  if (snapshots) {
    const pageId = parsePathId(snapshots[1] ?? "");
    if (request.method === "GET") {
      const page = await data.listSnapshots(pageId, listQuery(url));
      return page ? Response.json({ snapshots: page.items, nextCursor: page.nextCursor }) : notFound();
    }
    if (request.method === "POST") {
      const saved = await data.createSnapshot(pageId, parseSnapshotSource(await readJson(request)));
      return saved ? Response.json(saved) : notFound();
    }
  }

  const asTemplate = path.match(/^\/api\/pages\/([^/]+)\/template$/);
  if (asTemplate && request.method === "POST") {
    const created = await data.savePageAsTemplate(
      parsePathId(asTemplate[1] ?? ""),
      parseIdempotencyKey(request.headers.get("Idempotency-Key")),
    );
    return created ? Response.json(created, { status: 201 }) : notFound();
  }

  const backlinks = path.match(/^\/api\/pages\/([^/]+)\/backlinks$/);
  if (backlinks && request.method === "GET") {
    const page = await data.listBacklinks(parsePathId(backlinks[1] ?? ""), listQuery(url));
    return page ? Response.json({ backlinks: page.items, nextCursor: page.nextCursor }) : notFound();
  }

  const insertTemplate = path.match(/^\/api\/pages\/([^/]+)\/insert-template$/);
  if (insertTemplate && request.method === "POST") {
    const key = parseIdempotencyKey(request.headers.get("Idempotency-Key"));
    if (key === null) {
      throw new ValidationError("Idempotency key is required");
    }
    const input = parseInsertTemplate(await readJson(request));
    const inserted = await data.insertTemplate(
      parsePathId(insertTemplate[1] ?? ""),
      input.templateId,
      input.afterBlockId,
      key,
    );
    return inserted ? Response.json({ blockIds: inserted.blockIds }, { status: 201 }) : notFound();
  }

  const markdown = path.match(/^\/api\/pages\/([^/]+)\/markdown$/);
  if (markdown && request.method === "GET") {
    const stored = await data.pageMarkdown(parsePathId(markdown[1] ?? ""));
    if (!stored) {
      return notFound();
    }
    return new Response(stored.markdown, {
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        "content-disposition": contentDisposition("text/markdown", stored.filename),
      },
    });
  }

  const page = path.match(/^\/api\/pages\/([^/]+)$/);
  if (page) {
    const id = parsePathId(page[1] ?? "");
    if (request.method === "GET") {
      const stored = await data.getPage(id);
      return stored ? Response.json(stored) : notFound();
    }
    if (request.method === "PATCH") {
      const stored = await data.updatePage(id, parsePagePatch(await readJson(request)));
      return stored ? Response.json(stored) : notFound();
    }
    if (request.method === "DELETE") {
      const removed = await data.trashPage(id);
      return removed ? Response.json({ id, deleted: true }) : notFound();
    }
  }

  const restore = path.match(/^\/api\/trash\/([^/]+)\/restore$/);
  if (restore && request.method === "POST") {
    const stored = await data.restorePage(parsePathId(restore[1] ?? ""));
    return stored ? Response.json(stored) : notFound();
  }

  const purge = path.match(/^\/api\/trash\/([^/]+)$/);
  if (purge && request.method === "DELETE") {
    const id = parsePathId(purge[1] ?? "");
    const removed = await data.purgePage(id);
    return removed ? Response.json({ id, deleted: true }) : notFound();
  }

  return null;
}
