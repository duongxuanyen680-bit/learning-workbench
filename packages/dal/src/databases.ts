import {
  CSV_EXPORT_NOTE,
  MAX_FORMULA_HOPS,
  MAX_PROPERTIES,
  MAX_RELATION_LINKS,
  ROW_ID_PATTERN,
  ValidationError,
  ConflictError,
  cellFromJson,
  compileFormula,
  databaseToCsv,
  displayFormula,
  encodeCell,
  fileObjectKey,
  formulaHasCycle,
  formulaPropIds,
  isPropertyType,
  orderRows,
  planCsvImport,
  projectComputedCells,
  propertyConfigJson,
  parseRowId,
  parseViewConfig,
  readPropertyConfig,
  isViewType,
  readViewConfig,
  sortKeyBetween,
  toPublicRow,
  viewJson,
  viewWithoutProperty,
  zipSafeSegment,
  type CsvPlannedCell,
  type CsvPlannedRow,
  type CellRequest,
  type CursorPage,
  type DatabaseCreate,
  type DatabaseCreated,
  type DatabaseDetail,
  type DatabaseProperty,
  type DatabaseQueryRow,
  type FormulaCell,
  type FormulaDatabase,
  type FormulaRow,
  type PublicCell,
  type RollupConfig,
  type ListQuery,
  type LivePage,
  type LoadedRow,
  type ObjectStore,
  type OptionDraft,
  type PageDatabaseLink,
  type PropertyCreate,
  type PropertyPatch,
  type PublicOption,
  type UserData,
  type UserId,
  type ViewConfig,
  type WorkspaceExportPart,
} from "@workbench/domain";
import { asInt, asText, chunks, encodeCursor, resolvePage, type Row } from "./sql";
import {
  LIVE_COLUMNS,
  livePage,
  isCreateKeyConflict,
  type StoredBlock,
  liveBlocks,
  assertCopyLimit,
  copyBlocks,
  copiedBlockStatements,
  blockPlainText,
  sha256Hex,
  trashPage,
  searchUpsert,
} from "./page-shared";

function exportEntryId(value: string): string {
  if (!ROW_ID_PATTERN.test(value)) {
    throw new Error("Export entry missing");
  }
  return value;
}

function isCsvImportConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /csv_imports/i.test(message) && /unique/i.test(message);
}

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

function parseIdList(value: unknown): string[] {
  if (typeof value !== "string") {
    return [];
  }
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function rollbackGuard(db: D1Database) {
  return db.prepare(
    `INSERT INTO databases (user_id, id)
     SELECT NULL, NULL
     WHERE changes() = 0`,
  );
}

function publicOptions(drafts: readonly OptionDraft[], existing: ReadonlySet<string> | null): PublicOption[] {
  const seen = new Set<string>();
  return drafts.map((draft) => {
    if (draft.id !== null && existing && !existing.has(draft.id)) {
      throw new ValidationError("Invalid property options");
    }
    const id = draft.id ?? crypto.randomUUID();
    if (seen.has(id)) {
      throw new ValidationError("Invalid property options");
    }
    seen.add(id);
    if (draft.group === null) {
      return { id, name: draft.name };
    }
    return { id, name: draft.name, group: draft.group };
  });
}

export function databaseMethods(
  db: D1Database,
  userId: UserId,
  objects: ObjectStore,
  now: () => number,
  trashPageById: (pageId: string) => Promise<boolean>,
) {
  async function visibleDatabase(id: string): Promise<{ id: string; pageId: string; placement: "page" | "inline" } | null> {
    const row = await db
      .prepare(
        `SELECT databases.id, databases.page_id, databases.placement
         FROM databases
         JOIN pages AS host
           ON host.user_id = databases.user_id
          AND host.id = databases.page_id
          AND host.deleted_at IS NULL
         WHERE databases.user_id = ? AND databases.id = ? AND databases.placement IN ('page', 'inline')`,
      )
      .bind(userId, id)
      .first<Row>();
    if (!row) {
      return null;
    }
    const placement = asText(row.placement);
    if (placement !== "page" && placement !== "inline") {
      return null;
    }
    return { id: asText(row.id), pageId: asText(row.page_id), placement };
  }

  async function propertyCount(databaseId: string): Promise<number> {
    const count = await db
      .prepare(
        `SELECT COUNT(*) AS n
         FROM database_properties
         WHERE user_id = ? AND database_id = ?`,
      )
      .bind(userId, databaseId)
      .first<Row>();
    return asInt(count?.n);
  }

  async function tailSortKey(databaseId: string): Promise<string | null> {
    const tail = await db
      .prepare(
        `SELECT sort_key
         FROM database_properties
         WHERE user_id = ? AND database_id = ?
         ORDER BY sort_key DESC
         LIMIT 1`,
      )
      .bind(userId, databaseId)
      .first<Row>();
    return tail ? asText(tail.sort_key) : null;
  }

  function insertProperty(id: string, databaseId: string, type: string, name: string, config: string, sortKey: string) {
    return db
      .prepare(
        `INSERT INTO database_properties (user_id, id, database_id, type, name, config_json, sort_key)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
      )
      .bind(userId, id, databaseId, type, name, config, sortKey);
  }

  function updateProperty(databaseId: string, propertyId: string, name: string, config: string) {
    return db
      .prepare(
        `UPDATE database_properties
         SET name = ?, config_json = ?
         WHERE user_id = ? AND id = ? AND database_id = ?`,
      )
      .bind(name, config, userId, propertyId, databaseId);
  }

  function lookupName(properties: readonly DatabaseProperty[], self: { id: string; name: string }) {
    const names = new Map<string, string | null>();
    for (const property of properties) {
      if (property.id === self.id) {
        continue;
      }
      if (names.has(property.name)) {
        names.set(property.name, null);
      } else {
        names.set(property.name, property.id);
      }
    }
    if (names.has(self.name)) {
      names.set(self.name, null);
    } else {
      names.set(self.name, self.id);
    }
    return (label: string): string | null => {
      if (!names.has(label)) {
        return null;
      }
      return names.get(label) ?? null;
    };
  }

  function showFormulas(properties: readonly DatabaseProperty[]): DatabaseProperty[] {
    const names = new Map(properties.map((property) => [property.id, property.name]));
    return properties.map((property) => {
      if (property.type !== "formula" || !property.formula) {
        return property;
      }
      return {
        ...property,
        formula: { source: displayFormula(property.formula.source, (id) => names.get(id) ?? null) },
      };
    });
  }

  async function dependencyEdges(
    databaseId: string,
    property: DatabaseProperty,
    loaded: Map<string, DatabaseProperty[]>,
  ): Promise<string[]> {
    if (property.type === "formula" && property.formula) {
      const local = loaded.get(databaseId) ?? [];
      return formulaPropIds(property.formula.source).filter((id) => {
        const target = local.find((item) => item.id === id);
        return target?.type === "formula" || target?.type === "rollup";
      });
    }
    const rollup = property.rollup;
    if (property.type !== "rollup" || !rollup?.targetPropertyId) {
      return [];
    }
    const local = loaded.get(databaseId) ?? [];
    const relation = local.find((item) => item.id === rollup.relationPropertyId);
    const targetDatabaseId = relation?.relation?.targetDatabaseId;
    if (!targetDatabaseId) {
      return [];
    }
    if (!loaded.has(targetDatabaseId)) {
      loaded.set(targetDatabaseId, await propertyRows(targetDatabaseId));
    }
    const target = loaded.get(targetDatabaseId)?.find((item) => item.id === rollup.targetPropertyId);
    if (target?.type === "formula" || target?.type === "rollup") {
      return [target.id];
    }
    return [];
  }

  async function assertNoCycle(databaseId: string, changed: DatabaseProperty, locals: readonly DatabaseProperty[]) {
    const loaded = new Map<string, DatabaseProperty[]>();
    const merged = locals.some((item) => item.id === changed.id)
      ? locals.map((item) => (item.id === changed.id ? changed : item))
      : [...locals, changed];
    loaded.set(databaseId, merged);
    const deps = new Map<string, string[]>();
    async function fill(dbId: string, property: DatabaseProperty, depth: number) {
      if (deps.has(property.id)) {
        return;
      }
      const edges = await dependencyEdges(dbId, property, loaded);
      deps.set(property.id, edges);
      if (depth >= MAX_FORMULA_HOPS) {
        return;
      }
      for (const nextId of edges) {
        let owner = dbId;
        let next = loaded.get(dbId)?.find((item) => item.id === nextId);
        if (!next) {
          for (const [id, list] of loaded) {
            const found = list.find((item) => item.id === nextId);
            if (found) {
              next = found;
              owner = id;
              break;
            }
          }
        }
        if (next) {
          await fill(owner, next, depth + 1);
        }
      }
    }
    await fill(databaseId, changed, 0);
    if (formulaHasCycle(changed.id, deps)) {
      throw new ValidationError("Cycle");
    }
  }

  async function assertRollup(databaseId: string, properties: readonly DatabaseProperty[], rollup: RollupConfig) {
    const relation = properties.find((item) => item.id === rollup.relationPropertyId);
    if (!relation || relation.type !== "relation" || !relation.relation) {
      throw new ValidationError("Invalid property");
    }
    if (rollup.fn === "count") {
      return;
    }
    const targetProperties =
      relation.relation.targetDatabaseId === databaseId ? properties : await propertyRows(relation.relation.targetDatabaseId);
    const target = targetProperties.find((item) => item.id === rollup.targetPropertyId);
    if (!target) {
      throw new ValidationError("Invalid property");
    }
    const numeric = target.type === "number" || target.type === "formula" || target.type === "rollup";
    const ordered = numeric || target.type === "date";
    if ((rollup.fn === "sum" || rollup.fn === "average") && !numeric) {
      throw new ValidationError("Invalid property");
    }
    if ((rollup.fn === "min" || rollup.fn === "max") && !ordered) {
      throw new ValidationError("Invalid property");
    }
  }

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

  async function livePages(ids: readonly string[]): Promise<Map<string, { title: string; databaseId: string }>> {
    const live = new Map<string, { title: string; databaseId: string }>();
    for (const chunk of chunks(ids)) {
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

  async function gather(databaseId: string, properties: readonly DatabaseProperty[], rows: readonly LoadedRow[]) {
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
      const nextProperties = await propertyRows(next.id);
      const nextRows = await loadRows(next.id, nextProperties);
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
    return { databases: [...bundles.values()], live: await livePages([...ids]), hopCycles };
  }

  async function computedTable(databaseId: string, properties: readonly DatabaseProperty[], rows: readonly LoadedRow[]) {
    const needs = properties.some((property) => property.type === "relation" || property.type === "rollup" || property.type === "formula");
    if (!needs) {
      return new Map<string, Map<string, PublicCell | null>>();
    }
    const gathered = await gather(databaseId, properties, rows);
    return projectComputedCells(gathered.databases, gathered.live, now(), gathered.hopCycles);
  }

  async function propertyRows(databaseId: string): Promise<DatabaseProperty[]> {
    const result = await db
      .prepare(
        `SELECT id, type, name, config_json
         FROM database_properties
         WHERE user_id = ? AND database_id = ?
         ORDER BY sort_key, id`,
      )
      .bind(userId, databaseId)
      .all<Row>();
    const properties: DatabaseProperty[] = [];
    for (const row of result.results) {
      const type = asText(row.type);
      if (!isPropertyType(type)) {
        continue;
      }
      let stored: unknown = null;
      try {
        stored = JSON.parse(asText(row.config_json));
      } catch {
        stored = null;
      }
      const config = readPropertyConfig(type, stored);
      properties.push({
        id: asText(row.id),
        name: asText(row.name),
        type,
        options: config.options,
        relation: config.relation,
        rollup: config.rollup,
        formula: config.formula,
      });
    }
    return properties;
  }

  async function viewConfig(
    databaseId: string,
    properties: readonly DatabaseProperty[],
  ): Promise<{ config: ViewConfig; type: ViewConfig["type"] }> {
    const row = await db
      .prepare(
        `SELECT config_json, type
         FROM database_views
         WHERE user_id = ? AND database_id = ?
         ORDER BY id
         LIMIT 1`,
      )
      .bind(userId, databaseId)
      .first<Row>();
    if (!row) {
      return { config: { filters: [], sorts: [] }, type: "table" };
    }
    let stored: unknown = null;
    try {
      stored = JSON.parse(asText(row.config_json));
    } catch {
      stored = null;
    }
    const column = asText(row.type);
    return {
      config: readViewConfig(stored, properties),
      type: isViewType(column) ? column : "table",
    };
  }

  async function loadRows(databaseId: string, properties: readonly DatabaseProperty[], alsoId = ""): Promise<LoadedRow[]> {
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
      names.set(asText(row.id), row.name === null || row.name === undefined ? null : asText(row.name));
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

  async function detail(id: string): Promise<DatabaseDetail | null> {
    const database = await visibleDatabase(id);
    if (!database) {
      return null;
    }
    const properties = await propertyRows(id);
    const view = await viewConfig(id, properties);
    return {
      ...database,
      properties: showFormulas(properties),
      filters: view.config.filters,
      sorts: view.config.sorts,
      type: view.type ?? "table",
      groupPropertyId: view.config.groupPropertyId ?? null,
      coverPropertyId: view.config.coverPropertyId ?? null,
      datePropertyId: view.config.datePropertyId ?? null,
      filter: view.config.filter ?? null,
    };
  }

  async function oneRow(databaseId: string, pageId: string, properties: readonly DatabaseProperty[]): Promise<DatabaseQueryRow | null> {
    const loaded = await loadRows(databaseId, properties, pageId);
    const row = loaded.find((item) => item.id === pageId);
    if (!row) {
      return null;
    }
    const computed = await computedTable(databaseId, properties, loaded);
    return toPublicRow(row, properties, computed.get(row.id));
  }

  function hostPage(pageId: string) {
    return db
      .prepare(
        `SELECT
           EXISTS(
             SELECT 1 FROM blocks
             WHERE blocks.user_id = pages.user_id AND blocks.page_id = pages.id AND blocks.deleted_at IS NULL
           ) AS has_blocks,
           EXISTS(
             SELECT 1 FROM databases
             WHERE databases.user_id = pages.user_id AND databases.page_id = pages.id
           ) AS has_database
         FROM pages
         WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND database_id IS NULL`,
      )
      .bind(userId, pageId);
  }

  function pageHostBlocked(host: Row, placement: DatabaseCreate["placement"]): boolean {
    return placement === "page" && (asInt(host.has_blocks) === 1 || asInt(host.has_database) === 1);
  }

  async function relationMirrorStatements(
    sourceDatabaseId: string,
    sourcePropertyId: string,
    targetDatabaseId: string,
    reversePropertyId: string,
  ) {
    const stored = await db
      .prepare(
        `SELECT page_properties.page_id AS page_id, page_properties.value_json AS value_json
         FROM page_properties
         JOIN pages
           ON pages.user_id = page_properties.user_id
          AND pages.id = page_properties.page_id
          AND pages.database_id = ?
          AND pages.deleted_at IS NULL
         WHERE page_properties.user_id = ? AND page_properties.property_id = ?`,
      )
      .bind(sourceDatabaseId, userId, sourcePropertyId)
      .all<Row>();
    const sameColumn = reversePropertyId === sourcePropertyId;
    const existing = new Map<string, string[]>();
    const incoming = new Map<string, string[]>();
    for (const row of stored.results) {
      const pageId = asText(row.page_id);
      const list = parseIdList(row.value_json);
      if (sameColumn) {
        existing.set(pageId, list);
      }
      for (const targetId of list) {
        if (!ROW_ID_PATTERN.test(targetId)) {
          continue;
        }
        const bucket = incoming.get(targetId);
        if (bucket) {
          if (!bucket.includes(pageId)) {
            bucket.push(pageId);
          }
        } else {
          incoming.set(targetId, [pageId]);
        }
      }
    }
    const wanted = [...incoming.keys()];
    if (wanted.length === 0) {
      return [];
    }
    const valid = new Set<string>();
    for (const chunk of chunks(wanted)) {
      const marks = chunk.map(() => "?").join(", ");
      const found = await db
        .prepare(`SELECT id FROM pages WHERE user_id = ? AND database_id = ? AND id IN (${marks})`)
        .bind(userId, targetDatabaseId, ...chunk)
        .all<Row>();
      for (const row of found.results) {
        valid.add(asText(row.id));
      }
    }
    const timestamp = now();
    const writes: ReturnType<typeof insertProperty>[] = [];
    for (const [targetId, sources] of incoming) {
      if (!valid.has(targetId)) {
        continue;
      }
      const prior = sameColumn ? (existing.get(targetId) ?? []) : [];
      const list = prior.slice();
      for (const sourceId of sources) {
        if (!list.includes(sourceId)) {
          list.push(sourceId);
        }
      }
      if (sameColumn && list.length === prior.length) {
        continue;
      }
      if (list.length > MAX_RELATION_LINKS) {
        throw new ValidationError("Invalid property value");
      }
      writes.push(
        db
          .prepare(
            `INSERT INTO page_properties (user_id, page_id, property_id, value_json)
             VALUES (?, ?, ?, ?)
             ON CONFLICT (user_id, page_id, property_id) DO UPDATE SET value_json = excluded.value_json`,
          )
          .bind(userId, targetId, reversePropertyId, JSON.stringify(list)),
        db
          .prepare(
            `UPDATE pages
             SET updated_at = ?, version = version + 1
             WHERE user_id = ? AND id = ? AND database_id = ? AND deleted_at IS NULL`,
          )
          .bind(timestamp, userId, targetId, targetDatabaseId),
      );
    }
    return writes;
  }

  function touchHost(databaseId: string, timestamp: number) {
    return db
      .prepare(
        `UPDATE pages
         SET updated_at = ?, version = version + 1
         WHERE user_id = ? AND id = (
           SELECT page_id FROM databases WHERE user_id = ? AND id = ?
         )`,
      )
      .bind(timestamp, userId, userId, databaseId);
  }

  return {
    async createDatabase(input: DatabaseCreate): Promise<DatabaseCreated | null> {
      const host = await hostPage(input.pageId).first<Row>();
      if (!host) {
        return null;
      }
      if (pageHostBlocked(host, input.placement)) {
        throw new ValidationError("Page is not empty");
      }
      const id = crypto.randomUUID();
      const viewId = crypto.randomUUID();
      try {
        // INSERT...SELECT repeats the host check. The page-placement unique index closes the race.
        await db.batch([
          db
            .prepare(
              `INSERT INTO databases (user_id, id, page_id, placement)
               SELECT ?, ?, ?, ?
               WHERE EXISTS (
                 SELECT 1 FROM pages
                 WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND database_id IS NULL
               )
               AND (
                 ? = 'inline'
                 OR (
                   NOT EXISTS (SELECT 1 FROM blocks WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL)
                   AND NOT EXISTS (SELECT 1 FROM databases WHERE user_id = ? AND page_id = ?)
                 )
               )`,
            )
            .bind(
              userId,
              id,
              input.pageId,
              input.placement,
              userId,
              input.pageId,
              input.placement,
              userId,
              input.pageId,
              userId,
              input.pageId,
            ),
          rollbackGuard(db),
          db
            .prepare(
              `INSERT INTO database_views (user_id, id, database_id, type, config_json)
               VALUES (?, ?, ?, 'table', ?)`,
            )
            .bind(userId, viewId, id, viewJson({ filters: [], sorts: [] })),
          rollbackGuard(db),
        ]);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (!/constraint failed/i.test(message)) {
          throw error;
        }
        const again = await hostPage(input.pageId).first<Row>();
        if (!again) {
          return null;
        }
        if (pageHostBlocked(again, input.placement)) {
          throw new ValidationError("Page is not empty");
        }
        throw error;
      }
      return { id, pageId: input.pageId, placement: input.placement };
    },

    getDatabase: detail,

    async pageDatabaseLink(pageId: string): Promise<PageDatabaseLink | null> {
      const id = parseRowId(pageId);
      const row = await db
        .prepare(
          `SELECT pages.database_id AS row_database_id,
                  pages.parent_id AS host_page_id,
                  host_db.id AS page_database_id,
                  inline_db.id AS inline_database_id
           FROM pages
           LEFT JOIN databases AS host_db
             ON host_db.user_id = pages.user_id
            AND host_db.page_id = pages.id
            AND host_db.placement = 'page'
           LEFT JOIN databases AS inline_db
             ON inline_db.user_id = pages.user_id
            AND inline_db.page_id = pages.id
            AND inline_db.placement = 'inline'
           WHERE pages.user_id = ? AND pages.id = ? AND pages.deleted_at IS NULL`,
        )
        .bind(userId, id)
        .first<Row>();
      if (!row) {
        return null;
      }
      if (row.page_database_id !== null && row.page_database_id !== undefined) {
        return { role: "host", id: asText(row.page_database_id), pageId: id, placement: "page" };
      }
      if (row.row_database_id === null || row.row_database_id === undefined) {
        if (row.inline_database_id !== null && row.inline_database_id !== undefined) {
          return { role: "inline", id: asText(row.inline_database_id), pageId: id, placement: "inline" };
        }
        return null;
      }
      const databaseId = asText(row.row_database_id);
      if (row.host_page_id === null || row.host_page_id === undefined) {
        return null;
      }
      const hostPageId = asText(row.host_page_id);
      const owned = await db
        .prepare(
          `SELECT databases.id
           FROM databases
           JOIN pages AS host
             ON host.user_id = databases.user_id
            AND host.id = databases.page_id
            AND host.deleted_at IS NULL
           WHERE databases.user_id = ? AND databases.id = ? AND databases.page_id = ?
             AND databases.placement IN ('page', 'inline')`,
        )
        .bind(userId, databaseId, hostPageId)
        .first<Row>();
      if (!owned) {
        return null;
      }
      return { role: "row", databaseId, hostPageId };
    },

    async replaceDatabaseView(id: string, body: unknown): Promise<ViewConfig | null> {
      if (!(await visibleDatabase(id))) {
        return null;
      }
      const config = parseViewConfig(body, await propertyRows(id));
      const timestamp = now();
      const results = await db.batch([
        db
          .prepare(
            `UPDATE database_views
             SET config_json = ?, type = ?
             WHERE user_id = ? AND database_id = ?`,
          )
          .bind(viewJson(config), config.type ?? "table", userId, id),
        db
          .prepare(
            `UPDATE pages
             SET updated_at = ?, version = version + 1
             WHERE changes() > 0
               AND user_id = ? AND id = (
                 SELECT page_id FROM databases WHERE user_id = ? AND id = ?
               )`,
          )
          .bind(timestamp, userId, userId, id),
      ]);
      if ((results[0]?.meta?.changes ?? 0) === 0) {
        return null;
      }
      return config;
    },

    async createDatabaseProperty(databaseId: string, input: PropertyCreate): Promise<DatabaseProperty | null> {
      if (!(await visibleDatabase(databaseId))) {
        return null;
      }
      if ((await propertyCount(databaseId)) >= MAX_PROPERTIES) {
        throw new ValidationError("Property limit reached");
      }
      const existing = await propertyRows(databaseId);
      const id = crypto.randomUUID();
      const options = publicOptions(input.options, null);
      let relation = null as DatabaseProperty["relation"];
      let rollup = null as DatabaseProperty["rollup"];
      let formula = null as DatabaseProperty["formula"];
      const statements = [];
      if (input.type === "relation" && input.relation) {
        if (!(await visibleDatabase(input.relation.targetDatabaseId))) {
          return null;
        }
        const cross = input.relation.twoWay && input.relation.targetDatabaseId !== databaseId;
        if (cross && (await propertyCount(input.relation.targetDatabaseId)) >= MAX_PROPERTIES) {
          throw new ValidationError("Property limit reached");
        }
        const reverseId = input.relation.twoWay ? (cross ? crypto.randomUUID() : id) : null;
        relation = {
          targetDatabaseId: input.relation.targetDatabaseId,
          twoWay: input.relation.twoWay,
          reversePropertyId: reverseId,
        };
        if (cross && reverseId) {
          const reverse = {
            targetDatabaseId: databaseId,
            twoWay: true,
            reversePropertyId: id,
          };
          statements.push(
            insertProperty(
              reverseId,
              input.relation.targetDatabaseId,
              "relation",
              input.name,
              propertyConfigJson({ options: [], relation: reverse, rollup: null, formula: null }),
              sortKeyBetween(await tailSortKey(input.relation.targetDatabaseId), null),
            ),
            rollbackGuard(db),
          );
        }
      } else if (input.type === "rollup" && input.rollup) {
        await assertRollup(databaseId, existing, input.rollup);
        rollup = input.rollup;
      } else if (input.type === "formula" && input.formula) {
        formula = {
          source: compileFormula(input.formula.source, lookupName(existing, { id, name: input.name })),
        };
      }
      const created: DatabaseProperty = { id, name: input.name, type: input.type, options, relation, rollup, formula };
      if (created.type === "formula" || created.type === "rollup") {
        await assertNoCycle(databaseId, created, existing);
      }
      const timestamp = now();
      if (input.type === "relation" && input.relation?.twoWay && input.relation.targetDatabaseId !== databaseId) {
        statements.push(touchHost(input.relation.targetDatabaseId, timestamp));
      }
      statements.push(
        insertProperty(
          id,
          databaseId,
          input.type,
          input.name,
          propertyConfigJson(created),
          sortKeyBetween(await tailSortKey(databaseId), null),
        ),
        rollbackGuard(db),
        touchHost(databaseId, timestamp),
      );
      await db.batch(statements);
      return showFormulas([...existing, created]).find((property) => property.id === id) ?? created;
    },

    async updateDatabaseProperty(
      databaseId: string,
      propertyId: string,
      patch: PropertyPatch,
    ): Promise<DatabaseProperty | null> {
      if (!(await visibleDatabase(databaseId))) {
        return null;
      }
      const properties = await propertyRows(databaseId);
      const current = properties.find((property) => property.id === propertyId);
      if (!current) {
        return null;
      }
      const name = patch.name ?? current.name;
      let options = current.options;
      let relation = current.relation;
      let rollup = current.rollup;
      let formula = current.formula;
      const linked: ReturnType<typeof insertProperty>[] = [];
      if (current.type === "relation" && patch.relation && current.relation && patch.relation.twoWay !== current.relation.twoWay) {
        if (!patch.relation.twoWay) {
          const reverseId = current.relation.reversePropertyId;
          const targetDatabaseId = current.relation.targetDatabaseId;
          relation = { ...current.relation, twoWay: false, reversePropertyId: null };
          if (reverseId && reverseId !== current.id) {
            const reverse = (await propertyRows(targetDatabaseId)).find((item) => item.id === reverseId);
            if (reverse?.relation) {
              linked.push(
                updateProperty(
                  targetDatabaseId,
                  reverse.id,
                  reverse.name,
                  propertyConfigJson({
                    options: reverse.options,
                    relation: { ...reverse.relation, twoWay: false, reversePropertyId: null },
                    rollup: null,
                    formula: null,
                  }),
                ),
              );
            }
          }
        } else if (current.relation.targetDatabaseId === databaseId) {
          linked.push(...(await relationMirrorStatements(databaseId, current.id, databaseId, current.id)));
          relation = { ...current.relation, twoWay: true, reversePropertyId: current.id };
        } else {
          if (!(await visibleDatabase(current.relation.targetDatabaseId))) {
            return null;
          }
          if ((await propertyCount(current.relation.targetDatabaseId)) >= MAX_PROPERTIES) {
            throw new ValidationError("Property limit reached");
          }
          const reverseId = crypto.randomUUID();
          const mirror = await relationMirrorStatements(
            databaseId,
            current.id,
            current.relation.targetDatabaseId,
            reverseId,
          );
          relation = { ...current.relation, twoWay: true, reversePropertyId: reverseId };
          linked.push(
            insertProperty(
              reverseId,
              current.relation.targetDatabaseId,
              "relation",
              name,
              propertyConfigJson({
                options: [],
                relation: { targetDatabaseId: databaseId, twoWay: true, reversePropertyId: current.id },
                rollup: null,
                formula: null,
              }),
              sortKeyBetween(await tailSortKey(current.relation.targetDatabaseId), null),
            ),
            rollbackGuard(db),
            ...mirror,
          );
        }
      }
      if (current.type === "rollup" && patch.rollup) {
        await assertRollup(databaseId, properties, patch.rollup);
        rollup = patch.rollup;
      }
      if (current.type === "formula" && patch.formula) {
        formula = {
          source: compileFormula(patch.formula.source, lookupName(properties, { id: current.id, name })),
        };
      }
      const nextProperty: DatabaseProperty = { id: propertyId, name, type: current.type, options, relation, rollup, formula };
      if ((current.type === "formula" && patch.formula) || (current.type === "rollup" && patch.rollup)) {
        await assertNoCycle(databaseId, nextProperty, properties);
      }
      const removed: string[] = [];
      if (patch.options) {
        const existing = new Set(current.options.map((option) => option.id));
        options = publicOptions(patch.options, existing);
        const kept = new Set(options.map((option) => option.id));
        for (const option of current.options) {
          if (!kept.has(option.id)) {
            removed.push(option.id);
          }
        }
      }
      const timestamp = now();
      const statements = removed.map((optionId) =>
        db
          .prepare(
            `UPDATE pages
             SET updated_at = ?, version = version + 1
             WHERE user_id = ?
               AND id IN (
                 SELECT page_id FROM page_properties
                 WHERE user_id = ? AND property_id = ?
                   AND (
                     value_json = ?
                     OR (
                       json_valid(value_json)
                       AND json_type(value_json) = 'array'
                       AND EXISTS (SELECT 1 FROM json_each(value_json) WHERE json_each.value = ?)
                     )
                   )
               )`,
          )
          .bind(timestamp, userId, userId, propertyId, JSON.stringify(optionId), optionId),
      );
      if (removed.length > 0) {
        const stored = await db
          .prepare(
            `SELECT page_id, value_json
             FROM page_properties
             WHERE user_id = ? AND property_id = ?`,
          )
          .bind(userId, propertyId)
          .all<Row>();
        const removedSet = new Set(removed);
        for (const cell of stored.results) {
          let parsed: unknown;
          try {
            parsed = JSON.parse(asText(cell.value_json));
          } catch {
            continue;
          }
          const pageId = asText(cell.page_id);
          const clear = db
            .prepare(
              `DELETE FROM page_properties
               WHERE user_id = ? AND property_id = ? AND page_id = ?`,
            )
            .bind(userId, propertyId, pageId);
          if (typeof parsed === "string") {
            if (removedSet.has(parsed)) {
              statements.push(clear);
            }
            continue;
          }
          if (!Array.isArray(parsed)) {
            continue;
          }
          const next = parsed.filter((item) => typeof item !== "string" || !removedSet.has(item));
          if (next.length === parsed.length) {
            continue;
          }
          if (next.length === 0) {
            statements.push(clear);
            continue;
          }
          statements.push(
            db
              .prepare(
                `UPDATE page_properties
                 SET value_json = ?
                 WHERE user_id = ? AND property_id = ? AND page_id = ?`,
              )
              .bind(JSON.stringify(next), userId, propertyId, pageId),
          );
        }
      }
      const saved = { ...nextProperty, options };
      statements.push(...linked);
      statements.push(updateProperty(databaseId, propertyId, name, propertyConfigJson(saved)), rollbackGuard(db));
      await db.batch(statements);
      const listed = properties.map((property) => (property.id === propertyId ? saved : property));
      return showFormulas(listed).find((property) => property.id === propertyId) ?? saved;
    },

    async deleteDatabaseProperty(databaseId: string, propertyId: string): Promise<boolean> {
      const database = await visibleDatabase(databaseId);
      if (!database) {
        return false;
      }
      const properties = await propertyRows(databaseId);
      const current = properties.find((property) => property.id === propertyId);
      if (!current) {
        return false;
      }
      const view = await viewConfig(databaseId, properties);
      const nextView = viewWithoutProperty(view.config, propertyId);
      const timestamp = now();
      const reverse =
        current.type === "relation" && current.relation?.reversePropertyId && current.relation.reversePropertyId !== current.id
          ? (await propertyRows(current.relation.targetDatabaseId)).find((item) => item.id === current.relation?.reversePropertyId)
          : undefined;
      await db.batch([
        db
          .prepare(
            `UPDATE pages
             SET updated_at = ?, version = version + 1
             WHERE user_id = ?
               AND id IN (
                 SELECT page_id FROM page_properties
                 WHERE user_id = ? AND property_id = ?
               )`,
          )
          .bind(timestamp, userId, userId, propertyId),
        db.prepare("DELETE FROM page_properties WHERE user_id = ? AND property_id = ?").bind(userId, propertyId),
        db
          .prepare(
            `DELETE FROM database_properties
             WHERE user_id = ? AND id = ? AND database_id = ?`,
          )
          .bind(userId, propertyId, databaseId),
        rollbackGuard(db),
        db
          .prepare(
            `UPDATE database_views
             SET config_json = ?
             WHERE user_id = ? AND database_id = ?`,
          )
          .bind(viewJson(nextView), userId, databaseId),
        ...(reverse?.relation && current.relation
          ? [
              updateProperty(
                current.relation.targetDatabaseId,
                reverse.id,
                reverse.name,
                propertyConfigJson({
                  options: reverse.options,
                  relation: { ...reverse.relation, twoWay: false, reversePropertyId: null },
                  rollup: null,
                  formula: null,
                }),
              ),
            ]
          : []),
      ]);
      return true;
    },

    async createDatabaseRow(
      databaseId: string,
      title: string,
      createKey: string | null,
      templateId: string | null = null,
    ): Promise<LivePage | null> {
      const database = await visibleDatabase(databaseId);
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
            ]);
            row = inserted[0]?.results[0];
            if (row) {
              for (const block of copied) {
                await searchUpsert(db, userId, "block", block.id, id, blockPlainText(block.contentJson)).run();
              }
            }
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
        if (!(await visibleDatabase(databaseId))) {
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
      if (!row || !(await visibleDatabase(databaseId))) {
        return false;
      }
      return trashPageById(pageId);
    },

    async setDatabaseCell(databaseId: string, pageId: string, input: CellRequest): Promise<DatabaseQueryRow | null> {
      if (!(await visibleDatabase(databaseId))) {
        return null;
      }
      const properties = await propertyRows(databaseId);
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
          for (const chunk of chunks(nextIds)) {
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
          for (const chunk of chunks(others)) {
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
      return oneRow(databaseId, pageId, properties);
    },

    async queryDatabase(databaseId: string, query?: ListQuery): Promise<CursorPage<DatabaseQueryRow> | null> {
      const id = parseRowId(databaseId);
      if (!(await visibleDatabase(id))) {
        return null;
      }
      const page = resolvePage(query, 512);
      if (page.cursor !== null && !ROW_ID_PATTERN.test(page.cursor)) {
        throw new ValidationError("Invalid cursor");
      }
      const properties = await propertyRows(id);
      const view = await viewConfig(id, properties);
      const loaded = await loadRows(id, properties);
      const computed = await computedTable(id, properties, loaded);
      const ordered = orderRows(loaded, properties, query?.unfiltered ? { filters: [], sorts: [] } : view.config, computed);
      let start = 0;
      if (page.cursor !== null) {
        const index = ordered.findIndex((row) => row.id === page.cursor);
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

    async listVisibleDatabases(query?: ListQuery): Promise<CursorPage<{ id: string; pageId: string; title: string }>> {
      const page = resolvePage(query, 512);
      const after = page.cursor === null ? "" : parseRowId(page.cursor);
      const result = await db
        .prepare(
          `SELECT databases.id AS id, databases.page_id AS page_id, host.title AS title
           FROM databases
           JOIN pages AS host
             ON host.user_id = databases.user_id
            AND host.id = databases.page_id
            AND host.deleted_at IS NULL
            AND host.is_template = 0
           WHERE databases.user_id = ?
             AND databases.placement IN ('page', 'inline')
             AND databases.id > ?
           ORDER BY databases.id ASC
           LIMIT ?`,
        )
        .bind(userId, after, page.pageSize + 1)
        .all<Row>();
      const items = result.results.map((row) => ({
        id: asText(row.id),
        pageId: asText(row.page_id),
        title: asText(row.title),
      }));
      const hasMore = items.length > page.pageSize;
      const kept = hasMore ? items.slice(0, page.pageSize) : items;
      const last = kept[kept.length - 1];
      return { items: kept, nextCursor: hasMore && last ? encodeCursor(last.id) : null };
    },

    async databaseCsv(databaseId: string): Promise<{ csv: string; note: string } | null> {
      const id = parseRowId(databaseId);
      if (!(await visibleDatabase(id))) {
        return null;
      }
      const properties = await propertyRows(id);
      const loaded = await loadRows(id, properties);
      const computed = await computedTable(id, properties, loaded);
      const ordered = orderRows(loaded, properties, { filters: [], sorts: [] }, computed);
      const rows = ordered.map((row) => toPublicRow(row, properties, computed.get(row.id)));
      return { csv: databaseToCsv(properties, rows), note: CSV_EXPORT_NOTE };
    },

    // Counts finish before page, csv, or file bodies so a rejected export never reads R2.
    async exportWorkspace(this: UserData, includeFiles: boolean): Promise<WorkspaceExportPart[]> {
      const pageCount = await db
        .prepare(
          `SELECT COUNT(*) AS n
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL AND is_template = 0 AND database_id IS NULL`,
        )
        .bind(userId)
        .first<Row>();
      const databaseCount = await db
        .prepare(
          `SELECT COUNT(*) AS n
           FROM databases
           JOIN pages AS host
             ON host.user_id = databases.user_id
            AND host.id = databases.page_id
            AND host.deleted_at IS NULL
            AND host.is_template = 0
           WHERE databases.user_id = ?
             AND databases.placement IN ('page', 'inline')`,
        )
        .bind(userId)
        .first<Row>();
      const fileCount = includeFiles
        ? await db
            .prepare(
              `SELECT COUNT(*) AS n, COALESCE(SUM(byte_count), 0) AS bytes
               FROM files
               WHERE user_id = ? AND status = 'ready'`,
            )
            .bind(userId)
            .first<Row>()
        : null;
      const pagesN = asInt(pageCount?.n);
      const databasesN = asInt(databaseCount?.n);
      const filesN = includeFiles ? asInt(fileCount?.n) : 0;
      const fileBytes = includeFiles ? asInt(fileCount?.bytes) : 0;
      if (pagesN + databasesN + filesN + 1 > 200 || fileBytes > 20 * 1024 * 1024) {
        throw new ValidationError("Export is too large");
      }

      const pageRows = await db
        .prepare(
          `SELECT id
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL AND is_template = 0 AND database_id IS NULL
           ORDER BY id ASC`,
        )
        .bind(userId)
        .all<Row>();
      const databaseRows = await db
        .prepare(
          `SELECT databases.id AS id
           FROM databases
           JOIN pages AS host
             ON host.user_id = databases.user_id
            AND host.id = databases.page_id
            AND host.deleted_at IS NULL
            AND host.is_template = 0
           WHERE databases.user_id = ?
             AND databases.placement IN ('page', 'inline')
           ORDER BY databases.id ASC`,
        )
        .bind(userId)
        .all<Row>();
      const fileRows = includeFiles
        ? await db
            .prepare(
              `SELECT id, name
               FROM files
               WHERE user_id = ? AND status = 'ready'
               ORDER BY id ASC`,
            )
            .bind(userId)
            .all<Row>()
        : { results: [] as Row[] };
      if (pageRows.results.length + databaseRows.results.length + fileRows.results.length + 1 > 200) {
        throw new ValidationError("Export is too large");
      }

      const parts: WorkspaceExportPart[] = [{ name: "导出说明.txt", text: CSV_EXPORT_NOTE }];
      for (const row of pageRows.results) {
        const id = exportEntryId(asText(row.id));
        const markdown = await this.pageMarkdown(id);
        if (!markdown) {
          throw new Error("Export entry missing");
        }
        parts.push({ name: `pages/${id}.md`, text: markdown.markdown });
      }
      for (const row of databaseRows.results) {
        const id = exportEntryId(asText(row.id));
        const csv = await this.databaseCsv(id);
        if (!csv) {
          throw new Error("Export entry missing");
        }
        parts.push({ name: `databases/${id}.csv`, text: csv.csv });
      }
      for (const row of fileRows.results) {
        const id = exportEntryId(asText(row.id));
        const storedName = row.name === null || row.name === undefined ? "" : asText(row.name);
        parts.push({ name: `files/${id}/${zipSafeSegment(storedName)}`, r2Key: fileObjectKey(userId, id) });
      }
      return parts;
    },

    async importDatabaseCsv(databaseId: string, csv: string, createKey: string): Promise<{ rowIds: string[] } | null> {
      const database = await visibleDatabase(databaseId);
      if (!database) {
        return null;
      }
      const properties = await propertyRows(database.id);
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
        rowIds.push(await insertCsvRow(database, plan, key));
      }
      return { rowIds };
    },
  };

  async function insertCsvRow(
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
}

