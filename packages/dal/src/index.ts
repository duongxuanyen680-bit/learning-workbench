import {
  MAX_RECORD_JSON_BYTES,
  ModuleDisabledError,
  ROW_ID_PATTERN,
  ValidationError,
  enableWritesInstalledFirst,
  extractBlockText,
  moduleTransition,
  parseAccent,
  parseRowId,
  planBlockDiff,
  readBlockContent,
  type AccentHex,
  type AccentPreference,
  type CursorPage,
  type DatabaseRow,
  type DatabaseViewRow,
  type ListQuery,
  type ModuleId,
  type ModuleRecords,
  type ModuleStatus,
  type ObjectStore,
  type PageBlock,
  type StoredRecord,
  type UserData,
  type UserId,
} from "@workbench/domain";
import { databaseMethods } from "./databases";
import { assertDatabaseBlocks, assertFileReferences, fileMethods, linkedDatabaseId } from "./files";
import { replaceBlockLinkStatements, restoreRowStatements, searchUpsert, trashRowsForBlock } from "./page-shared";
import { pageMethods, purgeExpiredPages } from "./pages";
import { reviewMethods } from "./review";
import { asInt, asText, encodeCursor, resolvePage, slicePage, type Row } from "./sql";

export { purgeExpiredPages };


function parseJson(value: unknown): unknown {
  return JSON.parse(asText(value));
}

function asStatus(value: unknown): ModuleStatus {
  if (value === "installed" || value === "enabled" || value === "disabled") {
    return value;
  }
  throw new Error("Unexpected module status");
}

function asAccent(value: unknown): AccentHex | null {
  if (value === null) {
    return null;
  }
  try {
    return parseAccent(value);
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new Error("Unexpected accent column");
    }
    throw error;
  }
}

// 80-character parent, 256-character sort key, 80-character id, and two separators encode to 558 characters.
const MAX_BLOCK_CURSOR = 768;

function blockCursor(parentId: string | null, sortKey: string, id: string): string {
  return encodeCursor(`${parentId ?? ""}\n${sortKey}\n${id}`);
}

function blockStart(query: ListQuery | undefined): {
  pageSize: number;
  parentId: string;
  sortKey: string;
  id: string;
} {
  const page = resolvePage(query, MAX_BLOCK_CURSOR);
  if (page.cursor === null) {
    return { pageSize: page.pageSize, parentId: "", sortKey: "", id: "" };
  }
  const parts = page.cursor.split("\n");
  if (parts.length !== 3) {
    throw new ValidationError("Invalid cursor");
  }
  const [parentId, sortKey, id] = parts;
  if (parentId === undefined || sortKey === undefined || id === undefined) {
    throw new ValidationError("Invalid cursor");
  }
  if (parentId !== "" && !ROW_ID_PATTERN.test(parentId)) {
    throw new ValidationError("Invalid cursor");
  }
  if (!/^[0-9A-Za-z]+$/.test(sortKey) || !ROW_ID_PATTERN.test(id)) {
    throw new ValidationError("Invalid cursor");
  }
  return { pageSize: page.pageSize, parentId, sortKey, id };
}

function mapPageBlock(row: Row): PageBlock {
  const stored = readBlockContent(parseJson(row.content_json));
  return {
    id: asText(row.id),
    parentBlockId: row.parent_block_id === null ? null : asText(row.parent_block_id),
    sortKey: asText(row.sort_key),
    type: asText(row.type),
    props: stored.props,
    content: stored.content,
    version: asInt(row.version),
    updatedAt: new Date(asInt(row.updated_at)).toISOString(),
  };
}

function storedJson(body: unknown): string {
  let text: string;
  try {
    const encoded = JSON.stringify(body);
    if (typeof encoded !== "string") {
      throw new ValidationError("Record body must be JSON");
    }
    text = encoded;
  } catch (error) {
    if (error instanceof ValidationError) {
      throw error;
    }
    throw new ValidationError("Record body must be JSON");
  }
  if (new TextEncoder().encode(text).byteLength > MAX_RECORD_JSON_BYTES) {
    throw new ValidationError("Record JSON is too large");
  }
  return text;
}

function mapRecord(row: Row): StoredRecord {
  return {
    id: asText(row.id),
    body: parseJson(row.body_json),
    updatedAt: new Date(asInt(row.updated_at)).toISOString(),
  };
}

export function forUser(db: D1Database, userId: UserId, objects: ObjectStore, now: () => number = Date.now): UserData {
  async function readStatus(moduleId: ModuleId): Promise<ModuleStatus> {
    const row = await db
      .prepare("SELECT status FROM user_modules WHERE user_id = ? AND module_id = ?")
      .bind(userId, moduleId)
      .first<Row>();
    if (!row) {
      return "absent";
    }
    return asStatus(row.status);
  }

  function records(moduleId: ModuleId): ModuleRecords {
    async function readOne(recordId: string): Promise<StoredRecord | null> {
      const row = await db
        .prepare(
          `SELECT id, body_json, updated_at
           FROM module_records
           WHERE user_id = ? AND module_id = ? AND id = ?`,
        )
        .bind(userId, moduleId, recordId)
        .first<Row>();
      return row ? mapRecord(row) : null;
    }

    return {
      async list(query) {
        const page = resolvePage(query);
        let after = "";
        if (page.cursor !== null) {
          after = parseRowId(page.cursor);
        }
        const result = await db
          .prepare(
            `SELECT id, body_json, updated_at
             FROM module_records
             WHERE user_id = ? AND module_id = ? AND id > ?
             ORDER BY id ASC
             LIMIT ?`,
          )
          .bind(userId, moduleId, after, page.pageSize + 1)
          .all<Row>();
        return slicePage(result.results.map(mapRecord), page.pageSize, (row) => encodeCursor(row.id));
      },

      async get(recordId) {
        return readOne(parseRowId(recordId));
      },

      async put(recordId, body) {
        const id = parseRowId(recordId);
        const bodyJson = storedJson(body);
        const updatedAt = Date.now();
        const written = await db
          .prepare(
            `INSERT INTO module_records (user_id, module_id, id, schema_version, body_json, updated_at)
             SELECT ?, ?, ?, schema_version, ?, ?
             FROM user_modules
             WHERE user_id = ? AND module_id = ? AND status = 'enabled'
             ON CONFLICT (user_id, module_id, id) DO UPDATE SET
               body_json = excluded.body_json,
               updated_at = excluded.updated_at,
               schema_version = excluded.schema_version`,
          )
          .bind(userId, moduleId, id, bodyJson, updatedAt, userId, moduleId)
          .run();
        if ((written.meta?.changes ?? 0) > 0) {
          const stored = await readOne(id);
          if (!stored) {
            throw new Error("Record write did not persist");
          }
          return stored;
        }
        if ((await readStatus(moduleId)) !== "enabled") {
          throw new ModuleDisabledError();
        }
        const stored = await readOne(id);
        if (stored && JSON.stringify(stored.body) === bodyJson) {
          return stored;
        }
        throw new Error("Record write did not persist");
      },

      async remove(recordId) {
        const id = parseRowId(recordId);
        const removed = await db
          .prepare(
            `DELETE FROM module_records
             WHERE user_id = ? AND module_id = ? AND id = ?
             AND EXISTS (
               SELECT 1 FROM user_modules
               WHERE user_modules.user_id = module_records.user_id
                 AND user_modules.module_id = module_records.module_id
                 AND user_modules.status = 'enabled'
             )`,
          )
          .bind(userId, moduleId, id)
          .run();
        if ((removed.meta?.changes ?? 0) > 0) {
          return true;
        }
        if ((await readStatus(moduleId)) !== "enabled") {
          throw new ModuleDisabledError();
        }
        return false;
      },
    };
  }

  async function listById<T>(
    sql: string,
    binds: unknown[],
    query: ListQuery | undefined,
    map: (row: Row) => T,
    cursorOf: (row: T) => string,
  ): Promise<CursorPage<T>> {
    const page = resolvePage(query);
    let after = "";
    if (page.cursor !== null) {
      after = parseRowId(page.cursor);
    }
    const result = await db
      .prepare(sql)
      .bind(...binds, after, page.pageSize + 1)
      .all<Row>();
    return slicePage(result.results.map(map), page.pageSize, cursorOf);
  }

  function positionCursor(position: number, id: string): string {
    return encodeCursor(`${position}\n${id}`);
  }

  function positionStart(query: ListQuery | undefined): { pageSize: number; position: number; id: string } {
    const page = resolvePage(query);
    if (page.cursor === null) {
      return { pageSize: page.pageSize, position: -1, id: "" };
    }
    const splitAt = page.cursor.indexOf("\n");
    if (splitAt <= 0) {
      throw new ValidationError("Invalid cursor");
    }
    const positionText = page.cursor.slice(0, splitAt);
    const id = page.cursor.slice(splitAt + 1);
    if (!/^[0-9]+$/.test(positionText)) {
      throw new ValidationError("Invalid cursor");
    }
    return { pageSize: page.pageSize, position: Number(positionText), id: parseRowId(id) };
  }

  async function preference(): Promise<AccentPreference> {
    const row = await db.prepare("SELECT accent FROM users WHERE id = ?").bind(userId).first<Row>();
    if (!row) {
      throw new Error("User is missing");
    }
    return { accent: asAccent(row.accent) };
  }

  async function setAccent(accent: AccentHex | null): Promise<AccentPreference> {
    const written = await db.prepare("UPDATE users SET accent = ? WHERE id = ?").bind(accent, userId).run();
    if ((written.meta?.changes ?? 0) > 0) {
      return { accent };
    }
    const stored = await preference();
    if (stored.accent !== accent) {
      throw new Error("Accent write did not persist");
    }
    return stored;
  }

  const pages = pageMethods(db, userId, objects, now);

  return {
    moduleState: readStatus,
    preference,
    setAccent,

    async enable(moduleId, version) {
      const current = await readStatus(moduleId);
      const next = moduleTransition(current, "enable");
      if (next === current) {
        return current;
      }
      if (enableWritesInstalledFirst(current)) {
        await db.batch([
          db
            .prepare(
              `INSERT INTO user_modules (user_id, module_id, status, schema_version)
               VALUES (?, ?, 'installed', ?)
               ON CONFLICT (user_id, module_id) DO NOTHING`,
            )
            .bind(userId, moduleId, version),
          db
            .prepare(
              `UPDATE user_modules SET status = 'enabled'
               WHERE user_id = ? AND module_id = ?`,
            )
            .bind(userId, moduleId),
        ]);
        return next;
      }
      await db
        .prepare(
          `UPDATE user_modules SET status = 'enabled'
           WHERE user_id = ? AND module_id = ?`,
        )
        .bind(userId, moduleId)
        .run();
      return next;
    },

    async disable(moduleId) {
      const current = await readStatus(moduleId);
      const next = moduleTransition(current, "disable");
      if (next === current) {
        return current;
      }
      await db
        .prepare(
          `UPDATE user_modules SET status = 'disabled'
           WHERE user_id = ? AND module_id = ?`,
        )
        .bind(userId, moduleId)
        .run();
      return next;
    },

    records,

    async listPages(query) {
      const start = positionStart(query);
      const result = await db
        .prepare(
          `SELECT id, parent_id, position
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL
             AND (position > ? OR (position = ? AND id > ?))
           ORDER BY position ASC, id ASC
           LIMIT ?`,
        )
        .bind(userId, start.position, start.position, start.id, start.pageSize + 1)
        .all<Row>();
      return slicePage(
        result.results.map((row) => ({
          id: asText(row.id),
          parentId: row.parent_id === null ? null : asText(row.parent_id),
          position: asInt(row.position),
        })),
        start.pageSize,
        (row) => positionCursor(row.position, row.id),
      );
    },

    async listBlocks(pageId, query) {
      const id = parseRowId(pageId);
      const start = positionStart(query);
      const result = await db
        .prepare(
          `SELECT id, page_id, position, type, content_json
           FROM blocks
           WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL
             AND (position > ? OR (position = ? AND id > ?))
           ORDER BY position ASC, id ASC
           LIMIT ?`,
        )
        .bind(userId, id, start.position, start.position, start.id, start.pageSize + 1)
        .all<Row>();
      return slicePage(
        result.results.map((row) => ({
          id: asText(row.id),
          pageId: asText(row.page_id),
          position: asInt(row.position),
          type: asText(row.type),
          content: parseJson(row.content_json),
        })),
        start.pageSize,
        (row) => positionCursor(row.position, row.id),
      );
    },

    async listPageBlocks(pageId, query) {
      const id = parseRowId(pageId);
      const page = await db
        .prepare("SELECT id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
        .bind(userId, id)
        .first<Row>();
      if (!page) {
        return null;
      }
      const start = blockStart(query);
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
          start.parentId,
          start.parentId,
          start.sortKey,
          start.sortKey,
          start.id,
          start.pageSize + 1,
        )
        .all<Row>();
      return slicePage(result.results.map(mapPageBlock), start.pageSize, (row) =>
        blockCursor(row.parentBlockId, row.sortKey, row.id),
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
        parentBlockId: row.parent_block_id === null ? null : asText(row.parent_block_id),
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
        const databaseId = stored ? linkedDatabaseId(asText(stored.type), asText(stored.content_json)) : null;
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

    listDatabases(query) {
      return listById(
        `SELECT id FROM databases
         WHERE user_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
        [userId],
        query,
        (row): DatabaseRow => ({ id: asText(row.id) }),
        (row) => encodeCursor(row.id),
      );
    },

    listDatabaseViews(databaseId, query) {
      const id = parseRowId(databaseId);
      return listById(
        `SELECT id, database_id, type, config_json
         FROM database_views
         WHERE user_id = ? AND database_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
        [userId, id],
        query,
        (row): DatabaseViewRow => ({
          id: asText(row.id),
          databaseId: asText(row.database_id),
          type: asText(row.type),
          config: parseJson(row.config_json),
        }),
        (row) => encodeCursor(row.id),
      );
    },

    ...pages,
    ...databaseMethods(db, userId, objects, now, pages.trashPage),
    ...reviewMethods(db, userId, now),
    ...fileMethods(db, userId, objects, now),
  };
}
