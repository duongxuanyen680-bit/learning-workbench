import { sortKeyBetween, ValidationError, displayFormula, ConflictError, type UserId } from "@workbench/domain";
import { linkedDatabaseId, liveBlocks, copiedBlockStatements, blockPlainText, type StoredBlock } from "./blocks";
import { asText, parseIdList, type Row } from "./rows";
import { searchUpsert } from "./search";

function byStoredOrder(left: StoredBlock, right: StoredBlock): number {
  if (left.sortKey < right.sortKey) {
    return -1;
  }
  if (left.sortKey > right.sortKey) {
    return 1;
  }
  if (left.id < right.id) {
    return -1;
  }
  if (left.id > right.id) {
    return 1;
  }
  return 0;
}

export function placeCopiedRoots(copied: StoredBlock[], pageBlocks: readonly StoredBlock[], afterBlockId: string | null): void {
  const anchor = afterBlockId === null ? null : (pageBlocks.find((block) => block.id === afterBlockId) ?? null);
  const parentId = anchor?.parentBlockId ?? null;
  const siblings = pageBlocks.filter((block) => block.parentBlockId === parentId).sort(byStoredOrder);
  const roots = copied.filter((block) => block.parentBlockId === null).sort(byStoredOrder);
  let prev: string | null;
  let upper: string | null;
  if (anchor === null) {
    prev = siblings.length === 0 ? null : siblings[siblings.length - 1]!.sortKey;
    upper = null;
  } else {
    const index = siblings.findIndex((block) => block.id === anchor.id);
    prev = anchor.sortKey;
    upper = index >= 0 && index + 1 < siblings.length ? siblings[index + 1]!.sortKey : null;
  }
  for (const root of roots) {
    const key = sortKeyBetween(prev, upper);
    root.parentBlockId = parentId;
    root.sortKey = key;
    prev = key;
  }
}

// shortcut: 500 is a guess that still fits one local D1 batch, raise it when a real page needs more and that batch still succeeds
export const MAX_COPIED_BLOCKS = 500;

export function assertCopyLimit(blocks: readonly StoredBlock[]): void {
  if (blocks.length > MAX_COPIED_BLOCKS) {
    throw new ValidationError("Too many blocks");
  }
}

function rewriteMentions(value: unknown, pages: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => rewriteMentions(item, pages));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const record = value as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    next[key] = rewriteMentions(child, pages);
  }
  if (next.type === "pageMention" && typeof next.props === "object" && next.props !== null && !Array.isArray(next.props)) {
    const props = { ...(next.props as Record<string, unknown>) };
    if (typeof props.pageId === "string" && pages.has(props.pageId)) {
      props.pageId = pages.get(props.pageId);
    }
    next.props = props;
  }
  return next;
}

function rewrittenContent(contentJson: string, fromId: string, toId: string): string {
  try {
    return JSON.stringify(rewriteMentions(JSON.parse(contentJson), new Map([[fromId, toId]])));
  } catch {
    return contentJson;
  }
}

export function copyBlocks(blocks: readonly StoredBlock[], templatePageId: string, pageId: string): StoredBlock[] {
  const ids = new Map(blocks.map((block) => [block.id, crypto.randomUUID()]));
  return blocks.map((block) => ({
    id: ids.get(block.id) ?? crypto.randomUUID(),
    parentBlockId: block.parentBlockId === null ? null : (ids.get(block.parentBlockId) ?? null),
    sortKey: block.sortKey,
    type: block.type,
    contentJson: rewrittenContent(block.contentJson, templatePageId, pageId),
  }));
}

function remapJsonIds(value: unknown, keys: ReadonlySet<string>, ids: ReadonlyMap<string, string>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => remapJsonIds(item, keys, ids));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (keys.has(key) && typeof child === "string" && ids.has(child)) {
      next[key] = ids.get(child);
      continue;
    }
    next[key] = remapJsonIds(child, keys, ids);
  }
  return next;
}

const VIEW_ID_KEYS = new Set(["propertyId", "groupPropertyId", "coverPropertyId", "datePropertyId"]);

function remapViewConfig(configJson: string, propertyIds: ReadonlyMap<string, string>): string {
  try {
    return JSON.stringify(remapJsonIds(JSON.parse(configJson), VIEW_ID_KEYS, propertyIds));
  } catch {
    return configJson;
  }
}

function remapPropertyConfig(
  configJson: string,
  databaseIds: ReadonlyMap<string, string>,
  propertyIds: ReadonlyMap<string, string>,
): string {
  try {
    const parsed = JSON.parse(configJson) as unknown;
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return configJson;
    }
    const record = parsed as Record<string, unknown>;
    const relation = record.relation;
    if (typeof relation === "object" && relation !== null && !Array.isArray(relation)) {
      const body = { ...(relation as Record<string, unknown>) };
      const target = typeof body.targetDatabaseId === "string" ? body.targetDatabaseId : "";
      if (databaseIds.has(target)) {
        body.targetDatabaseId = databaseIds.get(target);
        if (typeof body.reversePropertyId === "string" && propertyIds.has(body.reversePropertyId)) {
          body.reversePropertyId = propertyIds.get(body.reversePropertyId);
        }
      } else if (target !== "") {
        body.twoWay = false;
        body.reversePropertyId = null;
      }
      record.relation = body;
    }
    const formula = record.formula;
    if (typeof formula === "object" && formula !== null && "source" in formula && typeof formula.source === "string") {
      // Stored formulas contain property IDs. Only rewrite prop(...) arguments, never text literals.
      record.formula = { ...formula, source: displayFormula(formula.source, (id) => propertyIds.get(id) ?? null) };
    }
    const rollup = record.rollup;
    if (typeof rollup === "object" && rollup !== null && !Array.isArray(rollup)) {
      const body = { ...(rollup as Record<string, unknown>) };
      if (typeof body.relationPropertyId === "string" && propertyIds.has(body.relationPropertyId)) {
        body.relationPropertyId = propertyIds.get(body.relationPropertyId);
      }
      if (typeof body.targetPropertyId === "string" && propertyIds.has(body.targetPropertyId)) {
        body.targetPropertyId = propertyIds.get(body.targetPropertyId);
      }
      record.rollup = body;
    }
    return JSON.stringify(record);
  } catch {
    return configJson;
  }
}

function remapBlockDatabase(block: StoredBlock, databaseIds: ReadonlyMap<string, string>): StoredBlock {
  if (block.type !== "databaseBlock") {
    return block;
  }
  const current = linkedDatabaseId(block);
  const nextId = current === null ? undefined : databaseIds.get(current);
  if (nextId === undefined) {
    throw new ValidationError("Database block is not allowed");
  }
  const parsed = JSON.parse(block.contentJson) as unknown;
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new ValidationError("Database block is not allowed");
  }
  const record = parsed as Record<string, unknown>;
  const props = record.props;
  if (typeof props !== "object" || props === null || Array.isArray(props)) {
    throw new ValidationError("Database block is not allowed");
  }
  return {
    ...block,
    contentJson: JSON.stringify({ ...record, props: { ...(props as Record<string, unknown>), databaseId: nextId } }),
  };
}

export async function copyInlineDatabases(
  db: D1Database,
  userId: UserId,
  sourcePageId: string,
  targetPageId: string,
  blocks: readonly StoredBlock[],
  duplicateAt?: number,
): Promise<{ blocks: StoredBlock[]; statements: D1PreparedStatement[] }> {
  const wanted: string[] = [];
  const seen = new Set<string>();
  for (const block of blocks) {
    if (block.type !== "databaseBlock") {
      continue;
    }
    const databaseId = linkedDatabaseId(block);
    if (databaseId === null) {
      throw new ValidationError("Database block is not allowed");
    }
    if (seen.has(databaseId)) {
      continue;
    }
    seen.add(databaseId);
    wanted.push(databaseId);
  }
  if (wanted.length === 0) {
    return { blocks: [...blocks], statements: [] };
  }
  const databaseIds = new Map<string, string>();
  for (const databaseId of wanted) {
    const row = await db
      .prepare(
        `SELECT id
         FROM databases
         WHERE user_id = ? AND id = ? AND page_id = ? AND placement = 'inline'`,
      )
      .bind(userId, databaseId, sourcePageId)
      .first<Row>();
    if (!row) {
      throw new ValidationError("Database block is not allowed");
    }
    databaseIds.set(databaseId, crypto.randomUUID());
  }
  const properties: { id: string; databaseId: string; type: string; name: string; configJson: string; sortKey: string }[] = [];
  for (const databaseId of wanted) {
    const result = await db
      .prepare(
        `SELECT id, type, name, config_json, sort_key
         FROM database_properties
         WHERE user_id = ? AND database_id = ?
         ORDER BY sort_key, id`,
      )
      .bind(userId, databaseId)
      .all<Row>();
    for (const row of result.results) {
      properties.push({
        id: asText(row.id),
        databaseId,
        type: asText(row.type),
        name: asText(row.name),
        configJson: asText(row.config_json),
        sortKey: asText(row.sort_key),
      });
    }
  }
  const propertyIds = new Map(properties.map((property) => [property.id, crypto.randomUUID()]));
  const statements: D1PreparedStatement[] = [];
  for (const databaseId of wanted) {
    const nextId = databaseIds.get(databaseId);
    if (nextId === undefined) {
      continue;
    }
    statements.push(
      db
        .prepare(
          `INSERT INTO databases (user_id, id, page_id, placement)
           SELECT ?, ?, ?, 'inline'
           WHERE EXISTS (
             SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
           )`,
        )
        .bind(userId, nextId, targetPageId, userId, targetPageId),
    );
  }
  for (const property of properties) {
    const nextDatabaseId = databaseIds.get(property.databaseId);
    const nextPropertyId = propertyIds.get(property.id);
    if (nextDatabaseId === undefined || nextPropertyId === undefined) {
      continue;
    }
    statements.push(
      db
        .prepare(
          `INSERT INTO database_properties (user_id, id, database_id, type, name, config_json, sort_key)
           SELECT ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (SELECT 1 FROM databases WHERE user_id = ? AND id = ?)`,
        )
        .bind(
          userId,
          nextPropertyId,
          nextDatabaseId,
          property.type,
          property.name,
          remapPropertyConfig(property.configJson, databaseIds, propertyIds),
          property.sortKey,
          userId,
          nextDatabaseId,
        ),
    );
  }
  for (const databaseId of wanted) {
    const nextDatabaseId = databaseIds.get(databaseId);
    if (nextDatabaseId === undefined) {
      continue;
    }
    const views = await db
      .prepare(
        `SELECT type, config_json
         FROM database_views
         WHERE user_id = ? AND database_id = ?
         ORDER BY id`,
      )
      .bind(userId, databaseId)
      .all<Row>();
    for (const view of views.results) {
      statements.push(
        db
          .prepare(
            `INSERT INTO database_views (user_id, id, database_id, type, config_json)
             SELECT ?, ?, ?, ?, ?
             WHERE EXISTS (SELECT 1 FROM databases WHERE user_id = ? AND id = ?)`,
          )
          .bind(
            userId,
            crypto.randomUUID(),
            nextDatabaseId,
            asText(view.type),
            remapViewConfig(asText(view.config_json), propertyIds),
            userId,
            nextDatabaseId,
          ),
      );
    }
  }
  const remapped = blocks.map((block) => remapBlockDatabase(block, databaseIds));
  if (duplicateAt === undefined) return { blocks: remapped, statements };

  // Templates only copy the schema. A duplicate owns independent rows, cells and row bodies.
  const rows: Row[] = [];
  for (const databaseId of wanted) {
    const found = await db.prepare(
      `SELECT id, database_id, title, icon, sort_key FROM pages
       WHERE user_id = ? AND database_id = ? AND deleted_at IS NULL AND is_template = 0`,
    ).bind(userId, databaseId).all<Row>();
    rows.push(...found.results);
  }
  const pageIds = new Map<string, string>([[sourcePageId, targetPageId]]);
  for (const row of rows) pageIds.set(asText(row.id), crypto.randomUUID());
  const redirect = (block: StoredBlock): StoredBlock => ({
    ...block,
    contentJson: JSON.stringify(rewriteMentions(JSON.parse(block.contentJson), pageIds)),
  });
  const relations = new Set(properties.filter((p) => p.type === "relation").map((p) => p.id));
  for (const row of rows) {
    const original = asText(row.id);
    const id = pageIds.get(original)!;
    const database = databaseIds.get(asText(row.database_id))!;
    const body = await liveBlocks(db, userId, original);
    if (body.some((block) => block.type === "databaseBlock")) {
      throw new ConflictError("Cannot duplicate a nested database");
    }
    const copied = copyBlocks(body, original, id).map(redirect);
    statements.push(
      db.prepare(
        `INSERT INTO pages (user_id, id, parent_id, database_id, position, title, icon, is_favorite,
          sort_key, created_at, updated_at, version) VALUES (?, ?, ?, ?, 0, ?, ?, 0, ?, ?, ?, 1)`,
      ).bind(userId, id, targetPageId, database, row.title, row.icon, row.sort_key, duplicateAt, duplicateAt),
      ...indexedCopy(db, userId, id, asText(row.title), copied, duplicateAt),
    );
    const cells = await db.prepare(
      "SELECT property_id, value_json FROM page_properties WHERE user_id = ? AND page_id = ?",
    ).bind(userId, original).all<Row>();
    for (const cell of cells.results) {
      const source = asText(cell.property_id);
      const property = propertyIds.get(source);
      if (!property) throw new ConflictError("Missing source property");
      const value = relations.has(source)
        ? JSON.stringify(parseIdList(cell.value_json).map((key) => pageIds.get(key) ?? key))
        : asText(cell.value_json);
      statements.push(db.prepare(
        "INSERT INTO page_properties (user_id, page_id, property_id, value_json) VALUES (?, ?, ?, ?)",
      ).bind(userId, id, property, value));
    }
  }
  return { blocks: remapped.map(redirect), statements };
}

export function indexedCopy(db: D1Database, userId: UserId, id: string, title: string, blocks: StoredBlock[], timestamp: number) {
  return [
    searchUpsert(db, userId, "page", id, id, title),
    ...copiedBlockStatements(db, userId, id, blocks, timestamp),
    ...blocks.map((block) => searchUpsert(db, userId, "block", block.id, id, blockPlainText(block.contentJson))),
  ];
}
