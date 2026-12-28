import { fileBlockProps, isFileBlockType } from "./files";
import { ConflictError, MAX_RECORD_JSON_BYTES, ValidationError, parseRowId } from "./index";
import { isSortKey } from "./sort-key";

export const BLOCK_TYPES = [
  "paragraph",
  "heading",
  "bulletListItem",
  "numberedListItem",
  "checkListItem",
  "toggleListItem",
  "quote",
  "codeBlock",
  "table",
  "divider",
  "callout",
  "mathBlock",
  "imageBlock",
  "fileBlock",
  "pdfBlock",
  "databaseBlock",
  "columnList",
  "column",
] as const;

export type BlockType = (typeof BLOCK_TYPES)[number];

const BLOCK_TYPE_SET = new Set<string>(BLOCK_TYPES);

export const MAX_BLOCK_OPS = 50;
export const MAX_LOCAL_BLOCK_OPS = 2_000;
export const MAX_BLOCK_DIFF_BYTES = 2_000_000;
// shortcut: JSON deeper than 32 levels is rejected, raise the cap if a stored block shape needs it
const MAX_JSON_DEPTH = 32;

export type BlockUpsert = {
  id: string;
  parentBlockId: string | null;
  sortKey: string;
  type: BlockType;
  props: Record<string, unknown>;
  content: unknown;
  contentJson: string;
  baseVersion: number | null;
};

export type BlockDelete = {
  id: string;
  baseVersion: number;
};

export type BlockDiff = {
  upserts: BlockUpsert[];
  deletes: BlockDelete[];
};

export type PageBlock = {
  id: string;
  parentBlockId: string | null;
  sortKey: string;
  type: string;
  props: Record<string, unknown>;
  content: unknown;
  version: number;
  updatedAt: string;
};

export type BlockSnapshot = {
  id: string;
  parentBlockId: string | null;
  type: string;
  version: number;
  deleted?: boolean;
};

export type PlannedUpsert = {
  id: string;
  parentBlockId: string | null;
  sortKey: string;
  type: BlockType;
  props: Record<string, unknown>;
  content: unknown;
  contentJson: string;
  previousVersion: number | null;
  version: number;
  restore?: boolean;
};

export type PlannedDelete = {
  id: string;
  baseVersion: number;
  trashedRoot: string;
};

function plainObject(value: unknown): Record<string, unknown> | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  return value as Record<string, unknown>;
}

function assertJsonDepth(value: unknown, depth: number): void {
  if (depth > MAX_JSON_DEPTH) {
    throw new ValidationError("Block content must be JSON");
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      assertJsonDepth(item, depth + 1);
    }
    return;
  }
  if (typeof value === "object" && value !== null) {
    for (const item of Object.values(value)) {
      assertJsonDepth(item, depth + 1);
    }
  }
}

function utf8ByteLength(value: string): number {
  let bytes = 0;
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x80) {
      bytes += 1;
    } else if (code < 0x800) {
      bytes += 2;
    } else if (code < 0x10000) {
      bytes += 3;
    } else {
      bytes += 4;
    }
  }
  return bytes;
}

function storedBlockJson(props: Record<string, unknown>, content: unknown): string {
  assertJsonDepth(props, 1);
  assertJsonDepth(content, 1);
  let text: string;
  try {
    const encoded = JSON.stringify({ props, content });
    if (typeof encoded !== "string") {
      throw new ValidationError("Block content must be JSON");
    }
    text = encoded;
  } catch (error) {
    if (error instanceof ValidationError) {
      throw error;
    }
    throw new ValidationError("Block content must be JSON");
  }
  if (utf8ByteLength(text) > MAX_RECORD_JSON_BYTES) {
    throw new ValidationError("Block is larger than 32KB");
  }
  return text;
}

function parseSortKey(value: unknown): string {
  if (typeof value !== "string" || !isSortKey(value)) {
    throw new ValidationError("Invalid sort key");
  }
  return value;
}

function parseVersion(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new ValidationError("Invalid baseVersion");
  }
  return value;
}

function parseUpsert(value: unknown): BlockUpsert {
  const body = plainObject(value);
  if (!body) {
    throw new ValidationError("Invalid block");
  }
  const id = parseRowId(body.id);
  if (!("parentBlockId" in body)) {
    throw new ValidationError("parentBlockId is required");
  }
  const parentBlockId = body.parentBlockId === null ? null : parseRowId(body.parentBlockId);
  const sortKey = parseSortKey(body.sortKey);
  if (typeof body.type !== "string" || !BLOCK_TYPE_SET.has(body.type)) {
    throw new ValidationError("Invalid block type");
  }
  const rawProps = plainObject(body.props);
  if (!("props" in body) || !rawProps) {
    throw new ValidationError("Props must be an object");
  }
  if (!("content" in body)) {
    throw new ValidationError("Block content must be JSON");
  }
  let props = rawProps;
  let content = body.content;
  if (isFileBlockType(body.type)) {
    const shaped = fileBlockProps(rawProps, body.content);
    props = { fileId: shaped.fileId, name: shaped.name, contentType: shaped.contentType };
    content = null;
  }
  if (body.type === "databaseBlock") {
    if (body.content !== null) {
      throw new ValidationError("Database block is not allowed");
    }
    const keys = Object.keys(rawProps);
    if (keys.length !== 1 || typeof rawProps.databaseId !== "string") {
      throw new ValidationError("Database block is not allowed");
    }
    props = { databaseId: parseRowId(rawProps.databaseId) };
    content = null;
  }
  if (body.type === "columnList" || body.type === "column") {
    if (body.content !== null || Object.keys(rawProps).length !== 0) {
      throw new ValidationError("Column layout is not allowed");
    }
    props = {};
    content = null;
  }
  if (!("baseVersion" in body)) {
    throw new ValidationError("Invalid baseVersion");
  }
  const baseVersion = body.baseVersion === null ? null : parseVersion(body.baseVersion);
  return {
    id,
    parentBlockId,
    sortKey,
    type: body.type as BlockType,
    props,
    content,
    contentJson: storedBlockJson(props, content),
    baseVersion,
  };
}

function parseDelete(value: unknown): BlockDelete {
  const body = plainObject(value);
  if (!body) {
    throw new ValidationError("Invalid block");
  }
  return {
    id: parseRowId(body.id),
    baseVersion: parseVersion(body.baseVersion),
  };
}

export function parseBlockDiff(value: unknown, localAtomic = false): BlockDiff {
  const body = plainObject(value);
  if (!body || !Array.isArray(body.upserts) || !Array.isArray(body.deletes)) {
    throw new ValidationError("Block diff must include upserts and deletes");
  }
  const count = body.upserts.length + body.deletes.length;
  if (count === 0) {
    throw new ValidationError("Block diff is empty");
  }
  const limit = localAtomic ? MAX_LOCAL_BLOCK_OPS : MAX_BLOCK_OPS;
  if (count > limit) {
    throw new ValidationError(`Block diff has more than ${limit} operations`);
  }
  const upserts = body.upserts.map(parseUpsert);
  const deletes = body.deletes.map(parseDelete);
  const seen = new Set<string>();
  for (const id of [...upserts.map((item) => item.id), ...deletes.map((item) => item.id)]) {
    if (seen.has(id)) {
      throw new ValidationError("Duplicate block id");
    }
    seen.add(id);
  }
  return { upserts, deletes };
}

export function mentionPageIds(value: unknown): string[] {
  const found: string[] = [];
  const seen = new Set<string>();
  const visit = (node: unknown): void => {
    if (Array.isArray(node)) {
      for (const item of node) {
        visit(item);
      }
      return;
    }
    if (typeof node !== "object" || node === null) {
      return;
    }
    const record = node as Record<string, unknown>;
    if (record.type === "pageMention" && typeof record.props === "object" && record.props !== null && !Array.isArray(record.props)) {
      const pageId = (record.props as Record<string, unknown>).pageId;
      if (typeof pageId === "string" && pageId !== "" && !seen.has(pageId)) {
        seen.add(pageId);
        found.push(pageId);
      }
    }
    for (const child of Object.values(record)) {
      visit(child);
    }
  };
  visit(value);
  return found;
}

export function readBlockContent(value: unknown): { props: Record<string, unknown>; content: unknown } {
  const body = plainObject(value);
  if (body && "content" in body) {
    const props = plainObject(body.props);
    if (props) {
      return { props, content: body.content };
    }
  }
  return { props: {}, content: value };
}

function trashRootOf(id: string, existing: readonly BlockSnapshot[], deleted: ReadonlySet<string>): string {
  // One delete batch is one trash row: children point at the top deleted ancestor.
  const parents = new Map(existing.map((row) => [row.id, row.parentBlockId]));
  let root = id;
  let parent = parents.get(id) ?? null;
  const seen = new Set<string>([id]);
  while (parent !== null && deleted.has(parent) && !seen.has(parent)) {
    seen.add(parent);
    root = parent;
    parent = parents.get(parent) ?? null;
  }
  return root;
}

function refuseCycle(nodes: ReadonlyMap<string, string | null>): void {
  const mark = new Map<string, number>();
  function walk(id: string): boolean {
    const state = mark.get(id) ?? 0;
    if (state === 1) {
      return true;
    }
    if (state === 2) {
      return false;
    }
    mark.set(id, 1);
    const parent = nodes.get(id);
    if (parent !== undefined && parent !== null && walk(parent)) {
      return true;
    }
    mark.set(id, 2);
    return false;
  }
  for (const id of nodes.keys()) {
    if (walk(id)) {
      throw new ConflictError("Block parent cycle");
    }
  }
}

function assertColumnTree(next: ReadonlyMap<string, string | null>, typeOf: ReadonlyMap<string, string>): void {
  const children = new Map<string, string[]>();
  for (const [id, parent] of next) {
    if (parent === null) {
      continue;
    }
    const list = children.get(parent);
    if (list) {
      list.push(id);
    } else {
      children.set(parent, [id]);
    }
  }
  for (const [id, parent] of next) {
    const type = typeOf.get(id);
    if (type !== "column" && type !== "columnList") {
      continue;
    }
    if (type === "column" && (parent === null || typeOf.get(parent) !== "columnList")) {
      throw new ValidationError("Column layout is not allowed");
    }
    if (type === "columnList") {
      const kids = children.get(id) ?? [];
      if (kids.length < 2 || kids.length > 3 || kids.some((kid) => typeOf.get(kid) !== "column")) {
        throw new ValidationError("Column layout is not allowed");
      }
    }
    let cursor = parent;
    const seen = new Set<string>();
    while (cursor !== null && !seen.has(cursor)) {
      seen.add(cursor);
      if (type === "columnList" && typeOf.get(cursor) === "column") {
        throw new ValidationError("Column layout is not allowed");
      }
      cursor = next.get(cursor) ?? null;
    }
  }
}

export function planBlockDiff(
  existing: readonly BlockSnapshot[],
  foreignIds: ReadonlySet<string>,
  diff: BlockDiff,
): { upserts: PlannedUpsert[]; deletes: PlannedDelete[] } | null {
  const current = new Map(existing.map((row) => [row.id, row]));
  const opIds = [...diff.upserts.map((item) => item.id), ...diff.deletes.map((item) => item.id)];
  for (const id of opIds) {
    if (foreignIds.has(id)) {
      return null;
    }
  }
  for (const item of diff.deletes) {
    if (!current.has(item.id)) {
      return null;
    }
  }
  for (const item of diff.deletes) {
    const row = current.get(item.id);
    if (!row || row.deleted || row.version !== item.baseVersion) {
      throw new ConflictError("Block version conflict");
    }
  }
  const upserts: PlannedUpsert[] = [];
  for (const item of diff.upserts) {
    const row = current.get(item.id);
    if (row?.deleted) {
      if (item.baseVersion !== null) {
        throw new ConflictError("Block version conflict");
      }
      upserts.push({ ...item, previousVersion: row.version, version: row.version + 1, restore: true });
      continue;
    }
    if (row) {
      if (item.baseVersion !== row.version) {
        throw new ConflictError("Block version conflict");
      }
      upserts.push({ ...item, previousVersion: row.version, version: row.version + 1 });
      continue;
    }
    if (item.baseVersion !== null) {
      throw new ConflictError("Block version conflict");
    }
    upserts.push({ ...item, previousVersion: null, version: 1 });
  }

  const next = new Map<string, string | null>();
  for (const row of existing) {
    if (row.deleted) {
      continue;
    }
    next.set(row.id, row.parentBlockId);
  }
  for (const item of diff.deletes) {
    next.delete(item.id);
  }
  for (const item of upserts) {
    next.set(item.id, item.parentBlockId);
  }
  for (const parent of next.values()) {
    if (parent !== null && !next.has(parent)) {
      throw new ValidationError("Parent block is missing");
    }
  }
  refuseCycle(next);
  const typeOf = new Map<string, string>();
  for (const row of existing) {
    if (!row.deleted) {
      typeOf.set(row.id, row.type);
    }
  }
  for (const item of upserts) {
    typeOf.set(item.id, item.type);
  }
  for (const item of diff.deletes) {
    typeOf.delete(item.id);
  }
  assertColumnTree(next, typeOf);
  const deleted = new Set(diff.deletes.map((item) => item.id));
  return {
    upserts,
    deletes: diff.deletes.map((item) => ({
      id: item.id,
      baseVersion: item.baseVersion,
      trashedRoot: trashRootOf(item.id, existing, deleted),
    })),
  };
}
