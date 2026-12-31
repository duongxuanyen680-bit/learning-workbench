import {
  MAX_FORMULA_HOPS,
  projectComputedCells,
  cellFromJson,
  type LoadedRow,
  type FormulaRow,
  type FormulaCell,
  type UserId,
  type DatabaseProperty,
  type FormulaDatabase,
  type PublicCell,
} from "@workbench/domain";
import { propertyRows } from "./databases";
import { asText, asTextOrNull, asInt, type Row } from "./rows";
import { chunks, BIND_CHUNK } from "./statements";

function formulaRow(row: LoadedRow, databaseId: string): FormulaRow {
  const cells = new Map<string, FormulaCell>();
  for (const [id, cell] of row.cells) {
    if (cell.kind === "file") {
      cells.set(id, { kind: "file", name: cell.name });
    } else {
      cells.set(id, cell);
    }
  }
  return {
    id: row.id,
    title: row.title,
    databaseId,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
    cells,
  };
}

async function livePageTitles(db: D1Database, userId: UserId, ids: readonly string[]): Promise<Map<string, { title: string; databaseId: string }>> {
  const live = new Map<string, { title: string; databaseId: string }>();
  for (const chunk of chunks(ids, BIND_CHUNK)) {
    const marks = chunk.map(() => "?").join(", ");
    const result = await db
      .prepare(
        `SELECT id, title, database_id
         FROM pages
         WHERE user_id = ? AND deleted_at IS NULL AND database_id IS NOT NULL AND id IN (${marks})`,
      )
      .bind(userId, ...chunk)
      .all<Row>();
    for (const row of result.results) {
      if (row.database_id === null || row.database_id === undefined) {
        continue;
      }
      live.set(asText(row.id), { title: asText(row.title), databaseId: asText(row.database_id) });
    }
  }
  return live;
}

async function bundleOf(databaseId: string, properties: readonly DatabaseProperty[], rows: readonly LoadedRow[]): Promise<FormulaDatabase> {
  return { id: databaseId, properties, rows: rows.map((row) => formulaRow(row, databaseId)) };
}

async function formulaTables(db: D1Database, userId: UserId, databaseId: string, properties: readonly DatabaseProperty[], rows: readonly LoadedRow[]) {
  const bundles = new Map<string, FormulaDatabase>();
  bundles.set(databaseId, await bundleOf(databaseId, properties, rows));
  const hopCycles = new Set<string>();
  const queued = new Set<string>([databaseId]);
  const queue: { id: string; depth: number }[] = [];
  function enqueue(bundle: FormulaDatabase, depth: number) {
    for (const property of bundle.properties) {
      if (property.type !== "rollup" || !property.rollup) {
        continue;
      }
      const relation = bundle.properties.find((item) => item.id === property.rollup?.relationPropertyId);
      const targetDatabaseId = relation?.relation?.targetDatabaseId;
      if (!targetDatabaseId) {
        continue;
      }
      if (depth + 1 > MAX_FORMULA_HOPS) {
        hopCycles.add(property.id);
        continue;
      }
      if (!queued.has(targetDatabaseId)) {
        queued.add(targetDatabaseId);
        queue.push({ id: targetDatabaseId, depth: depth + 1 });
      }
    }
  }
  enqueue(bundles.get(databaseId)!, 0);
  while (queue.length > 0) {
    const next = queue.shift();
    if (!next || bundles.has(next.id)) {
      continue;
    }
    const nextProperties = await propertyRows(db, userId, next.id);
    const nextRows = await loadRows(db, userId, next.id, nextProperties);
    const bundle = await bundleOf(next.id, nextProperties, nextRows);
    bundles.set(next.id, bundle);
    enqueue(bundle, next.depth);
  }
  const ids = new Set<string>();
  for (const bundle of bundles.values()) {
    for (const row of bundle.rows) {
      for (const cell of row.cells.values()) {
        if (cell.kind === "relation") {
          for (const id of cell.pageIds) {
            ids.add(id);
          }
        }
      }
    }
  }
  return { databases: [...bundles.values()], live: await livePageTitles(db, userId, [...ids]), hopCycles };
}

export async function computedTable(db: D1Database, userId: UserId, now: () => number, databaseId: string, properties: readonly DatabaseProperty[], rows: readonly LoadedRow[]) {
  const needs = properties.some((property) => property.type === "relation" || property.type === "rollup" || property.type === "formula");
  if (!needs) {
    return new Map<string, Map<string, PublicCell | null>>();
  }
  const gathered = await formulaTables(db, userId, databaseId, properties, rows);
  return projectComputedCells(gathered.databases, gathered.live, now(), gathered.hopCycles);
}

export async function loadRows(db: D1Database, userId: UserId, databaseId: string, properties: readonly DatabaseProperty[], alsoId = ""): Promise<LoadedRow[]> {
  const pagesResult = await db
    .prepare(
      `SELECT id, title, sort_key, created_at, updated_at
       FROM pages
       WHERE user_id = ? AND database_id = ? AND deleted_at IS NULL
         AND (is_template = 0 OR id = ?)`,
    )
    .bind(userId, databaseId, alsoId)
    .all<Row>();
  const cellResult = await db
    .prepare(
      `SELECT page_id, property_id, value_json
       FROM page_properties
       WHERE user_id = ? AND page_id IN (
         SELECT id FROM pages
         WHERE user_id = ? AND database_id = ? AND deleted_at IS NULL
           AND (is_template = 0 OR id = ?)
       )`,
    )
    .bind(userId, userId, databaseId, alsoId)
    .all<Row>();
  const names = new Map<string, string | null>();
  const fileResult = await db
    .prepare(
      `SELECT id, name
       FROM files
       WHERE user_id = ? AND status = 'ready' AND id IN (
         SELECT json_extract(value_json, '$.fileId')
         FROM page_properties
         WHERE user_id = ? AND property_id IN (
           SELECT id FROM database_properties
           WHERE user_id = ? AND database_id = ? AND type = 'file'
         )
       )`,
    )
    .bind(userId, userId, userId, databaseId)
    .all<Row>();
  for (const row of fileResult.results) {
    names.set(asText(row.id), asTextOrNull(row.name));
  }
  const byType = new Map(properties.map((property) => [property.id, property]));
  const cellsByPage = new Map<string, Map<string, NonNullable<ReturnType<typeof cellFromJson>>>>();
  for (const row of cellResult.results) {
    const property = byType.get(asText(row.property_id));
    if (!property) {
      continue;
    }
    const cell = cellFromJson(property.type, asText(row.value_json));
    if (!cell) {
      continue;
    }
    if (cell.kind === "file") {
      cell.name = names.get(cell.fileId) ?? null;
    }
    const pageId = asText(row.page_id);
    const bucket = cellsByPage.get(pageId) ?? new Map();
    bucket.set(property.id, cell);
    cellsByPage.set(pageId, bucket);
  }
  return pagesResult.results.map((row) => {
    const createdAtMs = asInt(row.created_at);
    const updatedAtMs = asInt(row.updated_at);
    return {
      id: asText(row.id),
      title: asText(row.title),
      sortKey: asText(row.sort_key),
      createdAt: new Date(createdAtMs).toISOString(),
      updatedAt: new Date(updatedAtMs).toISOString(),
      createdAtMs,
      updatedAtMs,
      cells: cellsByPage.get(asText(row.id)) ?? new Map(),
    };
  });
}
