import {
  ConflictError,
  sortKeyBetween,
  ValidationError,
  type LivePage,
  type UserId,
  type ListQuery,
  type CursorPage,
  type PageCreate,
  type PagePatch,
  type PageMove,
  type UserData,
} from "@workbench/domain";
import { liveBlocks, copiedBlockStatements, indexWrittenPage, type StoredBlock } from "./blocks";
import { copyBlocks, copyInlineDatabases, indexedCopy, assertCopyLimit } from "./page-copy";
import { resolvePage, CURSOR_PARENT, CURSOR_SORT_KEY, CURSOR_ID, pageOf, encodeCursor } from "./paging";
import { asText, asTextOrNull, asInt, asIsoTime, type Row } from "./rows";
import { isCreateKeyConflict } from "./statements";

export const LIVE_COLUMNS = "id, parent_id, title, icon, is_favorite, created_at, updated_at, version";

export function livePage(row: Row): LivePage {
  return {
    id: asText(row.id),
    parentId: asTextOrNull(row.parent_id),
    title: asText(row.title),
    icon: asTextOrNull(row.icon),
    isFavorite: asInt(row.is_favorite) === 1,
    createdAt: asIsoTime(row.created_at),
    updatedAt: asIsoTime(row.updated_at),
    version: asInt(row.version),
  };
}

export async function getPage(db: D1Database, userId: UserId, id: string): Promise<LivePage | null> {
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

export async function siblingKey(db: D1Database, userId: UserId, id: string, parentId: string | null, upper: string | null): Promise<string | null> {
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

export async function replayPlainPage(
  db: D1Database,
  userId: UserId,
  createKey: string,
  title: string,
  originPageId: string | null,
  isTemplate: boolean,
): Promise<LivePage | null> {
  const row = await db
    .prepare(
      `SELECT ${LIVE_COLUMNS}, origin_page_id, is_template
       FROM pages
       WHERE user_id = ? AND create_key = ? AND deleted_at IS NULL AND database_id IS NULL`,
    )
    .bind(userId, createKey)
    .first<Row>();
  if (!row) {
    return null;
  }
  const origin = asTextOrNull(row.origin_page_id);
  if (origin !== originPageId || (asInt(row.is_template) === 1) !== isTemplate) {
    throw new ValidationError("Idempotency key was reused with a different page");
  }
  if (asText(row.title) !== title) {
    throw new ValidationError("Idempotency key was reused with a different title");
  }
  return livePage(row);
}

export function pageMethods(db: D1Database, userId: UserId, now: () => number) {
  return {
    async listPageTree(query?: ListQuery): Promise<CursorPage<LivePage>> {
      const page = resolvePage(query, CURSOR_PARENT, CURSOR_SORT_KEY, CURSOR_ID);
      const [afterParent, afterKey, afterId] = page.start ?? ["", "", ""];
      const result = await db
        .prepare(
          `SELECT ${LIVE_COLUMNS}, sort_key
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL AND database_id IS NULL AND is_template = 0
             AND (
               COALESCE(parent_id, '') > ?
               OR (COALESCE(parent_id, '') = ? AND (sort_key > ? OR (sort_key = ? AND id > ?)))
             )
           ORDER BY COALESCE(parent_id, ''), sort_key, id
           LIMIT ?`,
        )
        .bind(userId, afterParent, afterParent, afterKey, afterKey, afterId, page.pageSize + 1)
        .all<Row>();
      return pageOf(result.results, page.pageSize, livePage, (row) =>
        encodeCursor(asTextOrNull(row.parent_id) ?? "", asText(row.sort_key), asText(row.id)),
      );
    },

    async listFavoritePages(query?: ListQuery): Promise<CursorPage<LivePage>> {
      const page = resolvePage(query, CURSOR_SORT_KEY, CURSOR_ID);
      const [afterKey, afterId] = page.start ?? ["", ""];
      const result = await db
        .prepare(
          `SELECT ${LIVE_COLUMNS}, favorite_sort_key
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL AND is_favorite = 1 AND is_template = 0
             AND favorite_sort_key IS NOT NULL
             AND (favorite_sort_key > ? OR (favorite_sort_key = ? AND id > ?))
           ORDER BY favorite_sort_key, id
           LIMIT ?`,
        )
        .bind(userId, afterKey, afterKey, afterId, page.pageSize + 1)
        .all<Row>();
      return pageOf(result.results, page.pageSize, livePage, (row) =>
        encodeCursor(asText(row.favorite_sort_key), asText(row.id)),
      );
    },

    getPage: (id: string) => getPage(db, userId, id),

    async duplicatePage(sourceId: string): Promise<LivePage | null> {
      const source = await getPage(db, userId, sourceId);
      if (!source) return null;
      const unsupported = await db.prepare(
        `SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND (database_id IS NOT NULL OR is_template = 1)
         UNION ALL SELECT 1 FROM databases WHERE user_id = ? AND page_id = ? AND placement = 'page'`,
      ).bind(userId, sourceId, userId, sourceId).first();
      if (unsupported) throw new ConflictError("Only ordinary pages can be duplicated");
      const id = crypto.randomUUID();
      const timestamp = now();
      const key = sortKeyBetween(await siblingKey(db, userId, id, source.parentId, null), null);
      const blocks = copyBlocks(await liveBlocks(db, userId, sourceId), sourceId, id);
      const copied = await copyInlineDatabases(db, userId, sourceId, id, blocks, timestamp);
      const result = await db.batch<Row>([
        db.prepare(
          `INSERT INTO pages (user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
            created_at, updated_at, version) VALUES (?, ?, ?, 0, ?, ?, 0, ?, ?, ?, 1) RETURNING ${LIVE_COLUMNS}`,
        ).bind(userId, id, source.parentId, source.title, source.icon, key, timestamp, timestamp),
        ...copied.statements,
        ...indexedCopy(db, userId, id, source.title, copied.blocks, timestamp),
      ]);
      const row = result[0]?.results[0];
      return row ? livePage(row) : null;
    },

    async createPage(input: PageCreate, createKey: string | null = null): Promise<LivePage | null> {
      if (createKey !== null && input.templateId !== null) {
        const replay = await replayPlainPage(db, userId, createKey, input.title, input.templateId, false);
        if (replay) {
          return replay;
        }
      }
      const id = crypto.randomUUID();
      let copied: StoredBlock[] = [];
      let schema: D1PreparedStatement[] = [];
      if (input.templateId !== null) {
        const template = await db
          .prepare(
            `SELECT id
             FROM pages
             WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND is_template = 1 AND database_id IS NULL`,
          )
          .bind(userId, input.templateId)
          .first<Row>();
        if (!template) {
          return null;
        }
        const blocks = await liveBlocks(db, userId, input.templateId);
        assertCopyLimit(blocks);
        const prepared = await copyInlineDatabases(db, userId, input.templateId, id, copyBlocks(blocks, input.templateId, id));
        copied = prepared.blocks;
        schema = prepared.statements;
      }
      // shortcut: two creates under one parent can read the same tail key; id breaks ties, upgrade when two clients insert under one parent at once.
      const upper = await siblingKey(db, userId, id, input.parentId, null);
      const sortKey = sortKeyBetween(upper, null);
      const timestamp = now();
      const insertPage = db
        .prepare(
          `INSERT INTO pages (
             user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
             created_at, updated_at, version, create_key, origin_page_id
           )
           SELECT ?, ?, ?, 0, ?, ?, 0, ?, ?, ?, 1, ?, ?
           WHERE ? IS NULL OR EXISTS (
             SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND database_id IS NULL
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
          createKey,
          input.templateId,
          input.parentId,
          userId,
          input.parentId,
        );
      let row: Row | undefined;
      try {
        const inserted = await db.batch<Row>([
          insertPage, ...schema, ...copiedBlockStatements(db, userId, id, copied, timestamp),
          ...indexWrittenPage(db, userId, id, input.title, copied),
        ]);
        row = inserted[0]?.results[0];
      } catch (error) {
        if (createKey !== null && input.templateId !== null && isCreateKeyConflict(error)) {
          const replay = await replayPlainPage(db, userId, createKey, input.title, input.templateId, false);
          if (replay) {
            return replay;
          }
          throw new ConflictError("Create key is in progress");
        }
        throw error;
      }
      if (!row) {
        return null;
      }
      return livePage(row);
    },

    async updatePage(id: string, patch: PagePatch): Promise<LivePage | null> {
      const update = db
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
        );
      const updated = await db.batch<Row>([update, ...indexWrittenPage(db, userId, id, patch.title ?? null)]);
      const row = updated[0]?.results[0];
      return row ? livePage(row) : null;
    },

    async movePage(id: string, move: PageMove): Promise<LivePage | null> {
      const current = await getPage(db, userId, id);
      if (!current) {
        return null;
      }
      const rowMark = await db
        .prepare(
          `SELECT database_id
           FROM pages
           WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
        )
        .bind(userId, id)
        .first<Row>();
      if (!rowMark) {
        return null;
      }
      if (rowMark.database_id !== null && rowMark.database_id !== undefined) {
        throw new ValidationError("Database row cannot be moved");
      }
      if (move.parentId !== null) {
        const parent = await db
          .prepare(
            `SELECT database_id
             FROM pages
             WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
          )
          .bind(userId, move.parentId)
          .first<Row>();
        if (!parent || (parent.database_id !== null && parent.database_id !== undefined)) {
          return null;
        }
      }
      let upper: string | null = null;
      if (move.beforeId !== null) {
        if (move.beforeId === id) {
          throw new ValidationError("beforeId must be a different page");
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
        const beforeParent = asTextOrNull(before.parent_id);
        if (beforeParent !== move.parentId) {
          throw new ValidationError("beforeId is not under parentId");
        }
        upper = asText(before.sort_key);
      }
      const sortKey = sortKeyBetween(await siblingKey(db, userId, id, move.parentId, upper), upper);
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
      if (move.parentId !== null && (await getPage(db, userId, id)) && (await getPage(db, userId, move.parentId))) {
        throw new ConflictError("Cannot move a page under itself or a descendant");
      }
      return null;
    },

    async favoritePage(id: string, beforeId: string | null): Promise<LivePage | null> {
      const current = await getPage(db, userId, id);
      if (!current) {
        return null;
      }
      let upper: string | null = null;
      if (beforeId !== null) {
        if (beforeId === id) {
          throw new ValidationError("beforeId must be a different page");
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
          throw new ValidationError("beforeId is not in favorites");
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
  } satisfies Partial<UserData>;
}
