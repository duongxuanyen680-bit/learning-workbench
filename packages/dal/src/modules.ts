import {
  ValidationError,
  MAX_RECORD_JSON_BYTES,
  parseRowId,
  ModuleDisabledError,
  moduleTransition,
  enableWritesInstalledFirst,
  type ModuleStatus,
  type StoredRecord,
  type UserId,
  type ModuleId,
  type ModuleRecords,
  type UserData,
} from "@workbench/domain";
import { resolvePage, CURSOR_ID, pageOf, encodeCursor } from "./paging";
import { asText, parseJson, asIsoTime, type Row } from "./rows";

function asStatus(value: unknown): ModuleStatus {
  if (value === "installed" || value === "enabled" || value === "disabled") {
    return value;
  }
  throw new Error("Unexpected module status");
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
    updatedAt: asIsoTime(row.updated_at),
  };
}

async function moduleStatus(db: D1Database, userId: UserId, moduleId: ModuleId): Promise<ModuleStatus> {
  const row = await db
    .prepare("SELECT status FROM user_modules WHERE user_id = ? AND module_id = ?")
    .bind(userId, moduleId)
    .first<Row>();
  if (!row) {
    return "absent";
  }
  return asStatus(row.status);
}

export function moduleMethods(db: D1Database, userId: UserId) {
  return {
    moduleState: (moduleId: ModuleId) => moduleStatus(db, userId, moduleId),

    async enable(moduleId, version) {
      const current = await moduleStatus(db, userId, moduleId);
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
      const current = await moduleStatus(db, userId, moduleId);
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

    records(moduleId: ModuleId): ModuleRecords {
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
          const page = resolvePage(query, CURSOR_ID);
          const [after] = page.start ?? [""];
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
          return pageOf(result.results, page.pageSize, mapRecord, (row) => encodeCursor(asText(row.id)));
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
          if ((await moduleStatus(db, userId, moduleId)) !== "enabled") {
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
          if ((await moduleStatus(db, userId, moduleId)) !== "enabled") {
            throw new ModuleDisabledError();
          }
          return false;
        },
      };
    },
  } satisfies Partial<UserData>;
}
