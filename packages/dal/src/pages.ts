import {
  MAX_RECORD_JSON_BYTES,
  ROW_ID_PATTERN,
  TRASH_RETENTION_MS,
  ValidationError,
  ConflictError,
  asUserId,
  calendarDay,
  extractBlockText,
  fileReferenceAllowed,
  markdownToPage,
  pageToMarkdown,
  readBlockContent,
  parseRowId,
  sortKeyBetween,
  type Backlink,
  type ChangeKind,
  type ChangeRow,
  type CursorPage,
  type ListQuery,
  type LivePage,
  type ObjectStore,
  type MarkdownDraft,
  type MarkdownSourceBlock,
  type PageBlock,
  type PageCreate,
  type PageMove,
  type PagePatch,
  type SnapshotDetail,
  type SnapshotHead,
  type SnapshotSaved,
  type SnapshotSource,
  type TemplateCreate,
  type TemplateCreated,
  type TemplateSummary,
  type TrashBlock,
  type TrashPage,
  type UserId,
} from "@workbench/domain";
import { asInt, asText, chunks, encodeCursor, resolvePage, takenRows, type Row } from "./sql";
import {
  LIVE_COLUMNS,
  livePage,
  isCreateKeyConflict,
  MAX_COPIED_BLOCKS,
  type StoredBlock,
  storedBlock,
  liveBlocks,
  assertCopyLimit,
  copyBlocks,
  replaceBlockLinkStatements,
  copiedBlockStatements,
  blockPlainText,
  sha256Hex,
  trashPage,
  searchUpsert,
  restoreRowStatements,
} from "./page-shared";

function changeKind(value: string): ChangeKind {
  if (value === "block" || value === "file" || value === "page") {
    return value;
  }
  throw new ValidationError("Invalid cursor");
}

function parseChangeCursor(cursor: string): { updatedAt: number; kind: ChangeKind; id: string } {
  const [stamp, kind, id, extra] = cursor.split("\n");
  if (
    stamp === undefined
    || kind === undefined
    || id === undefined
    || extra !== undefined
    || !/^(0|[1-9][0-9]*)$/.test(stamp)
    || !Number.isSafeInteger(Number(stamp))
  ) {
    throw new ValidationError("Invalid cursor");
  }
  return { updatedAt: Number(stamp), kind: changeKind(kind), id: parseRowId(id) };
}

function changeRow(row: Row): ChangeRow {
  return {
    kind: changeKind(asText(row.kind)),
    id: asText(row.id),
    updatedAt: new Date(asInt(row.updated_at)).toISOString(),
    deleted: asInt(row.deleted) === 1,
  };
}

function isPageInsertConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /page_inserts/i.test(message) && /create_key/i.test(message);
}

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

function placeCopiedRoots(copied: StoredBlock[], pageBlocks: readonly StoredBlock[], afterBlockId: string | null): void {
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

const MAX_SNAPSHOTS = 30;

function linkedDatabaseId(block: StoredBlock): string | null {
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

function hashPayload(page: { title: string; icon: string | null }, blocks: readonly StoredBlock[]): string {
  return JSON.stringify({
    title: page.title,
    icon: page.icon,
    blocks: blocks.map((block) => ({
      id: block.id,
      parentBlockId: block.parentBlockId,
      sortKey: block.sortKey,
      type: block.type,
      contentJson: block.contentJson,
    })),
  });
}

const SNAPSHOT_DAY_LIMIT = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

function taipeiDayIndex(day: string): number {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(day);
  if (!match) {
    return 0;
  }
  return Math.floor(Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3])) / DAY_MS);
}

function keptSnapshotIds(
  rows: readonly { id: string; createdAt: number }[],
  nowMs: number,
  protectId: string | null,
): Set<string> {
  const sorted = [...rows].sort((left, right) => {
    if (left.createdAt !== right.createdAt) {
      return right.createdAt - left.createdAt;
    }
    if (left.id === right.id) {
      return 0;
    }
    return left.id < right.id ? 1 : -1;
  });
  const keep = new Set<string>();
  const seenDay = new Set<string>();
  const today = taipeiDayIndex(calendarDay(nowMs));
  for (let index = 0; index < sorted.length; index += 1) {
    const row = sorted[index];
    if (!row) {
      continue;
    }
    const day = calendarDay(row.createdAt);
    if (index < MAX_SNAPSHOTS) {
      keep.add(row.id);
      seenDay.add(day);
      continue;
    }
    if (seenDay.has(day)) {
      continue;
    }
    seenDay.add(day);
    if (today - taipeiDayIndex(day) < SNAPSHOT_DAY_LIMIT) {
      keep.add(row.id);
    }
  }
  if (protectId !== null) {
    keep.add(protectId);
  }
  return keep;
}

const SNIPPET_LIMIT = 160;

function collectSnippet(value: unknown, parts: string[]): void {
  if (typeof value === "string") {
    parts.push(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      collectSnippet(item, parts);
    }
    return;
  }
  if (typeof value !== "object" || value === null) {
    return;
  }
  const record = value as Record<string, unknown>;
  if (record.type === "pageMention") {
    return;
  }
  if (typeof record.text === "string") {
    parts.push(record.text);
  }
  for (const [key, child] of Object.entries(record)) {
    if (key === "text" || key === "styles" || key === "props" || key === "type" || typeof child === "string") {
      continue;
    }
    collectSnippet(child, parts);
  }
}

function blockSnippet(contentJson: string): string {
  let content: unknown = null;
  try {
    content = readBlockContent(JSON.parse(contentJson)).content;
  } catch {
    return "";
  }
  const parts: string[] = [];
  collectSnippet(content, parts);
  const lines = parts.join("").split("\n").slice(0, 2).join("\n");
  const chars = Array.from(lines);
  if (chars.length <= SNIPPET_LIMIT) {
    return lines;
  }
  return `${chars.slice(0, SNIPPET_LIMIT - 1).join("")}…`;
}

function snapshotText(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return asText(value);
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

function snapshotBlock(row: Row, createdAt: string): PageBlock {
  const stored = readBlockContent(JSON.parse(asText(row.content_json)));
  return {
    id: asText(row.block_id),
    parentBlockId: row.parent_block_id === null || row.parent_block_id === undefined ? null : asText(row.parent_block_id),
    sortKey: asText(row.sort_key),
    type: asText(row.type),
    props: stored.props,
    content: stored.content,
    version: 1,
    updatedAt: createdAt,
  };
}

function treeCursor(parentId: string | null, sortKey: string, id: string): string {
  return encodeCursor(`${parentId ?? ""}\n${sortKey}\n${id}`);
}

function favoriteCursor(sortKey: string, id: string): string {
  return encodeCursor(`${sortKey}\n${id}`);
}

function parseTreeCursor(cursor: string): { parentId: string; sortKey: string; id: string } {
  const [parentId, sortKey, id, extra] = cursor.split("\n");
  if (parentId === undefined || sortKey === undefined || id === undefined || extra !== undefined) {
    throw new ValidationError("Invalid cursor");
  }
  if (parentId !== "") {
    parseRowId(parentId);
  }
  if (!/^[0-9A-Za-z]+$/.test(sortKey) || !ROW_ID_PATTERN.test(id)) {
    throw new ValidationError("Invalid cursor");
  }
  return { parentId, sortKey, id };
}

function parseFavoriteCursor(cursor: string): { sortKey: string; id: string } {
  const [sortKey, id, extra] = cursor.split("\n");
  if (sortKey === undefined || id === undefined || extra !== undefined) {
    throw new ValidationError("Invalid cursor");
  }
  if (!/^[0-9A-Za-z]+$/.test(sortKey) || !ROW_ID_PATTERN.test(id)) {
    throw new ValidationError("Invalid cursor");
  }
  return { sortKey, id };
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
    pageTitle: row.page_title === null || row.page_title === undefined ? "" : asText(row.page_title),
    type,
    title: blockTrashTitle(type, asText(row.content_json)),
    deletedAt: typeof row.deleted_at === "number" ? new Date(row.deleted_at).toISOString() : new Date(0).toISOString(),
  };
}

function deleteSearchForPages(db: D1Database, userId: UserId, pageIds: readonly string[]): D1PreparedStatement | null {
  if (pageIds.length === 0) {
    return null;
  }
  const marks = pageIds.map(() => "?").join(", ");
  return db
    .prepare(`DELETE FROM search_docs WHERE user_id = ? AND page_id IN (${marks}) AND kind <> 'file'`)
    .bind(userId, ...pageIds);
}

async function rebuildSearch(db: D1Database, userId: UserId, pageIds: readonly string[]): Promise<void> {
  if (pageIds.length === 0) {
    return;
  }
  const marks = pageIds.map(() => "?").join(", ");
  const pageRows = await db
    .prepare(
      `SELECT id, title FROM pages
       WHERE user_id = ? AND deleted_at IS NULL AND id IN (${marks})`,
    )
    .bind(userId, ...pageIds)
    .all<Row>();
  const blockRows = await db
    .prepare(
      `SELECT id, page_id, content_json FROM blocks
       WHERE user_id = ? AND deleted_at IS NULL AND page_id IN (${marks})`,
    )
    .bind(userId, ...pageIds)
    .all<Row>();
  const fileRows = await db
    .prepare(
      `SELECT id, page_id, name FROM files
       WHERE user_id = ? AND status = 'ready' AND name IS NOT NULL AND page_id IN (${marks})`,
    )
    .bind(userId, ...pageIds)
    .all<Row>();
  const keptText = new Map<string, string>();
  if (fileRows.results.length > 0) {
    const fileIds = fileRows.results.map((file) => asText(file.id));
    const idMarks = fileIds.map(() => "?").join(", ");
    const prior = await db
      .prepare(
        `SELECT d.doc_id AS doc_id, d.text AS text
         FROM search_docs d
         JOIN file_text t ON t.user_id = d.user_id AND t.file_id = d.doc_id
         WHERE d.user_id = ? AND d.kind = 'file' AND t.state = 'done' AND d.doc_id IN (${idMarks})`,
      )
      .bind(userId, ...fileIds)
      .all<Row>();
    for (const row of prior.results) {
      keptText.set(asText(row.doc_id), asText(row.text));
    }
  }
  const statements: D1PreparedStatement[] = [
    db.prepare(`DELETE FROM search_docs WHERE user_id = ? AND page_id IN (${marks})`).bind(userId, ...pageIds),
  ];
  for (const page of pageRows.results) {
    const title = asText(page.title);
    if (title !== "") {
      statements.push(searchUpsert(db, userId, "page", asText(page.id), asText(page.id), title));
    }
  }
  for (const block of blockRows.results) {
    const stored = readBlockContent(JSON.parse(asText(block.content_json)));
    const text = extractBlockText(stored.content);
    if (text !== "") {
      statements.push(searchUpsert(db, userId, "block", asText(block.id), asText(block.page_id), text));
    }
  }
  for (const file of fileRows.results) {
    const name = asText(file.name);
    const indexed = keptText.get(asText(file.id)) ?? name;
    if (indexed !== "") {
      statements.push(searchUpsert(db, userId, "file", asText(file.id), asText(file.page_id), indexed));
    }
  }
  await db.batch(statements);
}

function parseTrashCursor(cursor: string): { deletedAt: number; id: string } {
  const [deletedAt, id, extra] = cursor.split("\n");
  if (deletedAt === undefined || id === undefined || extra !== undefined) {
    throw new ValidationError("Invalid cursor");
  }
  if (!/^[0-9]+$/.test(deletedAt) || !ROW_ID_PATTERN.test(id)) {
    throw new ValidationError("Invalid cursor");
  }
  return { deletedAt: Number(deletedAt), id };
}

type CompareNode = {
  type: string;
  props: Record<string, unknown>;
  content: unknown;
  children: CompareNode[];
};

function sourceBlock(block: StoredBlock): MarkdownSourceBlock {
  let props: Record<string, unknown> = {};
  let content: unknown = null;
  try {
    const stored = readBlockContent(JSON.parse(block.contentJson));
    props = stored.props;
    content = stored.content;
  } catch {
    content = null;
  }
  return {
    id: block.id,
    parentBlockId: block.parentBlockId,
    sortKey: block.sortKey,
    type: block.type,
    props,
    content,
  };
}

function sameValue(left: unknown, right: unknown): boolean {
  if (left === right) {
    return true;
  }
  if (typeof left !== typeof right || left === null || right === null) {
    return false;
  }
  if (Array.isArray(left) || Array.isArray(right)) {
    if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) {
      return false;
    }
    return left.every((item, index) => sameValue(item, right[index]));
  }
  if (typeof left === "object" && typeof right === "object") {
    const leftRecord = left as Record<string, unknown>;
    const rightRecord = right as Record<string, unknown>;
    const keys = new Set([...Object.keys(leftRecord), ...Object.keys(rightRecord)]);
    for (const key of keys) {
      if (!sameValue(leftRecord[key], rightRecord[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function sameTree(left: readonly CompareNode[], right: readonly CompareNode[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  for (let index = 0; index < left.length; index += 1) {
    const a = left[index];
    const b = right[index];
    if (!a || !b || a.type !== b.type || !sameValue(a.props, b.props) || !sameValue(a.content, b.content) || !sameTree(a.children, b.children)) {
      return false;
    }
  }
  return true;
}

function draftTree(nodes: readonly MarkdownDraft[]): CompareNode[] {
  return nodes.map((node) => ({
    type: node.type,
    props: node.props,
    content: node.content,
    children: draftTree(node.children),
  }));
}

function storedTree(blocks: readonly StoredBlock[]): CompareNode[] {
  const nodes = blocks.map((block) => {
    const source = sourceBlock(block);
    return {
      id: source.id,
      parentId: source.parentBlockId,
      sortKey: source.sortKey,
      type: source.type,
      props: source.props,
      content: source.content,
    };
  });
  const byParent = new Map<string, typeof nodes>();
  for (const node of nodes) {
    const key = node.parentId ?? "";
    const list = byParent.get(key) ?? [];
    list.push(node);
    byParent.set(key, list);
  }
  for (const list of byParent.values()) {
    list.sort((left, right) => {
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
    });
  }
  const walk = (parentId: string | null): CompareNode[] =>
    (byParent.get(parentId ?? "") ?? []).map((node) => ({
      type: node.type,
      props: node.props,
      content: node.content,
      children: walk(node.id),
    }));
  return walk(null);
}

function blockContentJson(props: Record<string, unknown>, content: unknown): string {
  const text = JSON.stringify({ props, content });
  if (text === undefined || new TextEncoder().encode(text).byteLength > MAX_RECORD_JSON_BYTES) {
    throw new ValidationError("Block is larger than 32KB");
  }
  return text;
}

function flattenDrafts(nodes: readonly MarkdownDraft[]): StoredBlock[] {
  const stored: StoredBlock[] = [];
  const walk = (items: readonly MarkdownDraft[], parentId: string | null): void => {
    let previous: string | null = null;
    for (const item of items) {
      const id = crypto.randomUUID();
      const sortKey = sortKeyBetween(previous, null);
      previous = sortKey;
      stored.push({
        id,
        parentBlockId: parentId,
        sortKey,
        type: item.type,
        contentJson: blockContentJson(item.props, item.content),
      });
      walk(item.children, id);
    }
  };
  walk(nodes, null);
  return stored;
}

function textParagraph(name: string): MarkdownDraft {
  return { type: "paragraph", props: {}, content: [{ type: "text", text: name, styles: {} }], children: [] };
}

function collectFileIds(nodes: readonly MarkdownDraft[], into: Set<string>): void {
  for (const node of nodes) {
    if (node.type === "fileLink" && typeof node.props.fileId === "string") {
      into.add(node.props.fileId);
    }
    collectFileIds(node.children, into);
  }
}

function collectMentionIds(value: unknown, into: Set<string>): void {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectMentionIds(item, into);
    }
    return;
  }
  if (typeof value !== "object" || value === null) {
    return;
  }
  const record = value as Record<string, unknown>;
  if (record.type === "pageMention" && typeof record.props === "object" && record.props !== null && !Array.isArray(record.props)) {
    const pageId = (record.props as Record<string, unknown>).pageId;
    if (typeof pageId === "string") {
      into.add(pageId);
    }
  }
  for (const child of Object.values(record)) {
    collectMentionIds(child, into);
  }
}

function collectDraftMentions(nodes: readonly MarkdownDraft[], into: Set<string>): void {
  for (const node of nodes) {
    collectMentionIds(node.content, into);
    collectDraftMentions(node.children, into);
  }
}

function rewriteMentionContent(value: unknown, live: ReadonlySet<string>): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => rewriteMentionContent(item, live));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const record = value as Record<string, unknown>;
  if (record.type === "pageMention" && typeof record.props === "object" && record.props !== null && !Array.isArray(record.props)) {
    const pageId = (record.props as Record<string, unknown>).pageId;
    if (typeof pageId === "string" && !live.has(pageId)) {
      return { type: "text", text: `[page](page:${pageId})`, styles: {} };
    }
  }
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    next[key] = rewriteMentionContent(child, live);
  }
  return next;
}

function resolveDraftNode(
  node: MarkdownDraft,
  files: ReadonlyMap<string, string>,
  live: ReadonlySet<string>,
): MarkdownDraft {
  if (node.type === "fileLink") {
    const fileId = typeof node.props.fileId === "string" ? node.props.fileId : "";
    const name = typeof node.props.name === "string" ? node.props.name : "";
    const contentType = files.get(fileId);
    if (contentType === undefined) {
      return textParagraph(name);
    }
    const type = contentType === "application/pdf" ? "pdfBlock" : contentType.startsWith("image/") ? "imageBlock" : "fileBlock";
    if (!fileReferenceAllowed(type, contentType)) {
      return textParagraph(name);
    }
    return { type, props: { fileId, name, contentType }, content: null, children: [] };
  }
  return {
    type: node.type,
    props: node.props,
    content: rewriteMentionContent(node.content, live),
    children: node.children.map((child) => resolveDraftNode(child, files, live)),
  };
}

async function idsIn(db: D1Database, userId: UserId, sql: string, ids: readonly string[]): Promise<Row[]> {
  const rows: Row[] = [];
  for (const group of chunks(ids, 40)) {
    const marks = group.map(() => "?").join(", ");
    const result = await db.prepare(sql.replace("IN (?)", `IN (${marks})`)).bind(userId, ...group).all<Row>();
    rows.push(...result.results);
  }
  return rows;
}

async function resolveMarkdownDrafts(db: D1Database, userId: UserId, nodes: readonly MarkdownDraft[]): Promise<MarkdownDraft[]> {
  const fileIds = new Set<string>();
  const mentionIds = new Set<string>();
  collectFileIds(nodes, fileIds);
  collectDraftMentions(nodes, mentionIds);
  const files = new Map<string, string>();
  const fileRows = await idsIn(
    db,
    userId,
    "SELECT id, content_type FROM files WHERE user_id = ? AND status = 'ready' AND id IN (?)",
    [...fileIds],
  );
  for (const row of fileRows) {
    files.set(asText(row.id), asText(row.content_type));
  }
  const live = new Set<string>();
  const pageRows = await idsIn(
    db,
    userId,
    "SELECT id FROM pages WHERE user_id = ? AND deleted_at IS NULL AND id IN (?)",
    [...mentionIds],
  );
  for (const row of pageRows) {
    live.add(asText(row.id));
  }
  return nodes.map((node) => resolveDraftNode(node, files, live));
}

async function plainPageForKey(db: D1Database, userId: UserId, createKey: string): Promise<LivePage | null> {
  const row = await db
    .prepare(
      `SELECT ${LIVE_COLUMNS}
       FROM pages
       WHERE user_id = ? AND create_key = ? AND database_id IS NULL AND deleted_at IS NULL AND is_template = 0`,
    )
    .bind(userId, createKey)
    .first<Row>();
  return row ? livePage(row) : null;
}

async function markdownImportMatches(
  db: D1Database,
  userId: UserId,
  pageId: string,
  title: string,
  parentId: string | null,
  drafts: readonly MarkdownDraft[],
): Promise<boolean> {
  const row = await db
    .prepare(
      `SELECT ${LIVE_COLUMNS}
       FROM pages
       WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
    )
    .bind(userId, pageId)
    .first<Row>();
  if (!row) {
    return false;
  }
  const page = livePage(row);
  if (page.title !== title || page.parentId !== parentId) {
    return false;
  }
  const blocks = await liveBlocks(db, userId, pageId);
  return sameTree(storedTree(blocks), draftTree(drafts));
}

export function pageMethods(db: D1Database, userId: UserId, objects: ObjectStore, now: () => number) {
  async function getPage(id: string): Promise<LivePage | null> {
    const row = await db
      .prepare(
        `SELECT ${LIVE_COLUMNS}
         FROM pages
         WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
      )
      .bind(userId, id)
      .first<Row>();
    return row ? livePage(row) : null;
  }

  async function siblingKey(id: string, parentId: string | null, upper: string | null): Promise<string | null> {
    const row = await db
      .prepare(
        `SELECT sort_key AS key
         FROM pages
         WHERE user_id = ? AND deleted_at IS NULL AND id != ?
           AND ((? IS NULL AND parent_id IS NULL) OR parent_id = ?)
           AND (? IS NULL OR sort_key < ?)
         ORDER BY sort_key DESC
         LIMIT 1`,
      )
      .bind(userId, id, parentId, parentId, upper, upper)
      .first<Row>();
    return row ? asText(row.key) : null;
  }

  async function deleteWhere(predicate: string, binds: unknown[]): Promise<boolean> {
    const deletedAt = now();
    const cte = `
      WITH RECURSIVE seed(id) AS (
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

  async function purgeExpiredBlocks(cutoff: number): Promise<void> {
    const roots = await db
      .prepare(
        `SELECT id FROM blocks
         WHERE user_id = ? AND deleted_at IS NOT NULL AND deleted_at < ? AND trashed_root = id`,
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

  async function purgeExpired(): Promise<void> {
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
      await deleteWhere("deleted_at IS NOT NULL AND deleted_at < ?", [cutoff]);
    }
    await purgeExpiredBlocks(cutoff);
  }

  function snapshotHead(row: Row): SnapshotHead {
    const source = asText(row.source);
    if (source !== "auto" && source !== "manual") {
      throw new Error("Unexpected snapshot source");
    }
    return {
      id: asText(row.id),
      createdAt: new Date(asInt(row.created_at)).toISOString(),
      source,
    };
  }

  function parseStampCursor(cursor: string): { stamp: number; id: string } {
    const [stamp, id, extra] = cursor.split("\n");
    if (stamp === undefined || id === undefined || extra !== undefined || !/^[0-9]+$/.test(stamp)) {
      throw new ValidationError("Invalid cursor");
    }
    return { stamp: Number(stamp), id: parseRowId(id) };
  }

  async function createTemplate(input: TemplateCreate, createKey: string | null = null): Promise<TemplateCreated | null> {
    const timestamp = now();
    if (input.kind === "page") {
      if (createKey !== null) {
        const replay = await replayPlainPage(createKey, input.title, null, true);
        if (replay) {
          return { id: replay.id, title: replay.title, kind: "page", databaseId: null, pageId: replay.id };
        }
      }
      const id = crypto.randomUUID();
      const upper = await siblingKey(id, null, null);
      const sortKey = sortKeyBetween(upper, null);
      let row: Row | undefined;
      try {
        const inserted = await db
          .prepare(
            `INSERT INTO pages (
               user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
               created_at, updated_at, version, is_template, create_key, origin_page_id
             )
             VALUES (?, ?, NULL, 0, ?, NULL, 0, ?, ?, ?, 1, 1, ?, NULL)
             RETURNING ${LIVE_COLUMNS}`,
          )
          .bind(userId, id, input.title, sortKey, timestamp, timestamp, createKey)
          .all<Row>();
        row = inserted.results[0];
      } catch (error) {
        if (createKey === null || !isCreateKeyConflict(error)) {
          throw error;
        }
        const replay = await replayPlainPage(createKey, input.title, null, true);
        if (!replay) {
          throw new ConflictError("Create key is in progress");
        }
        return { id: replay.id, title: replay.title, kind: "page", databaseId: null, pageId: replay.id };
      }
      if (!row) {
        return null;
      }
      const page = livePage(row);
      await searchUpsert(db, userId, "page", page.id, page.id, page.title).run();
      return { id: page.id, title: page.title, kind: "page", databaseId: null, pageId: page.id };
    }
    if (input.databaseId === null) {
      return null;
    }
    const databaseId = parseRowId(input.databaseId);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      const host = await db
        .prepare(
          `SELECT owned.page_id AS page_id
           FROM databases AS owned
           JOIN pages AS host
             ON host.user_id = owned.user_id
            AND host.id = owned.page_id
            AND host.deleted_at IS NULL
           WHERE owned.user_id = ? AND owned.id = ? AND owned.placement IN ('page', 'inline')`,
        )
        .bind(userId, databaseId)
        .first<Row>();
      if (!host) {
        return null;
      }
      const pageId = asText(host.page_id);
      const id = crypto.randomUUID();
      const upper = await db
        .prepare(
          `SELECT sort_key AS key
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL AND id != ? AND parent_id = ?
           ORDER BY sort_key DESC
           LIMIT 1`,
        )
        .bind(userId, id, pageId)
        .first<Row>();
      const sortKey = sortKeyBetween(upper ? asText(upper.key) : null, null);
      const inserted = await db
        .prepare(
          `INSERT INTO pages (
             user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
             created_at, updated_at, version, database_id, create_key, is_template
           )
           SELECT ?, ?, ?, 0, ?, NULL, 0, ?, ?, ?, 1, ?, NULL, 1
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
          pageId,
          input.title,
          sortKey,
          timestamp,
          timestamp,
          databaseId,
          userId,
          databaseId,
          userId,
          pageId,
          sortKey,
        )
        .all<Row>();
      const row = inserted.results[0];
      if (!row) {
        continue;
      }
      const page = livePage(row);
      await searchUpsert(db, userId, "page", page.id, page.id, page.title).run();
      return { id: page.id, title: page.title, kind: "database", databaseId, pageId: page.id };
    }
    throw new ConflictError("Template was not created");
  }

  async function listTemplates(
    filter: { kind: "page" } | { databaseId: string },
    query?: ListQuery,
  ): Promise<CursorPage<TemplateSummary>> {
    const page = resolvePage(query, 512);
    const after = page.cursor === null ? "" : parseRowId(page.cursor);
    const result =
      "kind" in filter
        ? await db
            .prepare(
              `SELECT id, title
               FROM pages
               WHERE user_id = ? AND deleted_at IS NULL AND is_template = 1 AND database_id IS NULL AND id > ?
               ORDER BY id ASC
               LIMIT ?`,
            )
            .bind(userId, after, page.pageSize + 1)
            .all<Row>()
        : await db
            .prepare(
              `SELECT id, title, database_id
               FROM pages
               WHERE user_id = ? AND deleted_at IS NULL AND is_template = 1 AND database_id = ? AND id > ?
               ORDER BY id ASC
               LIMIT ?`,
            )
            .bind(userId, parseRowId(filter.databaseId), after, page.pageSize + 1)
            .all<Row>();
    const taken = takenRows(result.results, page.pageSize);
    const last = taken.kept[taken.kept.length - 1];
    return {
      items: taken.kept.map((row) => ({
        id: asText(row.id),
        title: asText(row.title),
        kind: "kind" in filter ? "page" : "database",
        databaseId: "kind" in filter ? null : asText(row.database_id),
      })),
      nextCursor: taken.hasMore && last !== undefined ? encodeCursor(asText(last.id)) : null,
    };
  }

  async function listBacklinks(pageId: string, query?: ListQuery): Promise<CursorPage<Backlink> | null> {
    if (!(await getPage(pageId))) {
      return null;
    }
    const page = resolvePage(query, 512);
    const start = page.cursor === null ? null : parseStampCursor(page.cursor);
    const result = await db
      .prepare(
        `SELECT source.id AS page_id, source.title AS title, source.updated_at AS updated_at,
                (
                  SELECT block.content_json
                  FROM blocks AS block
                  JOIN page_links AS inner_link
                    ON inner_link.user_id = block.user_id
                   AND inner_link.source_block_id = block.id
                  WHERE block.user_id = source.user_id
                    AND block.page_id = source.id
                    AND block.deleted_at IS NULL
                    AND inner_link.target_page_id = ?
                    AND inner_link.source_page_id = source.id
                  ORDER BY block.updated_at DESC, block.id DESC
                  LIMIT 1
                ) AS content_json
         FROM page_links AS link
         JOIN pages AS source
           ON source.user_id = link.user_id
          AND source.id = link.source_page_id
          AND source.deleted_at IS NULL
          AND source.is_template = 0
         JOIN blocks AS block
           ON block.user_id = link.user_id
          AND block.id = link.source_block_id
          AND block.page_id = source.id
          AND block.deleted_at IS NULL
         WHERE link.user_id = ?
           AND link.target_page_id = ?
           AND link.source_page_id != link.target_page_id
           AND (
             ? IS NULL
             OR source.updated_at < ?
             OR (source.updated_at = ? AND source.id < ?)
           )
         GROUP BY source.id, source.user_id, source.title, source.updated_at
         ORDER BY source.updated_at DESC, source.id DESC
         LIMIT ?`,
      )
      .bind(
        pageId,
        userId,
        pageId,
        start === null ? null : 0,
        start?.stamp ?? 0,
        start?.stamp ?? 0,
        start?.id ?? "",
        page.pageSize + 1,
      )
      .all<Row>();
    const taken = takenRows(result.results, page.pageSize);
    const last = taken.kept[taken.kept.length - 1];
    return {
      items: taken.kept.map((row) => ({
        pageId: asText(row.page_id),
        title: asText(row.title),
        snippet: blockSnippet(row.content_json === null || row.content_json === undefined ? "" : asText(row.content_json)),
      })),
      nextCursor:
        taken.hasMore && last !== undefined ? encodeCursor(`${asInt(last.updated_at)}\n${asText(last.page_id)}`) : null,
    };
  }

  async function listSnapshots(pageId: string, query?: ListQuery): Promise<CursorPage<SnapshotHead> | null> {
    if (!(await getPage(pageId))) {
      return null;
    }
    const page = resolvePage(query, 512);
    const start = page.cursor === null ? null : parseStampCursor(page.cursor);
    const result = await db
      .prepare(
        `SELECT id, created_at, source
         FROM page_snapshots
         WHERE user_id = ? AND page_id = ?
           AND (? IS NULL OR created_at < ? OR (created_at = ? AND id < ?))
         ORDER BY created_at DESC, id DESC
         LIMIT ?`,
      )
      .bind(
        userId,
        pageId,
        start === null ? null : 0,
        start?.stamp ?? 0,
        start?.stamp ?? 0,
        start?.id ?? "",
        page.pageSize + 1,
      )
      .all<Row>();
    const taken = takenRows(result.results, page.pageSize);
    const last = taken.kept[taken.kept.length - 1];
    return {
      items: taken.kept.map(snapshotHead),
      nextCursor:
        taken.hasMore && last !== undefined ? encodeCursor(`${asInt(last.created_at)}\n${asText(last.id)}`) : null,
    };
  }

  async function createSnapshot(pageId: string, source: SnapshotSource, protectId: string | null = null): Promise<SnapshotSaved | null> {
    const page = await getPage(pageId);
    if (!page) {
      return null;
    }
    const blocks = await liveBlocks(db, userId, pageId);
    if (blocks.length > MAX_COPIED_BLOCKS) {
      throw new ValidationError("Too many blocks");
    }
    const hash = await sha256Hex(hashPayload(page, blocks));
    const existing = await db
      .prepare(
        `SELECT id, created_at, source
         FROM page_snapshots
         WHERE user_id = ? AND page_id = ? AND content_hash = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
      .bind(userId, pageId, hash)
      .first<Row>();
    if (existing) {
      return { ...snapshotHead(existing), saved: false };
    }
    const listed = await db
      .prepare(
        `SELECT id, created_at
         FROM page_snapshots
         WHERE user_id = ? AND page_id = ?`,
      )
      .bind(userId, pageId)
      .all<Row>();
    const id = crypto.randomUUID();
    const timestamp = now();
    const heads = listed.results.map((row) => ({ id: asText(row.id), createdAt: asInt(row.created_at) }));
    heads.push({ id, createdAt: timestamp });
    const keep = keptSnapshotIds(heads, timestamp, protectId);
    const victims = heads.filter((row) => row.id !== id && !keep.has(row.id)).map((row) => row.id);
    const statements: D1PreparedStatement[] = [
      db
        .prepare(
          `INSERT INTO page_snapshots (user_id, id, page_id, created_at, source, content_hash, title, icon)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(userId, id, pageId, timestamp, source, hash, page.title, page.icon),
    ];
    for (const block of blocks) {
      statements.push(
        db
          .prepare(
            `INSERT INTO page_snapshot_blocks (
               user_id, snapshot_id, block_id, parent_block_id, sort_key, type, content_json
             )
             VALUES (?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(userId, id, block.id, block.parentBlockId, block.sortKey, block.type, block.contentJson),
      );
    }
    for (const group of chunks(victims)) {
      const marks = group.map(() => "?").join(", ");
      statements.push(
        db.prepare(`DELETE FROM page_snapshot_blocks WHERE user_id = ? AND snapshot_id IN (${marks})`).bind(userId, ...group),
        db
          .prepare(`DELETE FROM page_snapshots WHERE user_id = ? AND page_id = ? AND id IN (${marks})`)
          .bind(userId, pageId, ...group),
      );
    }
    try {
      await db.batch(statements);
    } catch (error) {
      if (!/constraint failed/i.test(error instanceof Error ? error.message : "")) {
        throw error;
      }
      const again = await db
        .prepare(
          `SELECT id, created_at, source
           FROM page_snapshots
           WHERE user_id = ? AND page_id = ? AND content_hash = ?
           ORDER BY created_at DESC, id DESC
           LIMIT 1`,
        )
        .bind(userId, pageId, hash)
        .first<Row>();
      if (!again) {
        throw error;
      }
      return { ...snapshotHead(again), saved: false };
    }
    return { id, createdAt: new Date(timestamp).toISOString(), source, saved: true };
  }

  async function getSnapshot(pageId: string, snapshotId: string, query?: ListQuery): Promise<SnapshotDetail | null> {
    if (!(await getPage(pageId))) {
      return null;
    }
    const header = await db
      .prepare(
        `SELECT id, created_at, source, title, icon
         FROM page_snapshots
         WHERE user_id = ? AND id = ? AND page_id = ?`,
      )
      .bind(userId, snapshotId, pageId)
      .first<Row>();
    if (!header) {
      return null;
    }
    const page = resolvePage(query, 512);
    const start = page.cursor === null ? { parentId: "", sortKey: "", id: "" } : parseTreeCursor(page.cursor);
    const result = await db
      .prepare(
        `SELECT block_id, parent_block_id, sort_key, type, content_json
         FROM page_snapshot_blocks
         WHERE user_id = ? AND snapshot_id = ?
           AND (
             COALESCE(parent_block_id, '') > ?
             OR (
               COALESCE(parent_block_id, '') = ?
               AND (sort_key > ? OR (sort_key = ? AND block_id > ?))
             )
           )
         ORDER BY COALESCE(parent_block_id, ''), sort_key, block_id
         LIMIT ?`,
      )
      .bind(
        userId,
        snapshotId,
        start.parentId,
        start.parentId,
        start.sortKey,
        start.sortKey,
        start.id,
        page.pageSize + 1,
      )
      .all<Row>();
    const taken = takenRows(result.results, page.pageSize);
    const head = snapshotHead(header);
    const last = taken.kept[taken.kept.length - 1];
    return {
      ...head,
      title: snapshotText(header.title),
      icon: snapshotText(header.icon),
      blocks: taken.kept.map((row) => snapshotBlock(row, head.createdAt)),
      nextCursor:
        taken.hasMore && last !== undefined
          ? treeCursor(
              last.parent_block_id === null || last.parent_block_id === undefined ? null : asText(last.parent_block_id),
              asText(last.sort_key),
              asText(last.block_id),
            )
          : null,
    };
  }

  async function restoreSnapshot(pageId: string, snapshotId: string): Promise<boolean> {
    const page = await getPage(pageId);
    if (!page) {
      return false;
    }
    const header = await db
      .prepare("SELECT id, title, icon FROM page_snapshots WHERE user_id = ? AND id = ? AND page_id = ?")
      .bind(userId, snapshotId, pageId)
      .first<Row>();
    if (!header) {
      return false;
    }
    const stored = await db
      .prepare(
        `SELECT block_id, parent_block_id, sort_key, type, content_json
         FROM page_snapshot_blocks
         WHERE user_id = ? AND snapshot_id = ?`,
      )
      .bind(userId, snapshotId)
      .all<Row>();
    const snapBlocks = stored.results.map((row) =>
      storedBlock({
        id: row.block_id,
        parent_block_id: row.parent_block_id,
        sort_key: row.sort_key,
        type: row.type,
        content_json: row.content_json,
      }),
    );
    const live = await liveBlocks(db, userId, pageId);
    const liveById = new Map(live.map((block) => [block.id, block]));
    for (const block of snapBlocks) {
      if (block.type !== "databaseBlock") {
        continue;
      }
      const current = liveById.get(block.id);
      const wanted = linkedDatabaseId(block);
      if (!current || current.type !== "databaseBlock" || linkedDatabaseId(current) !== wanted || wanted === null) {
        throw new ConflictError("Database block does not match");
      }
    }
    const latest = await db
      .prepare(
        `SELECT content_hash
         FROM page_snapshots
         WHERE user_id = ? AND page_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT 1`,
      )
      .bind(userId, pageId)
      .first<Row>();
    const currentHash = await sha256Hex(hashPayload(page, live));
    if (!latest || asText(latest.content_hash) !== currentHash) {
      // Keep the snapshot being restored when the auto-save has to drop the oldest row.
      await createSnapshot(pageId, "auto", snapshotId);
    }
    const present = await db
      .prepare("SELECT id FROM blocks WHERE user_id = ? AND page_id = ?")
      .bind(userId, pageId)
      .all<Row>();
    const have = new Set(present.results.map((row) => asText(row.id)));
    const snapIds = new Set(snapBlocks.map((block) => block.id));
    const timestamp = now();
    const statements: D1PreparedStatement[] = [];
    for (const block of snapBlocks) {
      if (have.has(block.id)) {
        statements.push(
          db
            .prepare(
              `UPDATE blocks
               SET parent_block_id = ?, sort_key = ?, position = 0, type = ?, content_json = ?,
                   updated_at = ?, version = version + 1, deleted_at = NULL, trashed_root = NULL
               WHERE user_id = ? AND page_id = ? AND id = ?`,
            )
            .bind(block.parentBlockId, block.sortKey, block.type, block.contentJson, timestamp, userId, pageId, block.id),
        );
      } else {
        statements.push(
          db
            .prepare(
              `INSERT INTO blocks (
                 user_id, id, page_id, parent_block_id, sort_key, position, type, content_json, updated_at, version
               )
               VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, 1)`,
            )
            .bind(userId, block.id, pageId, block.parentBlockId, block.sortKey, block.type, block.contentJson, timestamp),
        );
      }
      statements.push(
        searchUpsert(db, userId, "block", block.id, pageId, blockPlainText(block.contentJson)),
        ...replaceBlockLinkStatements(db, userId, pageId, block.id, block.contentJson),
      );
    }
    const keptDatabases = new Set<string>();
    for (const block of snapBlocks) {
      const databaseId = linkedDatabaseId(block);
      if (databaseId !== null) {
        keptDatabases.add(databaseId);
      }
    }
    for (const block of live) {
      if (snapIds.has(block.id)) {
        continue;
      }
      statements.push(
        db.prepare("DELETE FROM search_docs WHERE user_id = ? AND kind = 'block' AND doc_id = ?").bind(userId, block.id),
        db.prepare("DELETE FROM page_links WHERE user_id = ? AND source_block_id = ?").bind(userId, block.id),
        db.prepare("DELETE FROM blocks WHERE user_id = ? AND page_id = ? AND id = ?").bind(userId, pageId, block.id),
      );
      const databaseId = linkedDatabaseId(block);
      if (databaseId !== null && !keptDatabases.has(databaseId)) {
        statements.push(...purgeInlineDatabaseStatements(databaseId, pageId));
      }
    }
    const restoredTitle = snapshotText(header.title);
    if (restoredTitle !== null) {
      statements.push(
        db
          .prepare(
            `UPDATE pages
             SET title = ?, icon = ?, updated_at = ?, version = version + 1
             WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
          )
          .bind(restoredTitle, snapshotText(header.icon), timestamp, userId, pageId),
        searchUpsert(db, userId, "page", pageId, pageId, restoredTitle),
      );
    }
    if (statements.length > 0) {
      await db.batch(statements);
    }
    return true;
  }

  function purgeInlineDatabaseStatements(databaseId: string, pageId: string): D1PreparedStatement[] {
    const deletedAt = now();
    const guard = `EXISTS (
      SELECT 1 FROM databases
      WHERE user_id = ? AND id = ? AND page_id = ? AND placement = 'inline'
    )`;
    const rowIds = `(SELECT id FROM pages WHERE user_id = ? AND database_id = ?)`;
    const guardBinds = [userId, databaseId, pageId];
    return [
      db
        .prepare(
          `DELETE FROM page_properties
           WHERE user_id = ? AND ${guard}
             AND (
               page_id IN ${rowIds}
               OR property_id IN (SELECT id FROM database_properties WHERE user_id = ? AND database_id = ?)
             )`,
        )
        .bind(userId, ...guardBinds, userId, databaseId, userId, databaseId),
      db
        .prepare(
          `DELETE FROM page_links
           WHERE user_id = ? AND ${guard}
             AND (source_page_id IN ${rowIds} OR target_page_id IN ${rowIds})`,
        )
        .bind(userId, ...guardBinds, userId, databaseId, userId, databaseId),
      db
        .prepare(
          `DELETE FROM page_snapshot_blocks
           WHERE user_id = ? AND ${guard}
             AND snapshot_id IN (
               SELECT id FROM page_snapshots WHERE user_id = ? AND page_id IN ${rowIds}
             )`,
        )
        .bind(userId, ...guardBinds, userId, userId, databaseId),
      db
        .prepare(
          `DELETE FROM page_snapshots
           WHERE user_id = ? AND ${guard} AND page_id IN ${rowIds}`,
        )
        .bind(userId, ...guardBinds, userId, databaseId),
      db
        .prepare(
          `DELETE FROM search_docs
           WHERE user_id = ? AND ${guard}
             AND (page_id IN ${rowIds} OR doc_id IN ${rowIds})`,
        )
        .bind(userId, ...guardBinds, userId, databaseId, userId, databaseId),
      db
        .prepare(
          `DELETE FROM blocks
           WHERE user_id = ? AND ${guard} AND page_id IN ${rowIds}`,
        )
        .bind(userId, ...guardBinds, userId, databaseId),
      db
        .prepare(
          `DELETE FROM files
           WHERE user_id = ? AND ${guard} AND page_id IN ${rowIds}`,
        )
        .bind(userId, ...guardBinds, userId, databaseId),
      db
        .prepare(
          `UPDATE pages
           SET parent_id = NULL
           WHERE user_id = ? AND database_id = ? AND ${guard}`,
        )
        .bind(userId, databaseId, ...guardBinds),
      db
        .prepare(
          `INSERT OR IGNORE INTO page_deletions (user_id, id, updated_at)
           SELECT user_id, id, ?
           FROM pages
           WHERE user_id = ? AND database_id = ? AND ${guard}`,
        )
        .bind(deletedAt, userId, databaseId, ...guardBinds),
      db
        .prepare(
          `DELETE FROM pages
           WHERE user_id = ? AND database_id = ? AND ${guard}`,
        )
        .bind(userId, databaseId, ...guardBinds),
      db
        .prepare(`DELETE FROM database_views WHERE user_id = ? AND database_id = ? AND ${guard}`)
        .bind(userId, databaseId, ...guardBinds),
      db
        .prepare(
          `DELETE FROM csv_imports
           WHERE user_id = ? AND database_id = ? AND ${guard}`,
        )
        .bind(userId, databaseId, ...guardBinds),
      db
        .prepare(`DELETE FROM database_properties WHERE user_id = ? AND database_id = ? AND ${guard}`)
        .bind(userId, databaseId, ...guardBinds),
      db
        .prepare(
          `DELETE FROM databases
           WHERE user_id = ? AND id = ? AND page_id = ? AND placement = 'inline'`,
        )
        .bind(userId, databaseId, pageId),
    ];
  }

  async function copyInlineDatabases(
    sourcePageId: string,
    targetPageId: string,
    blocks: readonly StoredBlock[],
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
    return {
      blocks: blocks.map((block) => (block.type === "databaseBlock" ? remapBlockDatabase(block, databaseIds) : block)),
      statements,
    };
  }

  async function replayPlainPage(
    createKey: string,
    title: string,
    originPageId: string | null,
    isTemplate: boolean,
  ): Promise<LivePage | null> {
    const row = await db
      .prepare(
        `SELECT ${LIVE_COLUMNS}, origin_page_id, is_template
         FROM pages
         WHERE user_id = ? AND create_key = ? AND deleted_at IS NULL AND database_id IS NULL`,
      )
      .bind(userId, createKey)
      .first<Row>();
    if (!row) {
      return null;
    }
    const origin = row.origin_page_id === null || row.origin_page_id === undefined ? null : asText(row.origin_page_id);
    if (origin !== originPageId || (asInt(row.is_template) === 1) !== isTemplate) {
      throw new ValidationError("Idempotency key was reused with a different page");
    }
    if (asText(row.title) !== title) {
      throw new ValidationError("Idempotency key was reused with a different title");
    }
    return livePage(row);
  }

  async function savePageAsTemplate(pageId: string, createKey: string | null): Promise<TemplateCreated | null> {
    const page = await getPage(pageId);
    if (!page) {
      return null;
    }
    const mark = await db
      .prepare(`SELECT database_id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL`)
      .bind(userId, pageId)
      .first<Row>();
    if (!mark || (mark.database_id !== null && mark.database_id !== undefined)) {
      return null;
    }
    if (createKey !== null) {
      const replay = await replayPlainPage(createKey, page.title, pageId, true);
      if (replay) {
        return { id: replay.id, title: replay.title, kind: "page", databaseId: null, pageId: replay.id };
      }
    }
    const sourceBlocks = await liveBlocks(db, userId, pageId);
    assertCopyLimit(sourceBlocks);
    const id = crypto.randomUUID();
    const copied = await copyInlineDatabases(pageId, id, copyBlocks(sourceBlocks, pageId, id));
    const timestamp = now();
    const sortKey = sortKeyBetween(await siblingKey(id, null, null), null);
    const insertPage = db
      .prepare(
        `INSERT INTO pages (
           user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
           created_at, updated_at, version, is_template, create_key, origin_page_id
         )
         VALUES (?, ?, NULL, 0, ?, ?, 0, ?, ?, ?, 1, 1, ?, ?)
         RETURNING ${LIVE_COLUMNS}`,
      )
      .bind(userId, id, page.title, page.icon, sortKey, timestamp, timestamp, createKey, pageId);
    let row: Row | undefined;
    try {
      const inserted = await db.batch<Row>([
        insertPage,
        ...copied.statements,
        ...copiedBlockStatements(db, userId, id, copied.blocks, timestamp),
      ]);
      row = inserted[0]?.results[0];
    } catch (error) {
      if (createKey === null || !isCreateKeyConflict(error)) {
        throw error;
      }
      const replay = await replayPlainPage(createKey, page.title, pageId, true);
      if (!replay) {
        throw new ConflictError("Create key is in progress");
      }
      return { id: replay.id, title: replay.title, kind: "page", databaseId: null, pageId: replay.id };
    }
    if (!row) {
      return null;
    }
    const created = livePage(row);
    await searchUpsert(db, userId, "page", created.id, created.id, created.title).run();
    for (const block of copied.blocks) {
      await searchUpsert(db, userId, "block", block.id, created.id, blockPlainText(block.contentJson)).run();
    }
    return { id: created.id, title: created.title, kind: "page", databaseId: null, pageId: created.id };
  }

  async function readInsert(createKey: string): Promise<{ pageId: string; blockIds: string[] } | null> {
    const row = await db
      .prepare(`SELECT page_id, block_ids_json FROM page_inserts WHERE user_id = ? AND create_key = ?`)
      .bind(userId, createKey)
      .first<Row>();
    if (!row) {
      return null;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(asText(row.block_ids_json));
    } catch {
      throw new ConflictError("Inserted blocks are gone");
    }
    if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
      throw new ConflictError("Inserted blocks are gone");
    }
    return { pageId: asText(row.page_id), blockIds: parsed as string[] };
  }

  async function replayInsert(createKey: string, pageId: string): Promise<{ blockIds: string[] } | null> {
    const stored = await readInsert(createKey);
    if (!stored) {
      return null;
    }
    if (stored.pageId !== pageId) {
      throw new ValidationError("Idempotency key was reused with a different page");
    }
    if (stored.blockIds.length === 0) {
      return { blockIds: [] };
    }
    const marks = stored.blockIds.map(() => "?").join(", ");
    const live = await db
      .prepare(
        `SELECT id
         FROM blocks
         WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL AND id IN (${marks})`,
      )
      .bind(userId, pageId, ...stored.blockIds)
      .all<Row>();
    const found = new Set(live.results.map((item) => asText(item.id)));
    if (stored.blockIds.some((id) => !found.has(id))) {
      throw new ConflictError("Inserted blocks are gone");
    }
    return { blockIds: stored.blockIds };
  }

  async function insertTemplate(
    pageId: string,
    templateId: string,
    afterBlockId: string | null,
    createKey: string,
  ): Promise<{ blockIds: string[] } | null> {
    const page = await getPage(pageId);
    if (!page) {
      return null;
    }
    const replay = await replayInsert(createKey, pageId);
    if (replay) {
      return replay;
    }
    const template = await db
      .prepare(
        `SELECT is_template, database_id
         FROM pages
         WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
      )
      .bind(userId, templateId)
      .first<Row>();
    if (!template) {
      return null;
    }
    const flagged = template.is_template;
    const isTemplate = flagged === null || flagged === undefined ? false : asInt(flagged) === 1;
    if (!isTemplate || (template.database_id !== null && template.database_id !== undefined)) {
      throw new ValidationError("Page template is required");
    }
    const pageBlocks = await liveBlocks(db, userId, pageId);
    const templateBlocks = await liveBlocks(db, userId, templateId);
    if (pageBlocks.length + templateBlocks.length > MAX_COPIED_BLOCKS) {
      throw new ValidationError("Too many blocks");
    }
    if (afterBlockId !== null && !pageBlocks.some((block) => block.id === afterBlockId)) {
      throw new ValidationError("Block was not found");
    }
    const shot = await createSnapshot(pageId, "manual");
    if (!shot) {
      return null;
    }
    const copied = await copyInlineDatabases(templateId, pageId, copyBlocks(templateBlocks, templateId, pageId));
    placeCopiedRoots(copied.blocks, pageBlocks, afterBlockId);
    const blockIds = copied.blocks.map((block) => block.id);
    const timestamp = now();
    const statements: D1PreparedStatement[] = [
      ...copied.statements,
      ...copiedBlockStatements(db, userId, pageId, copied.blocks, timestamp),
      db
        .prepare(
          `INSERT INTO page_inserts (user_id, page_id, create_key, block_ids_json)
           VALUES (?, ?, ?, ?)`,
        )
        .bind(userId, pageId, createKey, JSON.stringify(blockIds)),
      db
        .prepare(
          `UPDATE pages
           SET updated_at = ?, version = version + 1
           WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
        )
        .bind(timestamp, userId, pageId),
      db.prepare(
        `INSERT INTO blocks (user_id, id, page_id, position, type, content_json)
         SELECT NULL, NULL, NULL, NULL, NULL, NULL
         WHERE changes() = 0`,
      ),
    ];
    for (const block of copied.blocks) {
      statements.push(searchUpsert(db, userId, "block", block.id, pageId, blockPlainText(block.contentJson)));
    }
    try {
      await db.batch(statements);
    } catch (error) {
      if (!isPageInsertConflict(error)) {
        throw error;
      }
      const again = await replayInsert(createKey, pageId);
      if (!again) {
        throw new ConflictError("Inserted blocks are gone");
      }
      return again;
    }
    return { blockIds };
  }

  return {
    async listChanges(since: number, query?: ListQuery): Promise<CursorPage<ChangeRow>> {
      const page = resolvePage(query, 512);
      const cursor = page.cursor === null ? null : parseChangeCursor(page.cursor);
      const result = await db
        .prepare(
          `SELECT kind, id, updated_at, deleted
           FROM (
             SELECT 'page' AS kind, id, updated_at,
                    CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END AS deleted
             FROM pages
             WHERE user_id = ? AND updated_at >= ?
             UNION ALL
             SELECT 'block' AS kind, id, updated_at,
                    CASE WHEN deleted_at IS NULL THEN 0 ELSE 1 END AS deleted
             FROM blocks
             WHERE user_id = ? AND updated_at >= ?
             UNION ALL
             SELECT 'file' AS kind, id, COALESCE(updated_at, 0) AS updated_at, 0 AS deleted
             FROM files
             WHERE user_id = ? AND COALESCE(updated_at, 0) >= ?
             UNION ALL
             SELECT 'page' AS kind, id, updated_at, 1 AS deleted
             FROM page_deletions
             WHERE user_id = ? AND updated_at >= ?
           ) AS change_row
           WHERE (
             ? IS NULL
             OR updated_at > ?
             OR (updated_at = ? AND kind > ?)
             OR (updated_at = ? AND kind = ? AND id > ?)
           )
           ORDER BY updated_at, kind, id
           LIMIT ?`,
        )
        .bind(
          userId,
          since,
          userId,
          since,
          userId,
          since,
          userId,
          since,
          cursor === null ? null : 0,
          cursor?.updatedAt ?? 0,
          cursor?.updatedAt ?? 0,
          cursor?.kind ?? "",
          cursor?.updatedAt ?? 0,
          cursor?.kind ?? "",
          cursor?.id ?? "",
          page.pageSize + 1,
        )
        .all<Row>();
      const taken = takenRows(result.results, page.pageSize);
      const last = taken.kept[taken.kept.length - 1];
      return {
        items: taken.kept.map(changeRow),
        nextCursor:
          taken.hasMore && last !== undefined
            ? encodeCursor(`${asInt(last.updated_at)}\n${asText(last.kind)}\n${asText(last.id)}`)
            : null,
      };
    },

    async listPageTree(query?: ListQuery): Promise<CursorPage<LivePage>> {
      const page = resolvePage(query, 512);
      const start = page.cursor === null
        ? { parentId: "", sortKey: "", id: "" }
        : parseTreeCursor(page.cursor);
      const result = await db
        .prepare(
          `SELECT ${LIVE_COLUMNS}, sort_key
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL AND database_id IS NULL AND is_template = 0
             AND (
               COALESCE(parent_id, '') > ?
               OR (COALESCE(parent_id, '') = ? AND (sort_key > ? OR (sort_key = ? AND id > ?)))
             )
           ORDER BY COALESCE(parent_id, ''), sort_key, id
           LIMIT ?`,
        )
        .bind(userId, start.parentId, start.parentId, start.sortKey, start.sortKey, start.id, page.pageSize + 1)
        .all<Row>();
      const taken = takenRows(result.results, page.pageSize);
      const last = taken.kept[taken.kept.length - 1];
      return {
        items: taken.kept.map(livePage),
        nextCursor:
          taken.hasMore && last !== undefined
            ? treeCursor(last.parent_id === null ? null : asText(last.parent_id), asText(last.sort_key), asText(last.id))
            : null,
      };
    },

    async listFavoritePages(query?: ListQuery): Promise<CursorPage<LivePage>> {
      const page = resolvePage(query, 512);
      const start = page.cursor === null ? { sortKey: "", id: "" } : parseFavoriteCursor(page.cursor);
      const result = await db
        .prepare(
          `SELECT ${LIVE_COLUMNS}, favorite_sort_key
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL AND is_favorite = 1 AND is_template = 0
             AND favorite_sort_key IS NOT NULL
             AND (favorite_sort_key > ? OR (favorite_sort_key = ? AND id > ?))
           ORDER BY favorite_sort_key, id
           LIMIT ?`,
        )
        .bind(userId, start.sortKey, start.sortKey, start.id, page.pageSize + 1)
        .all<Row>();
      const taken = takenRows(result.results, page.pageSize);
      const last = taken.kept[taken.kept.length - 1];
      return {
        items: taken.kept.map(livePage),
        nextCursor:
          taken.hasMore && last !== undefined
            ? favoriteCursor(asText(last.favorite_sort_key), asText(last.id))
            : null,
      };
    },

    async listTrash(query?: ListQuery): Promise<CursorPage<TrashPage>> {
      const page = resolvePage(query, 512);
      await purgeExpired();
      const start = page.cursor === null ? null : parseTrashCursor(page.cursor);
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
          start === null ? null : 0,
          start?.deletedAt ?? 0,
          start?.deletedAt ?? 0,
          start?.id ?? "",
          page.pageSize + 1,
        )
        .all<Row>();
      const taken = takenRows(result.results, page.pageSize);
      const last = taken.kept[taken.kept.length - 1];
      return {
        items: taken.kept.map(trashPage),
        nextCursor:
          taken.hasMore && last !== undefined
            ? encodeCursor(`${asInt(last.deleted_at)}\n${asText(last.id)}`)
            : null,
      };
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
        const stored = readBlockContent(JSON.parse(asText(block.content_json)));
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

    getPage,

    async createPage(input: PageCreate, createKey: string | null = null): Promise<LivePage | null> {
      if (createKey !== null && input.templateId !== null) {
        const replay = await replayPlainPage(createKey, input.title, input.templateId, false);
        if (replay) {
          return replay;
        }
      }
      const id = crypto.randomUUID();
      let copied: StoredBlock[] = [];
      let schema: D1PreparedStatement[] = [];
      if (input.templateId !== null) {
        const template = await db
          .prepare(
            `SELECT id
             FROM pages
             WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND is_template = 1 AND database_id IS NULL`,
          )
          .bind(userId, input.templateId)
          .first<Row>();
        if (!template) {
          return null;
        }
        const blocks = await liveBlocks(db, userId, input.templateId);
        assertCopyLimit(blocks);
        const prepared = await copyInlineDatabases(input.templateId, id, copyBlocks(blocks, input.templateId, id));
        copied = prepared.blocks;
        schema = prepared.statements;
      }
      // shortcut: two creates under one parent can read the same tail key; id breaks ties, upgrade when two clients insert under one parent at once.
      const upper = await siblingKey(id, input.parentId, null);
      const sortKey = sortKeyBetween(upper, null);
      const timestamp = now();
      const insertPage = db
        .prepare(
          `INSERT INTO pages (
             user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
             created_at, updated_at, version, create_key, origin_page_id
           )
           SELECT ?, ?, ?, 0, ?, ?, 0, ?, ?, ?, 1, ?, ?
           WHERE ? IS NULL OR EXISTS (
             SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND database_id IS NULL
           )
           RETURNING ${LIVE_COLUMNS}`,
        )
        .bind(
          userId,
          id,
          input.parentId,
          input.title,
          input.icon,
          sortKey,
          timestamp,
          timestamp,
          createKey,
          input.templateId,
          input.parentId,
          userId,
          input.parentId,
        );
      let row: Row | undefined;
      try {
        if (input.templateId === null) {
          const inserted = await insertPage.all<Row>();
          row = inserted.results[0];
        } else {
          const inserted = await db.batch<Row>([insertPage, ...schema, ...copiedBlockStatements(db, userId, id, copied, timestamp)]);
          row = inserted[0]?.results[0];
        }
      } catch (error) {
        if (createKey !== null && input.templateId !== null && isCreateKeyConflict(error)) {
          const replay = await replayPlainPage(createKey, input.title, input.templateId, false);
          if (replay) {
            return replay;
          }
          throw new ConflictError("Create key is in progress");
        }
        throw error;
      }
      if (!row) {
        return null;
      }
      const page = livePage(row);
      await searchUpsert(db, userId, "page", page.id, page.id, page.title).run();
      for (const block of copied) {
        await searchUpsert(db, userId, "block", block.id, page.id, blockPlainText(block.contentJson)).run();
      }
      return page;
    },

    async updatePage(id: string, patch: PagePatch): Promise<LivePage | null> {
      const updated = await db
        .prepare(
          `UPDATE pages
           SET title = COALESCE(?, title),
               icon = CASE WHEN ? = 1 THEN ? ELSE icon END,
               updated_at = ?,
               version = version + 1
           WHERE user_id = ? AND id = ? AND deleted_at IS NULL
           RETURNING ${LIVE_COLUMNS}`,
        )
        .bind(
          patch.title ?? null,
          patch.icon === undefined ? 0 : 1,
          patch.icon === undefined ? null : patch.icon,
          now(),
          userId,
          id,
        )
        .all<Row>();
      const row = updated.results[0];
      if (!row) {
        return null;
      }
      const page = livePage(row);
      await searchUpsert(db, userId, "page", page.id, page.id, page.title).run();
      return page;
    },

    async movePage(id: string, move: PageMove): Promise<LivePage | null> {
      const current = await getPage(id);
      if (!current) {
        return null;
      }
      const rowMark = await db
        .prepare(
          `SELECT database_id
           FROM pages
           WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
        )
        .bind(userId, id)
        .first<Row>();
      if (!rowMark) {
        return null;
      }
      if (rowMark.database_id !== null && rowMark.database_id !== undefined) {
        throw new ValidationError("Database row cannot be moved");
      }
      if (move.parentId !== null) {
        const parent = await db
          .prepare(
            `SELECT database_id
             FROM pages
             WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
          )
          .bind(userId, move.parentId)
          .first<Row>();
        if (!parent || (parent.database_id !== null && parent.database_id !== undefined)) {
          return null;
        }
      }
      let upper: string | null = null;
      if (move.beforeId !== null) {
        if (move.beforeId === id) {
          throw new ValidationError("beforeId must be a different page");
        }
        const before = await db
          .prepare(
            `SELECT parent_id, sort_key
             FROM pages
             WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
          )
          .bind(userId, move.beforeId)
          .first<Row>();
        if (!before) {
          return null;
        }
        const beforeParent = before.parent_id === null ? null : asText(before.parent_id);
        if (beforeParent !== move.parentId) {
          throw new ValidationError("beforeId is not under parentId");
        }
        upper = asText(before.sort_key);
      }
      const sortKey = sortKeyBetween(await siblingKey(id, move.parentId, upper), upper);
      const updated = await db
        .prepare(
          `WITH RECURSIVE chain(id) AS (
             SELECT id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
             UNION ALL
             SELECT ancestor.parent_id
             FROM pages ancestor
             JOIN chain ON ancestor.user_id = ? AND ancestor.id = chain.id
             WHERE ancestor.parent_id IS NOT NULL
           )
           UPDATE pages
           SET parent_id = ?, sort_key = ?, updated_at = ?, version = version + 1
           WHERE user_id = ? AND id = ? AND deleted_at IS NULL
             AND (
               ? IS NULL
               OR NOT EXISTS (SELECT 1 FROM chain WHERE id = ?)
             )
           RETURNING ${LIVE_COLUMNS}`,
        )
        .bind(
          userId,
          move.parentId,
          userId,
          move.parentId,
          sortKey,
          now(),
          userId,
          id,
          move.parentId,
          id,
        )
        .all<Row>();
      const row = updated.results[0];
      if (row) {
        return livePage(row);
      }
      if (move.parentId !== null && (await getPage(id)) && (await getPage(move.parentId))) {
        throw new ConflictError("Cannot move a page under itself or a descendant");
      }
      return null;
    },

    async favoritePage(id: string, beforeId: string | null): Promise<LivePage | null> {
      const current = await getPage(id);
      if (!current) {
        return null;
      }
      let upper: string | null = null;
      if (beforeId !== null) {
        if (beforeId === id) {
          throw new ValidationError("beforeId must be a different page");
        }
        const before = await db
          .prepare(
            `SELECT is_favorite, favorite_sort_key
             FROM pages
             WHERE user_id = ? AND id = ? AND deleted_at IS NULL`,
          )
          .bind(userId, beforeId)
          .first<Row>();
        if (!before) {
          return null;
        }
        if (asInt(before.is_favorite) !== 1 || before.favorite_sort_key === null) {
          throw new ValidationError("beforeId is not in favorites");
        }
        upper = asText(before.favorite_sort_key);
      }
      const lowerRow = await db
        .prepare(
          `SELECT favorite_sort_key AS key
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL AND is_favorite = 1 AND id != ?
             AND favorite_sort_key IS NOT NULL
             AND (? IS NULL OR favorite_sort_key < ?)
           ORDER BY favorite_sort_key DESC
           LIMIT 1`,
        )
        .bind(userId, id, upper, upper)
        .first<Row>();
      const sortKey = sortKeyBetween(lowerRow ? asText(lowerRow.key) : null, upper);
      const updated = await db
        .prepare(
          `UPDATE pages
           SET is_favorite = 1, favorite_sort_key = ?, updated_at = ?, version = version + 1
           WHERE user_id = ? AND id = ? AND deleted_at IS NULL
           RETURNING ${LIVE_COLUMNS}`,
        )
        .bind(sortKey, now(), userId, id)
        .all<Row>();
      const row = updated.results[0];
      return row ? livePage(row) : null;
    },

    async unfavoritePage(id: string): Promise<LivePage | null> {
      const updated = await db
        .prepare(
          `UPDATE pages
           SET is_favorite = 0, favorite_sort_key = NULL, updated_at = ?, version = version + 1
           WHERE user_id = ? AND id = ? AND deleted_at IS NULL
           RETURNING ${LIVE_COLUMNS}`,
        )
        .bind(now(), userId, id)
        .all<Row>();
      const row = updated.results[0];
      return row ? livePage(row) : null;
    },

    async trashPage(id: string): Promise<boolean> {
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
    },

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
      const parentId = root.parent_id === null ? null : asText(root.parent_id);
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
      return deleteWhere("trashed_root = ?", [id]);
    },

    createTemplate,
    savePageAsTemplate,
    insertTemplate,
    listTemplates,
    listBacklinks,
    listSnapshots,
    createSnapshot,
    getSnapshot,
    restoreSnapshot,
    purgeExpired,

    async pageMarkdown(pageId: string): Promise<{ markdown: string; filename: string } | null> {
      const page = await getPage(pageId);
      if (!page) {
        return null;
      }
      const blocks = await liveBlocks(db, userId, page.id);
      return { markdown: pageToMarkdown(page.title, blocks.map(sourceBlock)), filename: page.title };
    },

    async importMarkdown(markdown: string, parentId: string | null, createKey: string | null): Promise<LivePage | null> {
      const parsed = markdownToPage(markdown);
      const resolved = await resolveMarkdownDrafts(db, userId, parsed.blocks);
      const storedKey = createKey === null ? null : `md:${createKey}`;
      if (storedKey !== null) {
        const existing = await plainPageForKey(db, userId, storedKey);
        if (existing) {
          if (!(await markdownImportMatches(db, userId, existing.id, parsed.title, parentId, resolved))) {
            throw new ValidationError("Idempotency key was reused with a different import");
          }
          return existing;
        }
      }
      const pageId = crypto.randomUUID();
      const upper = await siblingKey(pageId, parentId, null);
      const sortKey = sortKeyBetween(upper, null);
      const timestamp = now();
      const stored = flattenDrafts(resolved);
      const insertPage = db
        .prepare(
          `INSERT INTO pages (
             user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
             created_at, updated_at, version, create_key, origin_page_id
           )
           SELECT ?, ?, ?, 0, ?, NULL, 0, ?, ?, ?, 1, ?, NULL
           WHERE ? IS NULL OR EXISTS (
             SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND database_id IS NULL
           )
           RETURNING ${LIVE_COLUMNS}`,
        )
        .bind(userId, pageId, parentId, parsed.title, sortKey, timestamp, timestamp, storedKey, parentId, userId, parentId);
      let inserted: D1Result<Row>[];
      try {
        inserted = await db.batch<Row>([insertPage, ...copiedBlockStatements(db, userId, pageId, stored, timestamp)]);
      } catch (error) {
        if (storedKey !== null && isCreateKeyConflict(error)) {
          const existing = await plainPageForKey(db, userId, storedKey);
          if (!existing) {
            throw new ConflictError("Create key is in progress");
          }
          if (!(await markdownImportMatches(db, userId, existing.id, parsed.title, parentId, resolved))) {
            throw new ValidationError("Idempotency key was reused with a different import");
          }
          return existing;
        }
        throw error;
      }
      const row = inserted[0]?.results[0];
      if (!row) {
        return null;
      }
      await db.batch([
        searchUpsert(db, userId, "page", pageId, pageId, parsed.title),
        ...stored.map((block) => searchUpsert(db, userId, "block", block.id, pageId, blockPlainText(block.contentJson))),
      ]);
      return livePage(row);
    },
  };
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
    await pageMethods(db, asUserId(asText(row.user_id)), objects, () => nowMs).purgeExpired();
  }
}

