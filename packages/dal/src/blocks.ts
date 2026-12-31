import {
  readBlockContent,
  mentionPageIds,
  extractBlockText,
  indexText,
  parseRowId,
  planBlockDiff,
  isFileBlockType,
  ValidationError,
  fileReferenceAllowed,
  type UserId,
  type PageBlock,
  type UserData,
  type PlannedUpsert,
} from "@workbench/domain";
import { resolvePage, CURSOR_PARENT, CURSOR_SORT_KEY, CURSOR_ID, pageOf, encodeCursor } from "./paging";
import { asText, asTextOrNull, parseJson, asInt, asIsoTime, type Row } from "./rows";
import { searchUpsert, type SearchKind } from "./search";

export type StoredBlock = {
  id: string;
  parentBlockId: string | null;
  sortKey: string;
  type: string;
  contentJson: string;
};

export function storedBlock(row: Row): StoredBlock {
  return {
    id: asText(row.id),
    parentBlockId: asTextOrNull(row.parent_block_id),
    sortKey: asText(row.sort_key),
    type: asText(row.type),
    contentJson: asText(row.content_json),
  };
}

export async function liveBlocks(db: D1Database, userId: UserId, pageId: string): Promise<StoredBlock[]> {
  const result = await db
    .prepare(
      `SELECT id, parent_block_id, sort_key, type, content_json
       FROM blocks
       WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL
       ORDER BY COALESCE(parent_block_id, ''), sort_key, id`,
    )
    .bind(userId, pageId)
    .all<Row>();
  return result.results.map(storedBlock);
}

export function linkedDatabaseId(block: Pick<StoredBlock, "type" | "contentJson">): string | null {
  if (block.type !== "databaseBlock") {
    return null;
  }
  try {
    const stored = readBlockContent(JSON.parse(block.contentJson));
    return typeof stored.props.databaseId === "string" ? stored.props.databaseId : null;
  } catch {
    return null;
  }
}

export function replaceBlockLinkStatements(
  db: D1Database,
  userId: UserId,
  pageId: string,
  blockId: string,
  contentJson: string,
): D1PreparedStatement[] {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(contentJson);
  } catch {
    parsed = null;
  }
  const statements: D1PreparedStatement[] = [
    db.prepare("DELETE FROM page_links WHERE user_id = ? AND source_block_id = ?").bind(userId, blockId),
  ];
  for (const targetId of mentionPageIds(parsed)) {
    statements.push(
      db
        .prepare(
          `INSERT INTO page_links (user_id, source_page_id, source_block_id, target_page_id)
           SELECT ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
           )`,
        )
        .bind(userId, pageId, blockId, targetId, userId, pageId),
    );
  }
  return statements;
}

export function copiedBlockStatements(db: D1Database, userId: UserId, pageId: string, blocks: readonly StoredBlock[], timestamp: number): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  for (const block of blocks) {
    statements.push(
      db
        .prepare(
          `INSERT INTO blocks (
             user_id, id, page_id, parent_block_id, sort_key, position, type, content_json, updated_at, version
           )
           SELECT ?, ?, ?, ?, ?, 0, ?, ?, ?, 1
           WHERE EXISTS (
             SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
           )`,
        )
        .bind(userId, block.id, pageId, block.parentBlockId, block.sortKey, block.type, block.contentJson, timestamp, userId, pageId),
      ...replaceBlockLinkStatements(db, userId, pageId, block.id, block.contentJson),
    );
  }
  return statements;
}

export function blockPlainText(contentJson: string): string {
  try {
    return extractBlockText(readBlockContent(JSON.parse(contentJson)).content);
  } catch {
    return "";
  }
}

/** 与页面写入放在同一事务中，页面和搜索索引一起成功或一起回滚。页面没有写入时不留索引。 */
export function indexWrittenPage(
  db: D1Database, userId: UserId, pageId: string, title: string | null, blocks: readonly StoredBlock[] = [],
): D1PreparedStatement[] {
  const upsert = (kind: SearchKind, docId: string, text: string) => {
    const indexed = indexText(text);
    if (indexed === "") return searchUpsert(db, userId, kind, docId, pageId, "");
    return db
      .prepare(
        `INSERT INTO search_docs (user_id, kind, doc_id, page_id, text)
         SELECT ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL)
         ON CONFLICT (user_id, kind, doc_id) DO UPDATE SET page_id = excluded.page_id, text = excluded.text`,
      )
      .bind(userId, kind, docId, pageId, indexed, userId, pageId);
  };
  return [
    ...(title === null ? [] : [upsert("page", pageId, title)]),
    ...blocks.map((block) => upsert("block", block.id, blockPlainText(block.contentJson))),
  ];
}

function trashRowsForBlock(
  db: D1Database,
  userId: UserId,
  databaseId: string,
  blockId: string,
  timestamp: number,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `DELETE FROM search_docs
         WHERE user_id = ? AND page_id IN (
           SELECT id FROM pages WHERE user_id = ? AND database_id = ? AND deleted_at IS NULL
         )`,
      )
      .bind(userId, userId, databaseId),
    db
      .prepare(
        `UPDATE pages
         SET deleted_at = ?, trashed_root = id, trash_block_id = ?, create_key = NULL, updated_at = ?, version = version + 1
         WHERE user_id = ? AND database_id = ? AND deleted_at IS NULL`,
      )
      .bind(timestamp, blockId, timestamp, userId, databaseId),
  ];
}

export async function restoreRowStatements(
  db: D1Database,
  userId: UserId,
  blockId: string,
  timestamp: number,
): Promise<D1PreparedStatement[]> {
  const rows = await db
    .prepare(
      `SELECT id, title FROM pages
       WHERE user_id = ? AND trash_block_id = ? AND deleted_at IS NOT NULL AND trashed_root = id`,
    )
    .bind(userId, blockId)
    .all<Row>();
  return [
    db
      .prepare(
        `UPDATE pages
         SET deleted_at = NULL, trashed_root = NULL, trash_block_id = NULL, updated_at = ?, version = version + 1
         WHERE user_id = ? AND trash_block_id = ? AND deleted_at IS NOT NULL AND trashed_root = id`,
      )
      .bind(timestamp, userId, blockId),
    ...rows.results.map((row) => searchUpsert(db, userId, "page", asText(row.id), asText(row.id), asText(row.title))),
  ];
}

function mapPageBlock(row: Row): PageBlock {
  const stored = readBlockContent(parseJson(row.content_json));
  return {
    id: asText(row.id),
    parentBlockId: asTextOrNull(row.parent_block_id),
    sortKey: asText(row.sort_key),
    type: asText(row.type),
    props: stored.props,
    content: stored.content,
    version: asInt(row.version),
    updatedAt: asIsoTime(row.updated_at),
  };
}

export function blockMethods(db: D1Database, userId: UserId, now: () => number) {
  return {
    async listPageBlocks(pageId, query) {
      const id = parseRowId(pageId);
      const page = await db
        .prepare("SELECT id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
        .bind(userId, id)
        .first<Row>();
      if (!page) {
        return null;
      }
      const { pageSize, start } = resolvePage(query, CURSOR_PARENT, CURSOR_SORT_KEY, CURSOR_ID);
      const [afterParent, afterKey, afterId] = start ?? ["", "", ""];
      const result = await db
        .prepare(
          `SELECT id, parent_block_id, sort_key, type, content_json, version, updated_at
           FROM blocks
           WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL
             AND (
               COALESCE(parent_block_id, '') > ?
               OR (
                 COALESCE(parent_block_id, '') = ?
                 AND (sort_key > ? OR (sort_key = ? AND id > ?))
               )
             )
           ORDER BY COALESCE(parent_block_id, ''), sort_key, id
           LIMIT ?`,
        )
        .bind(
          userId,
          id,
          afterParent,
          afterParent,
          afterKey,
          afterKey,
          afterId,
          pageSize + 1,
        )
        .all<Row>();
      return pageOf(result.results, pageSize, mapPageBlock, (row) =>
        encodeCursor(asTextOrNull(row.parent_block_id) ?? "", asText(row.sort_key), asText(row.id)),
      );
    },

    async applyBlockDiff(pageId, diff) {
      const id = parseRowId(pageId);
      const page = await db
        .prepare("SELECT id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
        .bind(userId, id)
        .first<Row>();
      if (!page) {
        return null;
      }
      const stored = await db
        .prepare(
          `SELECT id, parent_block_id, version, type, content_json, deleted_at
           FROM blocks
           WHERE user_id = ? AND page_id = ?`,
        )
        .bind(userId, id)
        .all<Row>();
      const storedById = new Map(stored.results.map((row) => [asText(row.id), row]));
      const existing = stored.results.map((row) => ({
        id: asText(row.id),
        parentBlockId: asTextOrNull(row.parent_block_id),
        type: asText(row.type),
        version: asInt(row.version),
        deleted: row.deleted_at !== null && row.deleted_at !== undefined,
      }));
      const opIds = [...diff.upserts.map((item) => item.id), ...diff.deletes.map((item) => item.id)];
      const foreign = new Set<string>();
      if (opIds.length > 0) {
        const placeholders = opIds.map(() => "?").join(", ");
        const others = await db
          .prepare(
            `SELECT id FROM blocks
             WHERE id IN (${placeholders}) AND NOT (user_id = ? AND page_id = ?)`,
          )
          .bind(...opIds, userId, id)
          .all<Row>();
        for (const row of others.results) {
          foreign.add(asText(row.id));
        }
      }
      const plan = planBlockDiff(existing, foreign, diff);
      if (!plan) {
        return null;
      }
      await assertFileReferences(db, userId, id, plan.upserts);
      await assertDatabaseBlocks(db, userId, id, plan.upserts);
      const timestamp = now();
      // A 0-row write still counts as batch success. This statement throws so D1 rolls the batch back.
      // Row trash is optional: an empty database changes 0 rows and must not trip this guard.
      const rollback = () =>
        db.prepare(
          `INSERT INTO blocks (user_id, id, page_id, position, type, content_json)
           SELECT NULL, NULL, NULL, NULL, NULL, NULL
           WHERE changes() = 0`,
        );
      const statements: D1PreparedStatement[] = [];
      for (const item of plan.deletes) {
        const stored = storedById.get(item.id);
        const databaseId = stored ? linkedDatabaseId({ type: asText(stored.type), contentJson: asText(stored.content_json) }) : null;
        if (databaseId) {
          statements.push(...trashRowsForBlock(db, userId, databaseId, item.id, timestamp));
        }
        statements.push(
          db
            .prepare(
              `UPDATE blocks
               SET deleted_at = ?, trashed_root = ?, version = version + 1
               WHERE user_id = ? AND page_id = ? AND id = ? AND version = ? AND deleted_at IS NULL`,
            )
            .bind(timestamp, item.trashedRoot, userId, id, item.id, item.baseVersion),
          rollback(),
          searchUpsert(db, userId, "block", item.id, id, ""),
        );
      }
      for (const item of plan.upserts) {
        if (item.restore) {
          if (item.type === "databaseBlock" && typeof item.props.databaseId === "string") {
            statements.push(...(await restoreRowStatements(db, userId, item.id, timestamp)));
          }
          statements.push(
            db
              .prepare(
                `UPDATE blocks
                 SET parent_block_id = ?, sort_key = ?, position = 0, type = ?, content_json = ?,
                     updated_at = ?, version = version + 1, deleted_at = NULL, trashed_root = NULL
                 WHERE user_id = ? AND page_id = ? AND id = ? AND version = ? AND deleted_at IS NOT NULL`,
              )
              .bind(
                item.parentBlockId,
                item.sortKey,
                item.type,
                item.contentJson,
                timestamp,
                userId,
                id,
                item.id,
                item.previousVersion,
              ),
            rollback(),
            searchUpsert(db, userId, "block", item.id, id, extractBlockText(item.content)),
            ...replaceBlockLinkStatements(db, userId, id, item.id, item.contentJson),
          );
          continue;
        }
        if (item.previousVersion === null) {
          statements.push(
            db
              .prepare(
                // Primary key is (user_id, id). This keeps another user's row with the same id from committing.
                `INSERT INTO blocks (
                   user_id, id, page_id, parent_block_id, sort_key, position, type, content_json, updated_at, version
                 )
                 SELECT ?, ?, ?, ?, ?, 0, ?, ?, ?, 1
                 WHERE NOT EXISTS (SELECT 1 FROM blocks WHERE id = ?)`,
              )
              .bind(
                userId,
                item.id,
                id,
                item.parentBlockId,
                item.sortKey,
                item.type,
                item.contentJson,
                timestamp,
                item.id,
              ),
            rollback(),
            searchUpsert(db, userId, "block", item.id, id, extractBlockText(item.content)),
            ...replaceBlockLinkStatements(db, userId, id, item.id, item.contentJson),
          );
          continue;
        }
        statements.push(
          db
            .prepare(
              `UPDATE blocks
               SET parent_block_id = ?, sort_key = ?, position = 0, type = ?, content_json = ?,
                   updated_at = ?, version = version + 1
               WHERE user_id = ? AND page_id = ? AND id = ? AND version = ?`,
            )
            .bind(
              item.parentBlockId,
              item.sortKey,
              item.type,
              item.contentJson,
              timestamp,
              userId,
              id,
              item.id,
              item.previousVersion,
            ),
          rollback(),
          searchUpsert(db, userId, "block", item.id, id, extractBlockText(item.content)),
          ...replaceBlockLinkStatements(db, userId, id, item.id, item.contentJson),
        );
      }
      await db.batch(statements);
      const updatedAt = new Date(timestamp).toISOString();
      return plan.upserts.map((item) => ({
        id: item.id,
        parentBlockId: item.parentBlockId,
        sortKey: item.sortKey,
        type: item.type,
        props: item.props,
        content: item.content,
        version: item.version,
        updatedAt,
      }));
    },
  } satisfies Partial<UserData>;
}

async function assertFileReferences(
  db: D1Database,
  userId: UserId,
  pageId: string,
  upserts: readonly PlannedUpsert[],
): Promise<void> {
  const linked = upserts.filter((item) => isFileBlockType(item.type));
  if (linked.length === 0) {
    return;
  }
  const marks = linked.map(() => "?").join(", ");
  const existing = await db
    .prepare(
      `SELECT id, type, content_json FROM blocks
       WHERE user_id = ? AND page_id = ? AND id IN (${marks})`,
    )
    .bind(userId, pageId, ...linked.map((item) => item.id))
    .all<Row>();
  const previous = new Map<string, { fileId: string; type: string; contentType: string }>();
  for (const row of existing.results) {
    const stored = readBlockContent(parseJson(row.content_json));
    if (typeof stored.props.fileId === "string") {
      previous.set(asText(row.id), {
        fileId: stored.props.fileId,
        type: asText(row.type),
        contentType: typeof stored.props.contentType === "string" ? stored.props.contentType : "",
      });
    }
  }
  for (const item of linked) {
    const fileId = typeof item.props.fileId === "string" ? item.props.fileId : "";
    const claimed = typeof item.props.contentType === "string" ? item.props.contentType : "";
    const prev = previous.get(item.id);
    const file = await db
      .prepare("SELECT content_type, status FROM files WHERE user_id = ? AND id = ?")
      .bind(userId, fileId)
      .first<Row>();
    if (prev && prev.fileId === fileId && prev.type === item.type && !file) {
      if (claimed !== prev.contentType) {
        throw new ValidationError("File reference is not allowed");
      }
      continue;
    }
    if (!file || file.status !== "ready" || claimed !== asText(file.content_type) || !fileReferenceAllowed(item.type, asText(file.content_type))) {
      throw new ValidationError("File reference is not allowed");
    }
  }
}

async function assertDatabaseBlocks(
  db: D1Database,
  userId: UserId,
  pageId: string,
  upserts: readonly PlannedUpsert[],
): Promise<void> {
  const linked = upserts.filter((item) => item.type === "databaseBlock");
  if (linked.length === 0) {
    return;
  }
  const marks = linked.map(() => "?").join(", ");
  const existing = await db
    .prepare(
      `SELECT id, content_json
       FROM blocks
       WHERE user_id = ? AND page_id = ? AND id IN (${marks})`,
    )
    .bind(userId, pageId, ...linked.map((item) => item.id))
    .all<Row>();
  const previous = new Map<string, string>();
  for (const row of existing.results) {
    const stored = readBlockContent(parseJson(row.content_json));
    if (typeof stored.props.databaseId === "string") {
      previous.set(asText(row.id), stored.props.databaseId);
    }
  }
  for (const item of linked) {
    const databaseId = typeof item.props.databaseId === "string" ? item.props.databaseId : "";
    if (previous.get(item.id) === databaseId) {
      continue;
    }
    const database = await db
      .prepare("SELECT placement, page_id FROM databases WHERE user_id = ? AND id = ?")
      .bind(userId, databaseId)
      .first<Row>();
    if (!database || database.placement !== "inline" || database.page_id !== pageId) {
      throw new ValidationError("Database block is not allowed");
    }
  }
}
