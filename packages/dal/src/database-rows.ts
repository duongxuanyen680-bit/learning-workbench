import {
  ConflictError,
  ValidationError,
  toPublicRow,
  sortKeyBetween,
  encodeCell,
  MAX_RELATION_LINKS,
  parseRowId,
  orderRows,
  type UserId,
  type LivePage,
  type DatabaseProperty,
  type DatabaseQueryRow,
  type CellRequest,
  type ListQuery,
  type CursorPage,
  type UserData,
} from "@workbench/domain";
import { liveBlocks, copiedBlockStatements, indexWrittenPage, type StoredBlock } from "./blocks";
import { loadRows, computedTable } from "./database-table";
import { visibleDatabase, propertyRows, storedView } from "./databases";
import { assertCopyLimit, copyBlocks } from "./page-copy";
import { LIVE_COLUMNS, livePage } from "./pages";
import { resolvePage, CURSOR_ID, encodeCursor } from "./paging";
import { asText, parseIdList, type Row } from "./rows";
import { isCreateKeyConflict, chunks, BIND_CHUNK, rollbackGuard } from "./statements";
import { movePageToTrash } from "./trash";

function liveCreateKeyRow(db: D1Database, userId: UserId, databaseId: string, createKey: string) {
  return db
    .prepare(
      `SELECT ${LIVE_COLUMNS}
       FROM pages
       WHERE user_id = ? AND database_id = ? AND create_key = ? AND deleted_at IS NULL`,
    )
    .bind(userId, databaseId, createKey)
    .first<Row>();
}

function pageForCreateKey(row: Row | null, title: string): LivePage {
  if (!row) {
    // The unique index fired, but the live row is gone. Do not insert a second copy.
    throw new ConflictError("Create key is in progress");
  }
  if (asText(row.title) !== title) {
    throw new ValidationError("Idempotency key was reused with a different title");
  }
  return livePage(row);
}

function assertTemplateBlocks(blocks: readonly StoredBlock[]): void {
  if (blocks.some((block) => block.type === "databaseBlock")) {
    throw new ValidationError("Database block is not allowed");
  }
  assertCopyLimit(blocks);
}

async function databaseRow(db: D1Database, userId: UserId, now: () => number, databaseId: string, pageId: string, properties: readonly DatabaseProperty[]): Promise<DatabaseQueryRow | null> {
  const loaded = await loadRows(db, userId, databaseId, properties, pageId);
  const row = loaded.find((item) => item.id === pageId);
  if (!row) {
    return null;
  }
  const computed = await computedTable(db, userId, now, databaseId, properties, loaded);
  return toPublicRow(row, properties, computed.get(row.id));
}

export function databaseRowMethods(db: D1Database, userId: UserId, now: () => number) {
  return {
    async createDatabaseRow(
      databaseId: string,
      title: string,
      createKey: string | null,
      templateId: string | null = null,
    ): Promise<LivePage | null> {
      const database = await visibleDatabase(db, userId, databaseId);
      if (!database) {
        return null;
      }
      if (createKey !== null) {
        const claimed = await liveCreateKeyRow(db, userId, databaseId, createKey);
        if (claimed) {
          return pageForCreateKey(claimed, title);
        }
      }
      let templateBlocks: StoredBlock[] | null = null;
      if (templateId !== null) {
        const template = await db
          .prepare(
            `SELECT id
             FROM pages
             WHERE user_id = ? AND id = ? AND database_id = ? AND deleted_at IS NULL AND is_template = 1`,
          )
          .bind(userId, templateId, databaseId)
          .first<Row>();
        if (!template) {
          return null;
        }
        templateBlocks = await liveBlocks(db, userId, templateId);
        assertTemplateBlocks(templateBlocks);
      }
      for (let attempt = 0; attempt < 5; attempt += 1) {
        const id = crypto.randomUUID();
        const upper = await db
          .prepare(
            `SELECT sort_key AS key
             FROM pages
             WHERE user_id = ? AND deleted_at IS NULL AND id != ?
               AND parent_id = ?
             ORDER BY sort_key DESC
             LIMIT 1`,
          )
          .bind(userId, id, database.pageId)
          .first<Row>();
        const sortKey = sortKeyBetween(upper ? asText(upper.key) : null, null);
        const timestamp = now();
        try {
          const insertRow = db
            .prepare(
              `INSERT INTO pages (
                 user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
                 created_at, updated_at, version, database_id, create_key
               )
               SELECT ?, ?, ?, 0, ?, NULL, 0, ?, ?, ?, 1, ?, ?
               WHERE EXISTS (
                 SELECT 1 FROM databases AS owned
                 JOIN pages AS host
                   ON host.user_id = owned.user_id
                  AND host.id = owned.page_id
                  AND host.deleted_at IS NULL
                 WHERE owned.user_id = ? AND owned.id = ? AND owned.placement IN ('page', 'inline')
               )
               AND NOT EXISTS (
                 SELECT 1 FROM pages
                 WHERE user_id = ? AND deleted_at IS NULL AND parent_id = ? AND sort_key = ?
               )
               RETURNING ${LIVE_COLUMNS}`,
            )
            .bind(
              userId,
              id,
              database.pageId,
              title,
              sortKey,
              timestamp,
              timestamp,
              databaseId,
              createKey,
              userId,
              databaseId,
              userId,
              database.pageId,
              sortKey,
            );
          let row: Row | undefined;
          if (templateBlocks === null || templateId === null) {
            const inserted = await insertRow.all<Row>();
            row = inserted.results[0];
          } else {
            const copied = copyBlocks(templateBlocks, templateId, id);
            const inserted = await db.batch<Row>([
              insertRow,
              db
                .prepare(
                  `INSERT INTO page_properties (user_id, page_id, property_id, value_json)
                   SELECT ?, ?, property_id, value_json
                   FROM page_properties
                   WHERE user_id = ? AND page_id = ?
                     AND EXISTS (
                       SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
                     )`,
                )
                .bind(userId, id, userId, templateId, userId, id),
              ...copiedBlockStatements(db, userId, id, copied, timestamp),
              ...indexWrittenPage(db, userId, id, null, copied),
            ]);
            row = inserted[0]?.results[0];
          }
          if (row) {
            return livePage(row);
          }
        } catch (error) {
          if (createKey !== null && isCreateKeyConflict(error)) {
            return pageForCreateKey(await liveCreateKeyRow(db, userId, databaseId, createKey), title);
          }
          throw error;
        }
        if (!(await visibleDatabase(db, userId, databaseId))) {
          return null;
        }
        if (createKey !== null) {
          const claimed = await liveCreateKeyRow(db, userId, databaseId, createKey);
          if (claimed) {
            return pageForCreateKey(claimed, title);
          }
        }
      }
      throw new ConflictError("Row was not created");
    },

    async trashDatabaseRow(databaseId: string, pageId: string): Promise<boolean> {
      const row = await db
        .prepare(
          `SELECT id
           FROM pages
           WHERE user_id = ? AND id = ? AND database_id = ? AND deleted_at IS NULL`,
        )
        .bind(userId, pageId, databaseId)
        .first<Row>();
      if (!row || !(await visibleDatabase(db, userId, databaseId))) {
        return false;
      }
      return movePageToTrash(db, userId, now, pageId);
    },

    async setDatabaseCell(databaseId: string, pageId: string, input: CellRequest): Promise<DatabaseQueryRow | null> {
      if (!(await visibleDatabase(db, userId, databaseId))) {
        return null;
      }
      const properties = await propertyRows(db, userId, databaseId);
      const property = properties.find((item) => item.id === input.propertyId);
      if (!property) {
        return null;
      }
      const page = await db
        .prepare(
          `SELECT id
           FROM pages
           WHERE user_id = ? AND id = ? AND database_id = ? AND deleted_at IS NULL`,
        )
        .bind(userId, pageId, databaseId)
        .first<Row>();
      if (!page) {
        return null;
      }
      const encoded = encodeCell(property, input.value);
      if (encoded.fileId !== null) {
        const file = await db
          .prepare("SELECT id FROM files WHERE user_id = ? AND id = ? AND status = 'ready'")
          .bind(userId, encoded.fileId)
          .first<Row>();
        if (!file) {
          throw new ValidationError("Invalid property value");
        }
      }
      const timestamp = now();
      const reverseWrites = [];
      if (property.type === "relation") {
        if (!property.relation) {
          throw new ValidationError("Invalid property value");
        }
        const nextIds = encoded.clear ? [] : parseIdList(encoded.json);
        if (nextIds.length > 0) {
          const found = new Set<string>();
          for (const chunk of chunks(nextIds, BIND_CHUNK)) {
            const marks = chunk.map(() => "?").join(", ");
            const result = await db
              .prepare(
                `SELECT id
                 FROM pages
                 WHERE user_id = ? AND database_id = ? AND deleted_at IS NULL AND id IN (${marks})`,
              )
              .bind(userId, property.relation.targetDatabaseId, ...chunk)
              .all<Row>();
            for (const row of result.results) {
              found.add(asText(row.id));
            }
          }
          if (found.size !== nextIds.length) {
            throw new ValidationError("Invalid property value");
          }
        }
        if (property.relation.twoWay && property.relation.reversePropertyId) {
          const currentCell = await db
            .prepare(
              `SELECT value_json
               FROM page_properties
               WHERE user_id = ? AND page_id = ? AND property_id = ?`,
            )
            .bind(userId, pageId, property.id)
            .first<Row>();
          const currentIds = currentCell ? parseIdList(currentCell.value_json) : [];
          const currentSet = new Set(currentIds);
          const nextSet = new Set(nextIds);
          const added = nextIds.filter((item) => !currentSet.has(item));
          const removed = currentIds.filter((item) => !nextSet.has(item));
          const reverseId = property.relation.reversePropertyId;
          const others = [...new Set([...added, ...removed])].filter((item) => !(item === pageId && reverseId === property.id));
          const existing = new Map<string, string[]>();
          for (const chunk of chunks(others, BIND_CHUNK)) {
            const marks = chunk.map(() => "?").join(", ");
            const result = await db
              .prepare(
                `SELECT page_id, value_json
                 FROM page_properties
                 WHERE user_id = ? AND property_id = ? AND page_id IN (${marks})`,
              )
              .bind(userId, reverseId, ...chunk)
              .all<Row>();
            for (const row of result.results) {
              existing.set(asText(row.page_id), parseIdList(row.value_json));
            }
          }
          for (const otherId of others) {
            let list = existing.get(otherId) ?? [];
            if (added.includes(otherId) && !list.includes(pageId)) {
              list = [...list, pageId];
            }
            if (removed.includes(otherId)) {
              list = list.filter((item) => item !== pageId);
            }
            if (list.length > MAX_RELATION_LINKS) {
              throw new ValidationError("Invalid property value");
            }
            const previous = existing.get(otherId) ?? [];
            if (JSON.stringify(list) === JSON.stringify(previous)) {
              continue;
            }
            reverseWrites.push(
              db
                .prepare(
                  `INSERT INTO page_properties (user_id, page_id, property_id, value_json)
                   VALUES (?, ?, ?, ?)
                   ON CONFLICT (user_id, page_id, property_id) DO UPDATE SET value_json = excluded.value_json`,
                )
                .bind(userId, otherId, reverseId, JSON.stringify(list)),
              db
                .prepare(
                  `UPDATE pages
                   SET updated_at = ?, version = version + 1
                   WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
                )
                .bind(timestamp, userId, otherId),
            );
          }
        }
      }
      // D1 rejects a data-modifying CTE (WITH ... UPDATE). batch is the local transaction.
      // The guard aborts the batch when the page update matches nothing, so the cell write cannot commit alone.
      const touch = db
        .prepare(
          `UPDATE pages
           SET updated_at = ?, version = version + 1
           WHERE user_id = ? AND id = ? AND database_id = ? AND deleted_at IS NULL
           RETURNING id`,
        )
        .bind(timestamp, userId, pageId, databaseId);
      const write = encoded.clear
        ? db
            .prepare(
              `DELETE FROM page_properties
               WHERE user_id = ? AND property_id = ? AND page_id = ?`,
            )
            .bind(userId, property.id, pageId)
        : db
            .prepare(
              `INSERT INTO page_properties (user_id, page_id, property_id, value_json)
               VALUES (?, ?, ?, ?)
               ON CONFLICT (user_id, page_id, property_id) DO UPDATE SET value_json = excluded.value_json`,
            )
            .bind(userId, pageId, property.id, encoded.json);
      let touched: D1Result<Row>[];
      try {
        touched = await db.batch([touch, rollbackGuard(db), write, ...reverseWrites]);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (/constraint failed/i.test(message)) {
          return null;
        }
        throw error;
      }
      if (!touched[0]?.results[0]) {
        return null;
      }
      return databaseRow(db, userId, now, databaseId, pageId, properties);
    },

    async queryDatabase(databaseId: string, query?: ListQuery): Promise<CursorPage<DatabaseQueryRow> | null> {
      const id = parseRowId(databaseId);
      if (!(await visibleDatabase(db, userId, id))) {
        return null;
      }
      const page = resolvePage(query, CURSOR_ID);
      const properties = await propertyRows(db, userId, id);
      const view = await storedView(db, userId, id, properties);
      const loaded = await loadRows(db, userId, id, properties);
      const computed = await computedTable(db, userId, now, id, properties, loaded);
      const ordered = orderRows(loaded, properties, query?.unfiltered ? { filters: [], sorts: [] } : view.config, computed);
      let start = 0;
      if (page.start !== null) {
        const [after] = page.start;
        const index = ordered.findIndex((row) => row.id === after);
        if (index < 0) {
          throw new ValidationError("Invalid cursor");
        }
        start = index + 1;
      }
      const slice = ordered.slice(start, start + page.pageSize);
      const last = slice[slice.length - 1];
      return {
        items: slice.map((row) => toPublicRow(row, properties, computed.get(row.id))),
        nextCursor: start + page.pageSize < ordered.length && last ? encodeCursor(last.id) : null,
      };
    },
  } satisfies Partial<UserData>;
}
