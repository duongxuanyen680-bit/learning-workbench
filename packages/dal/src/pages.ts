import {
  MAX_PAGE_SIZE,
  ROW_ID_PATTERN,
  TRASH_RETENTION_MS,
  ValidationError,
  ConflictError,
  asUserId,
  extractBlockText,
  indexText,
  readBlockContent,
  sortKeyBetween,
  type CursorPage,
  type ListQuery,
  type LivePage,
  type ObjectStore,
  type PageCreate,
  type PageMove,
  type PagePatch,
  type TrashPage,
  type UserId,
} from "@workbench/domain";

type Row = Record<string, unknown>;

type PageRequest = {
  pageSize: number;
  cursor: string | null;
};

const LIVE_COLUMNS = "id, parent_id, title, icon, is_favorite, created_at, updated_at, version";

function validation(message: string): ValidationError {
  return new ValidationError(message);
}

function encodeCursor(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeCursor(cursor: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw validation("Invalid cursor");
  }
  const padded = cursor.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (cursor.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw validation("Invalid cursor");
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function resolvePage(query: ListQuery | undefined): PageRequest {
  const pageSize = query?.pageSize ?? MAX_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw validation(`pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  const cursor = query?.cursor ?? null;
  if (cursor === null || cursor === "") {
    return { pageSize, cursor: null };
  }
  if (typeof cursor !== "string" || cursor.length > 512) {
    throw validation("Invalid cursor");
  }
  return { pageSize, cursor: decodeCursor(cursor) };
}

function takenRows(rows: Row[], pageSize: number): { kept: Row[]; hasMore: boolean } {
  const hasMore = rows.length > pageSize;
  return { kept: hasMore ? rows.slice(0, pageSize) : rows, hasMore };
}

function asText(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Unexpected text column");
  }
  return value;
}

function asInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error("Unexpected integer column");
  }
  return value;
}

function asId(value: string): string {
  if (!ROW_ID_PATTERN.test(value)) {
    throw validation("Invalid id");
  }
  return value;
}

function livePage(row: Row): LivePage {
  return {
    id: asText(row.id),
    parentId: row.parent_id === null ? null : asText(row.parent_id),
    title: asText(row.title),
    icon: row.icon === null ? null : asText(row.icon),
    isFavorite: asInt(row.is_favorite) === 1,
    createdAt: new Date(asInt(row.created_at)).toISOString(),
    updatedAt: new Date(asInt(row.updated_at)).toISOString(),
    version: asInt(row.version),
  };
}

function trashPage(row: Row): TrashPage {
  return {
    id: asText(row.id),
    parentId: row.parent_id === null ? null : asText(row.parent_id),
    title: asText(row.title),
    icon: row.icon === null ? null : asText(row.icon),
    deletedAt: new Date(asInt(row.deleted_at)).toISOString(),
  };
}

function treeCursor(parentId: string | null, sortKey: string, id: string): string {
  return encodeCursor(`${parentId ?? ""}\n${sortKey}\n${id}`);
}

function favoriteCursor(sortKey: string, id: string): string {
  return encodeCursor(`${sortKey}\n${id}`);
}

function parseTreeCursor(cursor: string): { parentId: string; sortKey: string; id: string } {
  const [parentId, sortKey, id, extra] = cursor.split("\n");
  if (parentId === undefined || sortKey === undefined || id === undefined || extra !== undefined) {
    throw validation("Invalid cursor");
  }
  if (parentId !== "") {
    asId(parentId);
  }
  if (!/^[0-9A-Za-z]+$/.test(sortKey) || !ROW_ID_PATTERN.test(id)) {
    throw validation("Invalid cursor");
  }
  return { parentId, sortKey, id };
}

function parseFavoriteCursor(cursor: string): { sortKey: string; id: string } {
  const [sortKey, id, extra] = cursor.split("\n");
  if (sortKey === undefined || id === undefined || extra !== undefined) {
    throw validation("Invalid cursor");
  }
  if (!/^[0-9A-Za-z]+$/.test(sortKey) || !ROW_ID_PATTERN.test(id)) {
    throw validation("Invalid cursor");
  }
  return { sortKey, id };
}

type SearchKind = "page" | "block" | "file";

export function searchUpsert(
  db: D1Database,
  userId: UserId,
  kind: SearchKind,
  docId: string,
  pageId: string | null,
  text: string,
): D1PreparedStatement {
  const indexed = indexText(text);
  if (indexed === "") {
    return db
      .prepare("DELETE FROM search_docs WHERE user_id = ? AND kind = ? AND doc_id = ?")
      .bind(userId, kind, docId);
  }
  return db
    .prepare(
      `INSERT INTO search_docs (user_id, kind, doc_id, page_id, text)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, kind, doc_id) DO UPDATE SET page_id = excluded.page_id, text = excluded.text`,
    )
    .bind(userId, kind, docId, pageId, indexed);
}

function deleteSearchForPages(db: D1Database, userId: UserId, pageIds: readonly string[]): D1PreparedStatement | null {
  if (pageIds.length === 0) {
    return null;
  }
  const marks = pageIds.map(() => "?").join(", ");
  return db
    .prepare(`DELETE FROM search_docs WHERE user_id = ? AND page_id IN (${marks})`)
    .bind(userId, ...pageIds);
}

async function rebuildSearch(db: D1Database, userId: UserId, pageIds: readonly string[]): Promise<void> {
  if (pageIds.length === 0) {
    return;
  }
  const marks = pageIds.map(() => "?").join(", ");
  const pageRows = await db
    .prepare(
      `SELECT id, title FROM pages
       WHERE user_id = ? AND deleted_at IS NULL AND id IN (${marks})`,
    )
    .bind(userId, ...pageIds)
    .all<Row>();
  const blockRows = await db
    .prepare(
      `SELECT id, page_id, content_json FROM blocks
       WHERE user_id = ? AND page_id IN (${marks})`,
    )
    .bind(userId, ...pageIds)
    .all<Row>();
  const fileRows = await db
    .prepare(
      `SELECT id, page_id, name FROM files
       WHERE user_id = ? AND status = 'ready' AND name IS NOT NULL AND page_id IN (${marks})`,
    )
    .bind(userId, ...pageIds)
    .all<Row>();
  const statements: D1PreparedStatement[] = [
    db.prepare(`DELETE FROM search_docs WHERE user_id = ? AND page_id IN (${marks})`).bind(userId, ...pageIds),
  ];
  for (const page of pageRows.results) {
    const title = asText(page.title);
    if (title !== "") {
      statements.push(searchUpsert(db, userId, "page", asText(page.id), asText(page.id), title));
    }
  }
  for (const block of blockRows.results) {
    const stored = readBlockContent(JSON.parse(asText(block.content_json)));
    const text = extractBlockText(stored.content);
    if (text !== "") {
      statements.push(searchUpsert(db, userId, "block", asText(block.id), asText(block.page_id), text));
    }
  }
  for (const file of fileRows.results) {
    const name = asText(file.name);
    if (name !== "") {
      statements.push(searchUpsert(db, userId, "file", asText(file.id), asText(file.page_id), name));
    }
  }
  await db.batch(statements);
}

function parseTrashCursor(cursor: string): { deletedAt: number; id: string } {
  const [deletedAt, id, extra] = cursor.split("\n");
  if (deletedAt === undefined || id === undefined || extra !== undefined) {
    throw validation("Invalid cursor");
  }
  if (!/^[0-9]+$/.test(deletedAt) || !ROW_ID_PATTERN.test(id)) {
    throw validation("Invalid cursor");
  }
  return { deletedAt: Number(deletedAt), id };
}

export function pageMethods(db: D1Database, userId: UserId, objects: ObjectStore, now: () => number) {
  async function getPage(id: string): Promise<LivePage | null> {
    const row = await db
      .prepare(
        `SELECT ${LIVE_COLUMNS}
         FROM pages
         WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
      )
      .bind(userId, id)
      .first<Row>();
    return row ? livePage(row) : null;
  }

  async function siblingKey(id: string, parentId: string | null, upper: string | null): Promise<string | null> {
    const row = await db
      .prepare(
        `SELECT sort_key AS key
         FROM pages
         WHERE user_id = ? AND deleted_at IS NULL AND id != ?
           AND ((? IS NULL AND parent_id IS NULL) OR parent_id = ?)
           AND (? IS NULL OR sort_key < ?)
         ORDER BY sort_key DESC
         LIMIT 1`,
      )
      .bind(userId, id, parentId, parentId, upper, upper)
      .first<Row>();
    return row ? asText(row.key) : null;
  }

  async function deleteWhere(predicate: string, binds: unknown[]): Promise<boolean> {
    const doomed = `SELECT id FROM pages WHERE user_id = ? AND ${predicate}`;
    const keys = await db
      .prepare(
        `SELECT r2_key FROM files
         WHERE user_id = ? AND page_id IN (${doomed})`,
      )
      .bind(userId, userId, ...binds)
      .all<Row>();
    // Local D1 has no explicit BEGIN. batch is the transaction, so a crash cannot leave a block or file on a deleted page.
    const results = await db.batch([
      db.prepare(`UPDATE pages SET parent_id = NULL WHERE user_id = ? AND ${predicate}`).bind(userId, ...binds),
      db
        .prepare(
          `UPDATE pages SET parent_id = NULL
           WHERE user_id = ? AND id NOT IN (${doomed}) AND parent_id IN (${doomed})`,
        )
        .bind(userId, userId, ...binds, userId, ...binds),
      db.prepare(`DELETE FROM blocks WHERE user_id = ? AND page_id IN (${doomed})`).bind(userId, userId, ...binds),
      db
        .prepare(`DELETE FROM search_docs WHERE user_id = ? AND page_id IN (${doomed})`)
        .bind(userId, userId, ...binds),
      db.prepare(`DELETE FROM files WHERE user_id = ? AND page_id IN (${doomed})`).bind(userId, userId, ...binds),
      db.prepare(`DELETE FROM pages WHERE user_id = ? AND ${predicate}`).bind(userId, ...binds),
    ]);
    const deleted = results[results.length - 1];
    for (const row of keys.results) {
      await objects.delete(asText(row.r2_key));
    }
    return (deleted?.meta?.changes ?? 0) > 0;
  }

  async function purgeExpired(): Promise<void> {
    const cutoff = now() - TRASH_RETENTION_MS;
    const pending = await db
      .prepare(
        `SELECT 1 AS hit
         FROM pages
         WHERE user_id = ? AND deleted_at IS NOT NULL AND deleted_at < ?
         LIMIT 1`,
      )
      .bind(userId, cutoff)
      .first<Row>();
    if (!pending) {
      return;
    }
    await deleteWhere("deleted_at IS NOT NULL AND deleted_at < ?", [cutoff]);
  }

  return {
    async listPageTree(query?: ListQuery): Promise<CursorPage<LivePage>> {
      const page = resolvePage(query);
      const start = page.cursor === null
        ? { parentId: "", sortKey: "", id: "" }
        : parseTreeCursor(page.cursor);
      const result = await db
        .prepare(
          `SELECT ${LIVE_COLUMNS}, sort_key
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL
             AND (
               COALESCE(parent_id, '') > ?
               OR (COALESCE(parent_id, '') = ? AND (sort_key > ? OR (sort_key = ? AND id > ?)))
             )
           ORDER BY COALESCE(parent_id, ''), sort_key, id
           LIMIT ?`,
        )
        .bind(userId, start.parentId, start.parentId, start.sortKey, start.sortKey, start.id, page.pageSize + 1)
        .all<Row>();
      const taken = takenRows(result.results, page.pageSize);
      const last = taken.kept[taken.kept.length - 1];
      return {
        items: taken.kept.map(livePage),
        nextCursor:
          taken.hasMore && last !== undefined
            ? treeCursor(last.parent_id === null ? null : asText(last.parent_id), asText(last.sort_key), asText(last.id))
            : null,
      };
    },

    async listFavoritePages(query?: ListQuery): Promise<CursorPage<LivePage>> {
      const page = resolvePage(query);
      const start = page.cursor === null ? { sortKey: "", id: "" } : parseFavoriteCursor(page.cursor);
      const result = await db
        .prepare(
          `SELECT ${LIVE_COLUMNS}, favorite_sort_key
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL AND is_favorite = 1
             AND favorite_sort_key IS NOT NULL
             AND (favorite_sort_key > ? OR (favorite_sort_key = ? AND id > ?))
           ORDER BY favorite_sort_key, id
           LIMIT ?`,
        )
        .bind(userId, start.sortKey, start.sortKey, start.id, page.pageSize + 1)
        .all<Row>();
      const taken = takenRows(result.results, page.pageSize);
      const last = taken.kept[taken.kept.length - 1];
      return {
        items: taken.kept.map(livePage),
        nextCursor:
          taken.hasMore && last !== undefined
            ? favoriteCursor(asText(last.favorite_sort_key), asText(last.id))
            : null,
      };
    },

    async listTrash(query?: ListQuery): Promise<CursorPage<TrashPage>> {
      const page = resolvePage(query);
      await purgeExpired();
      const start = page.cursor === null ? null : parseTrashCursor(page.cursor);
      const result = await db
        .prepare(
          `SELECT id, parent_id, title, icon, deleted_at
           FROM pages
           WHERE user_id = ? AND deleted_at IS NOT NULL AND trashed_root = id
             AND (? IS NULL OR deleted_at < ? OR (deleted_at = ? AND id > ?))
           ORDER BY deleted_at DESC, id ASC
           LIMIT ?`,
        )
        .bind(
          userId,
          start === null ? null : 0,
          start?.deletedAt ?? 0,
          start?.deletedAt ?? 0,
          start?.id ?? "",
          page.pageSize + 1,
        )
        .all<Row>();
      const taken = takenRows(result.results, page.pageSize);
      const last = taken.kept[taken.kept.length - 1];
      return {
        items: taken.kept.map(trashPage),
        nextCursor:
          taken.hasMore && last !== undefined
            ? encodeCursor(`${asInt(last.deleted_at)}\n${asText(last.id)}`)
            : null,
      };
    },

    getPage,

    async createPage(input: PageCreate): Promise<LivePage | null> {
      const id = crypto.randomUUID();
      // shortcut: two creates under one parent can read the same tail key; id breaks ties, upgrade when two clients insert under one parent at once.
      const upper = await siblingKey(id, input.parentId, null);
      const sortKey = sortKeyBetween(upper, null);
      const timestamp = now();
      const inserted = await db
        .prepare(
          `INSERT INTO pages (
             user_id, id, parent_id, position, title, icon, is_favorite, sort_key, created_at, updated_at, version
           )
           SELECT ?, ?, ?, 0, ?, ?, 0, ?, ?, ?, 1
           WHERE ? IS NULL OR EXISTS (
             SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
           )
           RETURNING ${LIVE_COLUMNS}`,
        )
        .bind(
          userId,
          id,
          input.parentId,
          input.title,
          input.icon,
          sortKey,
          timestamp,
          timestamp,
          input.parentId,
          userId,
          input.parentId,
        )
        .all<Row>();
      const row = inserted.results[0];
      if (!row) {
        return null;
      }
      const page = livePage(row);
      await searchUpsert(db, userId, "page", page.id, page.id, page.title).run();
      return page;
    },

    async updatePage(id: string, patch: PagePatch): Promise<LivePage | null> {
      const updated = await db
        .prepare(
          `UPDATE pages
           SET title = COALESCE(?, title),
               icon = CASE WHEN ? = 1 THEN ? ELSE icon END,
               updated_at = ?,
               version = version + 1
           WHERE user_id = ? AND id = ? AND deleted_at IS NULL
           RETURNING ${LIVE_COLUMNS}`,
        )
        .bind(
          patch.title ?? null,
          patch.icon === undefined ? 0 : 1,
          patch.icon === undefined ? null : patch.icon,
          now(),
          userId,
          id,
        )
        .all<Row>();
      const row = updated.results[0];
      if (!row) {
        return null;
      }
      const page = livePage(row);
      await searchUpsert(db, userId, "page", page.id, page.id, page.title).run();
      return page;
    },

    async movePage(id: string, move: PageMove): Promise<LivePage | null> {
      const current = await getPage(id);
      if (!current) {
        return null;
      }
      if (move.parentId !== null && !(await getPage(move.parentId))) {
        return null;
      }
      let upper: string | null = null;
      if (move.beforeId !== null) {
        if (move.beforeId === id) {
          throw validation("beforeId must be a different page");
        }
        const before = await db
          .prepare(
            `SELECT parent_id, sort_key
             FROM pages
             WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
          )
          .bind(userId, move.beforeId)
          .first<Row>();
        if (!before) {
          return null;
        }
        const beforeParent = before.parent_id === null ? null : asText(before.parent_id);
        if (beforeParent !== move.parentId) {
          throw validation("beforeId is not under parentId");
        }
        upper = asText(before.sort_key);
      }
      const sortKey = sortKeyBetween(await siblingKey(id, move.parentId, upper), upper);
      const updated = await db
        .prepare(
          `WITH RECURSIVE chain(id) AS (
             SELECT id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
             UNION ALL
             SELECT ancestor.parent_id
             FROM pages ancestor
             JOIN chain ON ancestor.user_id = ? AND ancestor.id = chain.id
             WHERE ancestor.parent_id IS NOT NULL
           )
           UPDATE pages
           SET parent_id = ?, sort_key = ?, updated_at = ?, version = version + 1
           WHERE user_id = ? AND id = ? AND deleted_at IS NULL
             AND (
               ? IS NULL
               OR NOT EXISTS (SELECT 1 FROM chain WHERE id = ?)
             )
           RETURNING ${LIVE_COLUMNS}`,
        )
        .bind(
          userId,
          move.parentId,
          userId,
          move.parentId,
          sortKey,
          now(),
          userId,
          id,
          move.parentId,
          id,
        )
        .all<Row>();
      const row = updated.results[0];
      if (row) {
        return livePage(row);
      }
      if (move.parentId !== null && (await getPage(id)) && (await getPage(move.parentId))) {
        throw new ConflictError("Cannot move a page under itself or a descendant");
      }
      return null;
    },

    async favoritePage(id: string, beforeId: string | null): Promise<LivePage | null> {
      const current = await getPage(id);
      if (!current) {
        return null;
      }
      let upper: string | null = null;
      if (beforeId !== null) {
        if (beforeId === id) {
          throw validation("beforeId must be a different page");
        }
        const before = await db
          .prepare(
            `SELECT is_favorite, favorite_sort_key
             FROM pages
             WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
          )
          .bind(userId, beforeId)
          .first<Row>();
        if (!before) {
          return null;
        }
        if (asInt(before.is_favorite) !== 1 || before.favorite_sort_key === null) {
          throw validation("beforeId is not in favorites");
        }
        upper = asText(before.favorite_sort_key);
      }
      const lowerRow = await db
        .prepare(
          `SELECT favorite_sort_key AS key
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL AND is_favorite = 1 AND id != ?
             AND favorite_sort_key IS NOT NULL
             AND (? IS NULL OR favorite_sort_key < ?)
           ORDER BY favorite_sort_key DESC
           LIMIT 1`,
        )
        .bind(userId, id, upper, upper)
        .first<Row>();
      const sortKey = sortKeyBetween(lowerRow ? asText(lowerRow.key) : null, upper);
      const updated = await db
        .prepare(
          `UPDATE pages
           SET is_favorite = 1, favorite_sort_key = ?, updated_at = ?, version = version + 1
           WHERE user_id = ? AND id = ? AND deleted_at IS NULL
           RETURNING ${LIVE_COLUMNS}`,
        )
        .bind(sortKey, now(), userId, id)
        .all<Row>();
      const row = updated.results[0];
      return row ? livePage(row) : null;
    },

    async unfavoritePage(id: string): Promise<LivePage | null> {
      const updated = await db
        .prepare(
          `UPDATE pages
           SET is_favorite = 0, favorite_sort_key = NULL, updated_at = ?, version = version + 1
           WHERE user_id = ? AND id = ? AND deleted_at IS NULL
           RETURNING ${LIVE_COLUMNS}`,
        )
        .bind(now(), userId, id)
        .all<Row>();
      const row = updated.results[0];
      return row ? livePage(row) : null;
    },

    async trashPage(id: string): Promise<boolean> {
      const timestamp = now();
      const trashed = await db
        .prepare(
          `WITH RECURSIVE subtree(id) AS (
             SELECT id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
             UNION ALL
             SELECT child.id
             FROM pages child
             JOIN subtree ON child.user_id = ? AND child.parent_id = subtree.id AND child.deleted_at IS NULL
           )
           UPDATE pages
           SET deleted_at = ?, trashed_root = ?, updated_at = ?, version = version + 1
           WHERE user_id = ? AND id IN (SELECT id FROM subtree)
           RETURNING id`,
        )
        .bind(userId, id, userId, timestamp, id, timestamp, userId)
        .all<Row>();
      const ids = trashed.results.map((row) => asText(row.id));
      const drop = deleteSearchForPages(db, userId, ids);
      if (drop) {
        await drop.run();
      }
      return ids.length > 0;
    },

    async restorePage(id: string): Promise<LivePage | null> {
      const root = await db
        .prepare(
          `SELECT parent_id
           FROM pages
           WHERE user_id = ? AND id = ? AND deleted_at IS NOT NULL AND trashed_root = id`,
        )
        .bind(userId, id)
        .first<Row>();
      if (!root) {
        return null;
      }
      const parentId = root.parent_id === null ? null : asText(root.parent_id);
      const restored = await db
        .prepare(
          `UPDATE pages
           SET parent_id = CASE
                 WHEN id = ? AND ? IS NOT NULL AND NOT EXISTS (
                   SELECT 1 FROM pages AS live_parent
                   WHERE live_parent.user_id = ? AND live_parent.id = ? AND live_parent.deleted_at IS NULL
                 ) THEN NULL
                 ELSE parent_id
               END,
               deleted_at = NULL,
               trashed_root = NULL,
               updated_at = ?,
               version = version + 1
           WHERE user_id = ? AND trashed_root = ?
           RETURNING ${LIVE_COLUMNS}`,
        )
        .bind(id, parentId, userId, parentId, now(), userId, id)
        .all<Row>();
      const ids = restored.results.map((row) => asText(row.id));
      await rebuildSearch(db, userId, ids);
      const row = restored.results.find((candidate) => candidate.id === id);
      return row ? livePage(row) : null;
    },

    async purgePage(id: string): Promise<boolean> {
      const root = await db
        .prepare(
          `SELECT 1 AS hit
           FROM pages
           WHERE user_id = ? AND id = ? AND deleted_at IS NOT NULL AND trashed_root = id`,
        )
        .bind(userId, id)
        .first<Row>();
      if (!root) {
        return false;
      }
      return deleteWhere("trashed_root = ?", [id]);
    },

    purgeExpired,
  };
}

export async function purgeExpiredPages(db: D1Database, objects: ObjectStore, nowMs: number): Promise<void> {
  const cutoff = nowMs - TRASH_RETENTION_MS;
  const result = await db
    .prepare(
      `SELECT DISTINCT user_id
       FROM pages
       WHERE deleted_at IS NOT NULL AND deleted_at < ?`,
    )
    .bind(cutoff)
    .all<Row>();
  for (const row of result.results) {
    await pageMethods(db, asUserId(asText(row.user_id)), objects, () => nowMs).purgeExpired();
  }
}
