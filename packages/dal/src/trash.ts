import {
  readBlockContent,
  extractBlockText,
  ConflictError,
  TRASH_RETENTION_MS,
  asUserId,
  type TrashPage,
  type TrashBlock,
  type UserId,
  type ObjectStore,
  type ListQuery,
  type CursorPage,
  type LivePage,
  type UserData,
} from "@workbench/domain";
import { restoreRowStatements } from "./blocks";
import { fileReferences } from "./file-references";
import { LIVE_COLUMNS, livePage } from "./pages";
import { resolvePage, CURSOR_TIME, CURSOR_ID, pageOf, encodeCursor } from "./paging";
import { asText, asTextOrNull, asIsoTime, asInt, parseJson, type Row } from "./rows";
import { deleteSearchForPages, searchUpsert, rebuildSearch } from "./search";

function asTrashPage(row: Row): TrashPage {
  return {
    id: asText(row.id),
    parentId: asTextOrNull(row.parent_id),
    title: asText(row.title),
    icon: asTextOrNull(row.icon),
    deletedAt: asIsoTime(row.deleted_at),
  };
}

function blockTrashTitle(type: string, contentJson: string): string {
  try {
    const stored = readBlockContent(JSON.parse(contentJson));
    const text = extractBlockText(stored.content).trim().slice(0, 80);
    if (text !== "") {
      return text;
    }
  } catch {
    // A trash title is display text. Unreadable content still needs a label.
  }
  return type === "databaseBlock" ? "内联数据库" : "内容";
}

function trashBlock(row: Row): TrashBlock {
  const type = asText(row.type);
  return {
    id: asText(row.id),
    pageId: asText(row.page_id),
    pageTitle: asTextOrNull(row.page_title) ?? "",
    type,
    title: blockTrashTitle(type, asText(row.content_json)),
    deletedAt: typeof row.deleted_at === "number" ? new Date(row.deleted_at).toISOString() : new Date(0).toISOString(),
  };
}

async function deleteWhere(db: D1Database, userId: UserId, objects: ObjectStore, now: () => number, predicate: string, binds: unknown[]): Promise<boolean> {
  const deletedAt = now();
  const cte = `
    WITH RECURSIVE ${fileReferences}, seed(id) AS (
      SELECT id FROM pages WHERE user_id = ? AND ${predicate}
    ),
    doomed(id) AS (
      SELECT id FROM seed
      UNION
      SELECT child.id
      FROM pages AS child
      JOIN doomed ON child.user_id = ? AND child.parent_id = doomed.id AND child.database_id IS NOT NULL
    )`;
  const seed = [userId, ...binds, userId];
  const unsafe = await db.prepare(
    `${cte}
     SELECT 1 FROM databases WHERE user_id = ? AND placement = 'inline' AND page_id IN doomed
     UNION ALL SELECT 1 FROM pages WHERE user_id = ? AND id IN doomed AND trash_block_id IS NOT NULL
     UNION ALL SELECT 1 FROM page_snapshots WHERE user_id = ? AND page_id IN doomed
     UNION ALL SELECT 1 FROM files f WHERE f.user_id = ? AND f.page_id IN doomed
       AND EXISTS (SELECT 1 FROM file_refs r WHERE r.user_id = f.user_id AND r.file_id = f.id AND r.page_id NOT IN doomed)
     LIMIT 1`,
  ).bind(...seed, userId, userId, userId, userId).first();
  if (unsafe) throw new ConflictError("Page has protected references");
  const token = crypto.randomUUID();
  const keys = await db
    .prepare(
      `${cte}
       SELECT r2_key FROM files
       WHERE user_id = ? AND page_id IN (SELECT id FROM doomed)`,
    )
    .bind(...seed, userId)
    .all<Row>();
  // Local D1 has no explicit BEGIN. batch is the transaction, so a crash cannot leave a block or file on a deleted page.
  // D1 rejects TEMP. purge_pages keeps descendant row ids after parent links are cleared for the pages foreign key.
  const doomedIds = `(SELECT id FROM purge_pages WHERE token = ?)`;
  const results = await db.batch([
    db.prepare(`${cte} INSERT INTO purge_pages (token, id) SELECT ?, id FROM doomed`).bind(...seed, token),
    db.prepare(
      `DELETE FROM page_properties
       WHERE user_id = ? AND page_id IN ${doomedIds}`,
    ).bind(userId, token),
    db.prepare(
      `DELETE FROM page_properties
       WHERE user_id = ? AND property_id IN (
         SELECT prop.id FROM database_properties AS prop
         JOIN databases AS owned ON owned.user_id = prop.user_id AND owned.id = prop.database_id
         WHERE owned.user_id = ? AND owned.page_id IN ${doomedIds}
       )`,
    ).bind(userId, userId, token),
    db.prepare(
      `DELETE FROM database_views
       WHERE user_id = ? AND database_id IN (
         SELECT id FROM databases WHERE user_id = ? AND page_id IN ${doomedIds}
       )`,
    ).bind(userId, userId, token),
    db.prepare(
      `DELETE FROM database_properties
       WHERE user_id = ? AND database_id IN (
         SELECT id FROM databases WHERE user_id = ? AND page_id IN ${doomedIds}
       )`,
    ).bind(userId, userId, token),
    db.prepare(
      `DELETE FROM csv_imports
       WHERE user_id = ? AND database_id IN (
         SELECT id FROM databases WHERE user_id = ? AND page_id IN ${doomedIds}
       )`,
    ).bind(userId, userId, token),
    db.prepare(
      `DELETE FROM databases
       WHERE user_id = ? AND page_id IN ${doomedIds}`,
    ).bind(userId, token),
    db.prepare(
      `DELETE FROM page_links
       WHERE user_id = ? AND (
         source_page_id IN ${doomedIds} OR target_page_id IN ${doomedIds}
       )`,
    ).bind(userId, token, token),
    db.prepare(
      `DELETE FROM page_snapshot_blocks
       WHERE user_id = ? AND snapshot_id IN (
         SELECT id FROM page_snapshots WHERE user_id = ? AND page_id IN ${doomedIds}
       )`,
    ).bind(userId, userId, token),
    db.prepare(
      `DELETE FROM page_snapshots
       WHERE user_id = ? AND page_id IN ${doomedIds}`,
    ).bind(userId, token),
    db.prepare(
      `DELETE FROM blocks
       WHERE user_id = ? AND page_id IN ${doomedIds}`,
    ).bind(userId, token),
    db.prepare(
      `DELETE FROM search_docs
       WHERE user_id = ? AND page_id IN ${doomedIds}`,
    ).bind(userId, token),
    db.prepare(
      `DELETE FROM files
       WHERE user_id = ? AND page_id IN ${doomedIds}`,
    ).bind(userId, token),
    db.prepare(
      `UPDATE pages SET parent_id = NULL
       WHERE user_id = ? AND id IN ${doomedIds}`,
    ).bind(userId, token),
    db.prepare(
      `UPDATE pages SET parent_id = NULL
       WHERE user_id = ? AND database_id IS NULL
         AND id NOT IN (SELECT id FROM pages WHERE user_id = ? AND ${predicate})
         AND parent_id IN (SELECT id FROM pages WHERE user_id = ? AND ${predicate})`,
    ).bind(userId, userId, ...binds, userId, ...binds),
    db.prepare(
      `INSERT OR IGNORE INTO page_deletions (user_id, id, updated_at)
       SELECT ?, id, ? FROM purge_pages WHERE token = ?`,
    ).bind(userId, deletedAt, token),
    db.prepare(
      `DELETE FROM pages
       WHERE user_id = ? AND id IN ${doomedIds}`,
    ).bind(userId, token),
    db.prepare("DELETE FROM purge_pages WHERE token = ?").bind(token),
  ]);
  const deleted = results[results.length - 2];
  for (const row of keys.results) {
    await objects.delete(asText(row.r2_key));
  }
  return (deleted?.meta?.changes ?? 0) > 0;
}

async function purgeExpiredBlocks(db: D1Database, userId: UserId, cutoff: number): Promise<void> {
  const roots = await db
    .prepare(
      `SELECT id FROM blocks
       WHERE user_id = ? AND deleted_at IS NOT NULL AND deleted_at < ? AND trashed_root = id
       AND NOT EXISTS (SELECT 1 FROM blocks b WHERE b.user_id = blocks.user_id
         AND b.trashed_root = blocks.id AND b.type = 'databaseBlock')`,
    )
    .bind(userId, cutoff)
    .all<Row>();
  if (roots.results.length === 0) {
    return;
  }
  const marks = roots.results.map(() => "?").join(", ");
  const ids = roots.results.map((row) => asText(row.id));
  await db.batch([
    db
      .prepare(
        `DELETE FROM page_links
         WHERE user_id = ? AND source_block_id IN (
           SELECT id FROM blocks WHERE user_id = ? AND (id IN (${marks}) OR trashed_root IN (${marks}))
         )`,
      )
      .bind(userId, userId, ...ids, ...ids),
    db
      .prepare(
        `DELETE FROM search_docs
         WHERE user_id = ? AND kind = 'block' AND doc_id IN (
           SELECT id FROM blocks WHERE user_id = ? AND (id IN (${marks}) OR trashed_root IN (${marks}))
         )`,
      )
      .bind(userId, userId, ...ids, ...ids),
    db
      .prepare(
        `DELETE FROM blocks
         WHERE user_id = ? AND deleted_at IS NOT NULL AND (id IN (${marks}) OR trashed_root IN (${marks}))`,
      )
      .bind(userId, ...ids, ...ids),
  ]);
}

async function purgeExpired(db: D1Database, userId: UserId, objects: ObjectStore, now: () => number): Promise<void> {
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
  if (pending) {
    const expired = await db.prepare(
      "SELECT id FROM pages WHERE user_id = ? AND deleted_at < ? AND id = trashed_root",
    ).bind(userId, cutoff).all<Row>();
    for (const row of expired.results) {
      try {
        await deleteWhere(db, userId, objects, now, "trashed_root = ? AND deleted_at < ?", [row.id, cutoff]);
      } catch (error) {
        if (!(error instanceof ConflictError)) throw error;
      }
    }
  }
  await purgeExpiredBlocks(db, userId, cutoff);
}

export async function movePageToTrash(db: D1Database, userId: UserId, now: () => number, id: string): Promise<boolean> {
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
       SET deleted_at = ?, trashed_root = ?, create_key = NULL, updated_at = ?, version = version + 1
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
}

export function trashMethods(db: D1Database, userId: UserId, objects: ObjectStore, now: () => number) {
  return {
    async listTrash(query?: ListQuery): Promise<CursorPage<TrashPage>> {
      const page = resolvePage(query, CURSOR_TIME, CURSOR_ID);
      const [deletedAt, afterId] = page.start ?? ["0", ""];
      await purgeExpired(db, userId, objects, now);
      const result = await db
        .prepare(
          `SELECT id, parent_id, title, icon, deleted_at
           FROM pages
           WHERE user_id = ? AND deleted_at IS NOT NULL AND trashed_root = id AND is_template = 0
             AND (? IS NULL OR deleted_at < ? OR (deleted_at = ? AND id > ?))
           ORDER BY deleted_at DESC, id ASC
           LIMIT ?`,
        )
        .bind(
          userId,
          page.start === null ? null : 0,
          Number(deletedAt),
          Number(deletedAt),
          afterId,
          page.pageSize + 1,
        )
        .all<Row>();
      return pageOf(result.results, page.pageSize, asTrashPage, (row) =>
        encodeCursor(asInt(row.deleted_at), asText(row.id)),
      );
    },

    async listTrashBlocks(): Promise<TrashBlock[]> {
      const result = await db
        .prepare(
          `SELECT b.id, b.page_id, b.type, b.content_json, b.deleted_at, p.title AS page_title
           FROM blocks AS b
           LEFT JOIN pages AS p ON p.user_id = b.user_id AND p.id = b.page_id
           WHERE b.user_id = ? AND b.deleted_at IS NOT NULL AND b.trashed_root = b.id
             AND COALESCE(p.is_template, 0) = 0
           ORDER BY b.deleted_at DESC, b.id ASC`,
        )
        .bind(userId)
        .all<Row>();
      return result.results.map(trashBlock);
    },

    async restoreTrashBlock(id: string): Promise<TrashBlock | null> {
      const row = await db
        .prepare(
          `SELECT b.id, b.page_id, b.type, b.content_json, b.deleted_at, b.trashed_root, p.title AS page_title, p.deleted_at AS page_deleted
           FROM blocks AS b
           LEFT JOIN pages AS p ON p.user_id = b.user_id AND p.id = b.page_id
           WHERE b.user_id = ? AND b.id = ?`,
        )
        .bind(userId, id)
        .first<Row>();
      if (!row) {
        return null;
      }
      if (row.deleted_at === null || row.deleted_at === undefined) {
        return trashBlock(row);
      }
      if (asText(row.trashed_root) !== id) {
        return null;
      }
      if (row.page_deleted !== null && row.page_deleted !== undefined) {
        throw new ConflictError("Host page is in the trash");
      }
      const pageId = asText(row.page_id);
      // A page database never mounts the editor, so a restored block would be live and invisible.
      const pageDatabase = await db
        .prepare(
          `SELECT 1 AS hit
           FROM databases
           WHERE user_id = ? AND page_id = ? AND placement = 'page'`,
        )
        .bind(userId, pageId)
        .first<Row>();
      if (pageDatabase) {
        throw new ConflictError("Host page is a database");
      }
      const timestamp = now();
      const group = await db
        .prepare(
          `SELECT id, page_id, parent_block_id, content_json
           FROM blocks
           WHERE user_id = ? AND trashed_root = ? AND deleted_at IS NOT NULL`,
        )
        .bind(userId, id)
        .all<Row>();
      // A child deleted earlier is its own trash root. Restoring it under a missing parent makes the page unreadable.
      const restoring = new Set(group.results.map((block) => asText(block.id)));
      const parents = new Set<string>();
      for (const block of group.results) {
        if (block.parent_block_id === null || block.parent_block_id === undefined) {
          continue;
        }
        const parentId = asText(block.parent_block_id);
        if (!restoring.has(parentId)) {
          parents.add(parentId);
        }
      }
      if (parents.size > 0) {
        const parentIds = [...parents];
        const placeholders = parentIds.map(() => "?").join(", ");
        const liveParents = await db
          .prepare(
            `SELECT id
             FROM blocks
             WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL AND id IN (${placeholders})`,
          )
          .bind(userId, pageId, ...parentIds)
          .all<Row>();
        const live = new Set(liveParents.results.map((block) => asText(block.id)));
        if (parentIds.some((parentId) => !live.has(parentId))) {
          throw new ConflictError("Parent block is in the trash");
        }
      }
      const statements: D1PreparedStatement[] = [
        db
          .prepare(
            `UPDATE blocks
             SET deleted_at = NULL, trashed_root = NULL, updated_at = ?, version = version + 1
             WHERE user_id = ? AND trashed_root = ? AND deleted_at IS NOT NULL`,
          )
          .bind(timestamp, userId, id),
        // A purge can commit after the SELECT. A 0-row update must roll back the later row restore.
        db.prepare(
          `INSERT INTO blocks (user_id, id, page_id, position, type, content_json)
           SELECT NULL, NULL, NULL, NULL, NULL, NULL
           WHERE changes() = 0`,
        ),
      ];
      for (const block of group.results) {
        const stored = readBlockContent(parseJson(block.content_json));
        statements.push(searchUpsert(db, userId, "block", asText(block.id), asText(block.page_id), extractBlockText(stored.content)));
      }
      if (asText(row.type) === "databaseBlock") {
        statements.push(...(await restoreRowStatements(db, userId, id, timestamp)));
      }
      await db.batch(statements);
      return trashBlock(row);
    },

    async purgeTrashBlock(id: string): Promise<boolean> {
      const row = await db.prepare("SELECT user_id, deleted_at, trashed_root FROM blocks WHERE id = ?").bind(id).first<Row>();
      if (!row) {
        return true;
      }
      if (asText(row.user_id) !== userId || row.deleted_at === null || row.deleted_at === undefined || asText(row.trashed_root) !== id) {
        return false;
      }
      const linked = await db.prepare(
        "SELECT 1 FROM blocks WHERE user_id = ? AND trashed_root = ? AND type = 'databaseBlock'",
      ).bind(userId, id).first();
      if (linked) throw new ConflictError("Page has protected references");
      await db.batch([
        db
          .prepare(
            `DELETE FROM page_links
             WHERE user_id = ? AND source_block_id IN (
               SELECT id FROM blocks WHERE user_id = ? AND (id = ? OR trashed_root = ?)
             )`,
          )
          .bind(userId, userId, id, id),
        db
          .prepare(
            `DELETE FROM search_docs
             WHERE user_id = ? AND kind = 'block' AND doc_id IN (
               SELECT id FROM blocks WHERE user_id = ? AND (id = ? OR trashed_root = ?)
             )`,
          )
          .bind(userId, userId, id, id),
        db
          .prepare(
            `DELETE FROM blocks
             WHERE user_id = ? AND deleted_at IS NOT NULL AND (id = ? OR trashed_root = ?)`,
          )
          .bind(userId, id, id),
      ]);
      return true;
    },

    trashPage: (id: string) => movePageToTrash(db, userId, now, id),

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
      const parentId = asTextOrNull(root.parent_id);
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
               trash_block_id = NULL,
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
      return deleteWhere(db, userId, objects, now, "trashed_root = ?", [id]);
    },
  } satisfies Partial<UserData>;
}

export async function purgeExpiredPages(db: D1Database, objects: ObjectStore, nowMs: number): Promise<void> {
  const cutoff = nowMs - TRASH_RETENTION_MS;
  const result = await db
    .prepare(
      `SELECT user_id FROM pages WHERE deleted_at IS NOT NULL AND deleted_at < ?
       UNION
       SELECT user_id FROM blocks WHERE deleted_at IS NOT NULL AND deleted_at < ?`,
    )
    .bind(cutoff, cutoff)
    .all<Row>();
  for (const row of result.results) {
    await purgeExpired(db, asUserId(asText(row.user_id)), objects, () => nowMs);
  }
}
