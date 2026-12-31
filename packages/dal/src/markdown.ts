import {
  REFUSALS,
  pageToMarkdown,
  markdownToPage,
  ValidationError,
  sortKeyBetween,
  ConflictError,
  readBlockContent,
  MAX_RECORD_JSON_BYTES,
  fileReferenceAllowed,
  type UserId,
  type LivePage,
  type UserData,
  type MarkdownSourceBlock,
  type MarkdownDraft,
} from "@workbench/domain";
import { liveBlocks, copiedBlockStatements, blockPlainText, type StoredBlock } from "./blocks";
import { getPage, siblingKey, LIVE_COLUMNS, livePage } from "./pages";
import { asText, type Row } from "./rows";
import { searchUpsert } from "./search";
import { isCreateKeyConflict, chunks } from "./statements";

export async function pageMarkdown(db: D1Database, userId: UserId, pageId: string): Promise<{ markdown: string; filename: string } | null> {
  const page = await getPage(db, userId, pageId);
  if (!page) {
    return null;
  }
  const blocks = await liveBlocks(db, userId, page.id);
  return { markdown: pageToMarkdown(page.title, blocks.map(sourceBlock)), filename: page.title };
}

export function markdownMethods(db: D1Database, userId: UserId, now: () => number) {
  return {
    pageMarkdown: (pageId: string) => pageMarkdown(db, userId, pageId),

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
      const upper = await siblingKey(db, userId, pageId, parentId, null);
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
  } satisfies Partial<UserData>;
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
    throw new ValidationError(REFUSALS.blockTooLarge);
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
