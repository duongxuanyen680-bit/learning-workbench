import {
  parseRowId,
  orderRows,
  toPublicRow,
  databaseToCsv,
  CSV_EXPORT_NOTE,
  sortKeyBetween,
  ConflictError,
  ValidationError,
  planCsvImport,
  type CsvPlannedCell,
  type UserId,
  type CsvPlannedRow,
  type UserData,
} from "@workbench/domain";
import { loadRows, computedTable } from "./database-table";
import { visibleDatabase, propertyRows } from "./databases";
import { sha256Hex } from "./digest";
import { asText, type Row } from "./rows";
import { isCreateKeyConflict, chunks } from "./statements";

function isCsvImportConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /csv_imports/i.test(message) && /unique/i.test(message);
}

function samePlannedCells(stored: ReadonlyMap<string, string>, cells: readonly CsvPlannedCell[]): boolean {
  for (const cell of cells) {
    const value = stored.get(cell.propertyId);
    if (cell.clear) {
      if (value !== undefined) {
        return false;
      }
    } else if (value !== cell.json) {
      return false;
    }
  }
  return true;
}

export async function databaseCsv(db: D1Database, userId: UserId, now: () => number, databaseId: string): Promise<{ csv: string; note: string } | null> {
  const id = parseRowId(databaseId);
  if (!(await visibleDatabase(db, userId, id))) {
    return null;
  }
  const properties = await propertyRows(db, userId, id);
  const loaded = await loadRows(db, userId, id, properties);
  const computed = await computedTable(db, userId, now, id, properties, loaded);
  const ordered = orderRows(loaded, properties, { filters: [], sorts: [] }, computed);
  const rows = ordered.map((row) => toPublicRow(row, properties, computed.get(row.id)));
  return { csv: databaseToCsv(properties, rows), note: CSV_EXPORT_NOTE };
}

async function insertCsvRow(
  db: D1Database,
  userId: UserId,
  now: () => number,
  database: { id: string; pageId: string },
  plan: CsvPlannedRow,
  createKey: string,
): Promise<string> {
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
         RETURNING id`,
      )
      .bind(
        userId,
        id,
        database.pageId,
        plan.title,
        sortKey,
        timestamp,
        timestamp,
        database.id,
        createKey,
        userId,
        database.id,
        userId,
        database.pageId,
        sortKey,
      );
    const writes = plan.cells
      .filter((cell) => !cell.clear && cell.json !== null)
      .map((cell) =>
        db
          .prepare(
            `INSERT INTO page_properties (user_id, page_id, property_id, value_json)
             VALUES (?, ?, ?, ?)`,
          )
          .bind(userId, id, cell.propertyId, cell.json),
      );
    try {
      const inserted = await db.batch<Row>([insertRow, ...writes]);
      const row = inserted[0]?.results[0];
      if (row) {
        return asText(row.id);
      }
    } catch (error) {
      if (!isCreateKeyConflict(error)) {
        throw error;
      }
      const claimed = await db
        .prepare(
          `SELECT id, title
           FROM pages
           WHERE user_id = ? AND database_id = ? AND create_key = ? AND deleted_at IS NULL`,
        )
        .bind(userId, database.id, createKey)
        .first<Row>();
      if (!claimed) {
        throw new ConflictError("Create key is in progress");
      }
      const cellResult = await db
        .prepare(
          `SELECT property_id, value_json
           FROM page_properties
           WHERE user_id = ? AND page_id = ?`,
        )
        .bind(userId, asText(claimed.id))
        .all<Row>();
      const cells = new Map<string, string>();
      for (const cell of cellResult.results) {
        cells.set(asText(cell.property_id), asText(cell.value_json));
      }
      if (asText(claimed.title) !== plan.title || !samePlannedCells(cells, plan.cells)) {
        throw new ValidationError("Idempotency key was reused with a different import");
      }
      return asText(claimed.id);
    }
  }
  throw new ConflictError("Row was not created");
}

export function csvMethods(db: D1Database, userId: UserId, now: () => number) {
  return {
    databaseCsv: (databaseId: string) => databaseCsv(db, userId, now, databaseId),

    async importDatabaseCsv(databaseId: string, csv: string, createKey: string): Promise<{ rowIds: string[] } | null> {
      const database = await visibleDatabase(db, userId, databaseId);
      if (!database) {
        return null;
      }
      const properties = await propertyRows(db, userId, database.id);
      const planned = planCsvImport(csv, properties);
      const fingerprint = await sha256Hex(csv);
      const prefix = `csv:${createKey}:`;
      const stored = await db
        .prepare(
          `SELECT id, title, create_key
           FROM pages
           WHERE user_id = ? AND database_id = ? AND deleted_at IS NULL
             AND create_key >= ? AND create_key < ?`,
        )
        .bind(userId, database.id, prefix, `csv:${createKey};`)
        .all<Row>();
      const existing = new Map<string, { id: string; title: string }>();
      for (const row of stored.results) {
        existing.set(asText(row.create_key), { id: asText(row.id), title: asText(row.title) });
      }
      const storedCells = new Map<string, Map<string, string>>();
      const existingIds = [...existing.values()].map((row) => row.id);
      for (const group of chunks(existingIds, 40)) {
        const marks = group.map(() => "?").join(", ");
        const result = await db
          .prepare(
            `SELECT page_id, property_id, value_json
             FROM page_properties
             WHERE user_id = ? AND page_id IN (${marks})`,
          )
          .bind(userId, ...group)
          .all<Row>();
        for (const row of result.results) {
          const pageId = asText(row.page_id);
          const bucket = storedCells.get(pageId) ?? new Map<string, string>();
          bucket.set(asText(row.property_id), asText(row.value_json));
          storedCells.set(pageId, bucket);
        }
      }
      const reused = "Idempotency key was reused with a different import";
      const record = await db
        .prepare(
          `SELECT body_hash
           FROM csv_imports
           WHERE user_id = ? AND database_id = ? AND create_key = ?`,
        )
        .bind(userId, database.id, createKey)
        .first<Row>();
      const contentMatches = (index: number): boolean => {
        const plan = planned[index];
        const found = existing.get(`${prefix}${index + 1}`);
        if (!plan || !found) {
          return false;
        }
        const cells = storedCells.get(found.id) ?? new Map<string, string>();
        return found.title === plan.title && samePlannedCells(cells, plan.cells);
      };
      if (record) {
        if (asText(record.body_hash) !== fingerprint) {
          throw new ValidationError(reused);
        }
        for (let index = 0; index < planned.length; index += 1) {
          const found = existing.get(`${prefix}${index + 1}`);
          if (found && !contentMatches(index)) {
            throw new ValidationError(reused);
          }
        }
      } else {
        if (existing.size > 0) {
          if (existing.size !== planned.length) {
            throw new ValidationError(reused);
          }
          for (let index = 0; index < planned.length; index += 1) {
            if (!contentMatches(index)) {
              throw new ValidationError(reused);
            }
          }
        }
        try {
          await db
            .prepare(
              `INSERT INTO csv_imports (user_id, database_id, create_key, body_hash)
               VALUES (?, ?, ?, ?)`,
            )
            .bind(userId, database.id, createKey, fingerprint)
            .run();
        } catch (error) {
          if (!isCsvImportConflict(error)) {
            throw error;
          }
          const again = await db
            .prepare(
              `SELECT body_hash
               FROM csv_imports
               WHERE user_id = ? AND database_id = ? AND create_key = ?`,
            )
            .bind(userId, database.id, createKey)
            .first<Row>();
          if (!again || asText(again.body_hash) !== fingerprint) {
            throw new ValidationError(reused);
          }
        }
      }
      const rowIds: string[] = [];
      for (let index = 0; index < planned.length; index += 1) {
        const plan = planned[index];
        const key = `${prefix}${index + 1}`;
        const found = existing.get(key);
        if (!plan) {
          continue;
        }
        if (found) {
          rowIds.push(found.id);
          continue;
        }
        rowIds.push(await insertCsvRow(db, userId, now, database, plan, key));
      }
      return { rowIds };
    },
  } satisfies Partial<UserData>;
}
