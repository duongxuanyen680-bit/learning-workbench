import {
  PLACEMENTS, PROPERTY_TYPES, ROLLUP_FNS, STATUS_GROUPS, VIEW_TYPES, isRecord,
  type DatabaseCreated, type DatabaseDetail, type DatabaseProperty, type DatabaseQueryRow, type FilterGroup, type FilterNode,
  type LivePage, type PageDatabaseLink, type Placement, type PropertyType, type PublicCell, type PublicOption,
  type RollupConfig, type ViewConfig, type ViewFilter, type ViewSort,
} from "@workbench/domain";
import { load, nextCursor, orNull, path, send } from "./http";
import { readLivePage } from "./pages";
import { count, flag, listOf, nullable, oneOf, optional, record, shape, text, type Reader } from "./read";

export type PropertyWrite = {
  name: string;
  type: PropertyType;
  options?: Omit<PublicOption, "id">[];
  relation?: { targetDatabaseId: string; twoWay: boolean };
  rollup?: RollupConfig;
  formula?: { source: string };
};

type PropertyChange = Pick<PropertyWrite, "rollup" | "formula"> & { relation?: { twoWay: boolean } };

type VisibleDatabase = { id: string; pageId: string; title: string };

const readProperty = shape<DatabaseProperty>({
  id: text,
  name: text,
  type: oneOf(PROPERTY_TYPES),
  options: listOf(shape<PublicOption>({ id: text, name: text, group: optional(oneOf(STATUS_GROUPS)) })),
  relation: nullable(shape({ targetDatabaseId: text, twoWay: flag, reversePropertyId: nullable(text) })),
  rollup: nullable(shape<RollupConfig>({ relationPropertyId: text, targetPropertyId: nullable(text), fn: oneOf(ROLLUP_FNS) })),
  formula: nullable(shape({ source: text })),
});

const readFilterValue: Reader<string | number | boolean> = (value) =>
  typeof value === "number" ? count(value) : typeof value === "boolean" ? value : text(value);
const readFilter = shape<ViewFilter>({ propertyId: text, operator: text, value: optional(readFilterValue) });
const readSort = shape<ViewSort>({ propertyId: text, direction: oneOf(["asc", "desc"]) });
const readNode: Reader<FilterNode> = (value) => (isRecord(value) && "items" in value ? readGroup(value) : readFilter(value));
const readGroup: Reader<FilterGroup> = shape<FilterGroup>({ op: oneOf(["and", "or"]), items: (value) => listOf(readNode)(value) });

const view = {
  filters: listOf(readFilter),
  sorts: listOf(readSort),
  type: oneOf(VIEW_TYPES),
  groupPropertyId: nullable(text),
  coverPropertyId: nullable(text),
  datePropertyId: nullable(text),
  filter: nullable(readGroup),
};
const readView = shape<ViewConfig>({
  ...view,
  type: optional(view.type),
  groupPropertyId: optional(view.groupPropertyId),
  coverPropertyId: optional(view.coverPropertyId),
  datePropertyId: optional(view.datePropertyId),
  filter: optional(view.filter),
});

const createdFields = { id: text, pageId: text, placement: oneOf(PLACEMENTS) };
const readDatabaseCreated = shape<DatabaseCreated>(createdFields);
const readDatabaseDetail = shape<DatabaseDetail>({ ...createdFields, ...view, properties: listOf(readProperty) });

const readRelationTarget = shape({ pageId: text, title: text });
const readFileCell = shape({ fileId: text, name: nullable(text) });
const readFailedCell = shape({ error: oneOf(["type", "divide", "cycle", "missing", "syntax"]) });
const readCell: Reader<PublicCell> = (value) => {
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
  if (Array.isArray(value)) return typeof value[0] === "string" ? listOf(text)(value) : listOf(readRelationTarget)(value);
  return "error" in record(value) ? readFailedCell(value) : readFileCell(value);
};
const readCells: Reader<DatabaseQueryRow["cells"]> = (value) =>
  Object.fromEntries(Object.entries(record(value)).map(([id, cell]) => [id, nullable(readCell)(cell)]));
const readRow = shape<DatabaseQueryRow>({ id: text, title: text, createdAt: text, updatedAt: text, cells: readCells });

const linkReaders: { [R in PageDatabaseLink["role"]]: Reader<Extract<PageDatabaseLink, { role: R }>> } = {
  host: shape({ role: oneOf(["host"]), id: text, pageId: text, placement: oneOf(["page"]) }),
  inline: shape({ role: oneOf(["inline"]), id: text, pageId: text, placement: oneOf(["inline"]) }),
  row: shape({ role: oneOf(["row"]), databaseId: text, hostPageId: text }),
};
const readPageLink: Reader<PageDatabaseLink> = (value) => linkReaders[oneOf(["host", "inline", "row"])(record(value).role)](value);

const readVisible = shape<{ databases: VisibleDatabase[]; nextCursor: string | null }>({
  databases: listOf(shape<VisibleDatabase>({ id: text, pageId: text, title: text })), nextCursor,
});
const readRows = shape<{ rows: DatabaseQueryRow[]; nextCursor: string | null }>({ rows: listOf(readRow), nextCursor });
const readImported = shape<{ rowIds: string[] }>({ rowIds: listOf(text) });

/** 页面和数据库的关系：本身是数据库、内嵌数据库，或是其中一行。都不是时返回 null。 */
export function loadPageDatabaseLink(pageId: string): Promise<PageDatabaseLink | null> {
  return orNull(load(path`/api/pages/${pageId}/database`, readPageLink));
}

export function createDatabase(pageId: string, placement: Placement): Promise<DatabaseCreated> {
  return load("/api/databases", readDatabaseCreated, { method: "POST", json: { pageId, placement } });
}

export function loadDatabase(id: string): Promise<DatabaseDetail> {
  return load(path`/api/databases/${id}`, readDatabaseDetail);
}

/** 只取第一页，最多 50 个。 */
export function loadVisibleDatabases(): Promise<{ databases: VisibleDatabase[]; nextCursor: string | null }> {
  return load("/api/databases", readVisible, { query: { pageSize: "50" } });
}

export function saveDatabaseView(id: string, config: ViewConfig): Promise<ViewConfig> {
  return load(path`/api/databases/${id}/view`, readView, { method: "PUT", json: config });
}

export function createDatabaseProperty(id: string, input: PropertyWrite): Promise<DatabaseProperty> {
  return load(path`/api/databases/${id}/properties`, readProperty, { method: "POST", json: input });
}

export function updateDatabaseProperty(id: string, propertyId: string, patch: PropertyChange): Promise<DatabaseProperty> {
  return load(path`/api/databases/${id}/properties/${propertyId}`, readProperty, { method: "PATCH", json: patch });
}

export async function deleteDatabaseProperty(id: string, propertyId: string): Promise<void> {
  await send(path`/api/databases/${id}/properties/${propertyId}`, { method: "DELETE" });
}

export function loadDatabaseRows(
  id: string, cursor: string | null, unfiltered = false,
): Promise<{ rows: DatabaseQueryRow[]; nextCursor: string | null }> {
  return load(path`/api/databases/${id}/rows`, readRows, { query: { pageSize: "50", cursor, unfiltered: unfiltered ? "1" : null } });
}

export function createDatabaseRow(id: string, title: string, idempotencyKey: string, templateId?: string): Promise<LivePage> {
  return load(path`/api/databases/${id}/rows`, readLivePage, { method: "POST", json: { title, templateId }, idempotencyKey });
}

export async function deleteDatabaseRow(id: string, pageId: string): Promise<void> {
  await send(path`/api/databases/${id}/rows/${pageId}`, { method: "DELETE" });
}

export function saveDatabaseCell(id: string, pageId: string, propertyId: string, value: unknown): Promise<DatabaseQueryRow> {
  return load(path`/api/databases/${id}/rows/${pageId}/cells`, readRow, { method: "PUT", json: { propertyId, value } });
}

export async function loadDatabaseCsv(id: string): Promise<string> {
  return (await send(path`/api/databases/${id}/csv`)).text();
}

/** 返回新增行的编号。 */
export async function importDatabaseCsv(id: string, csv: string, idempotencyKey: string): Promise<string[]> {
  const imported = await load(path`/api/databases/${id}/csv`, readImported, {
    method: "POST", body: { type: "text/csv; charset=utf-8", text: csv }, idempotencyKey,
  });
  return imported.rowIds;
}
