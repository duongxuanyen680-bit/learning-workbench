import {
  ValidationError,
  extractBlockText,
  mentionPageIds,
  indexText,
  readBlockContent,
  type LivePage,
  type TrashPage,
  type UserId,
} from "@workbench/domain";
import { asInt, asText, type Row } from "./sql";

export const LIVE_COLUMNS = "id, parent_id, title, icon, is_favorite, created_at, updated_at, version";

export function livePage(row: Row): LivePage {
  return {
    id: asText(row.id),
    parentId: row.parent_id === null ? null : asText(row.parent_id),
    title: asText(row.title),
    icon: row.icon === null ? null : asText(row.icon),
    isFavorite: asInt(row.is_favorite) === 1,
    createdAt: new Date(asInt(row.created_at)).toISOString(),
    updatedAt: new Date(asInt(row.updated_at)).toISOString(),
    version: asInt(row.version),
  };
}

export function isCreateKeyConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : "";
  return /create_key|pages_row_create_key/i.test(message);
}

export const MAX_COPIED_BLOCKS = 500;

export type StoredBlock = {
  id: string;
  parentBlockId: string | null;
  sortKey: string;
  type: string;
  contentJson: string;
};

export function storedBlock(row: Row): StoredBlock {
  return {
    id: asText(row.id),
    parentBlockId: row.parent_block_id === null || row.parent_block_id === undefined ? null : asText(row.parent_block_id),
    sortKey: asText(row.sort_key),
    type: asText(row.type),
    contentJson: asText(row.content_json),
  };
}

export async function liveBlocks(db: D1Database, userId: UserId, pageId: string): Promise<StoredBlock[]> {
  const result = await db
    .prepare(
      `SELECT id, parent_block_id, sort_key, type, content_json
       FROM blocks
       WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL
       ORDER BY COALESCE(parent_block_id, ''), sort_key, id`,
    )
    .bind(userId, pageId)
    .all<Row>();
  return result.results.map(storedBlock);
}

export function assertCopyLimit(blocks: readonly StoredBlock[]): void {
  if (blocks.length > MAX_COPIED_BLOCKS) {
    throw new ValidationError("Too many blocks");
  }
}

export function rewriteMentions(value: unknown, fromId: string, toId: string): unknown {
  if (Array.isArray(value)) {
    return value.map((item) => rewriteMentions(item, fromId, toId));
  }
  if (typeof value !== "object" || value === null) {
    return value;
  }
  const record = value as Record<string, unknown>;
  const next: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(record)) {
    next[key] = rewriteMentions(child, fromId, toId);
  }
  if (next.type === "pageMention" && typeof next.props === "object" && next.props !== null && !Array.isArray(next.props)) {
    const props = { ...(next.props as Record<string, unknown>) };
    if (props.pageId === fromId) {
      props.pageId = toId;
    }
    next.props = props;
  }
  return next;
}

export function rewrittenContent(contentJson: string, fromId: string, toId: string): string {
  try {
    return JSON.stringify(rewriteMentions(JSON.parse(contentJson), fromId, toId));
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

export function replaceBlockLinkStatements(
  db: D1Database,
  userId: UserId,
  pageId: string,
  blockId: string,
  contentJson: string,
): D1PreparedStatement[] {
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(contentJson);
  } catch {
    parsed = null;
  }
  const statements: D1PreparedStatement[] = [
    db.prepare("DELETE FROM page_links WHERE user_id = ? AND source_block_id = ?").bind(userId, blockId),
  ];
  for (const targetId of mentionPageIds(parsed)) {
    statements.push(
      db
        .prepare(
          `INSERT INTO page_links (user_id, source_page_id, source_block_id, target_page_id)
           SELECT ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
           )`,
        )
        .bind(userId, pageId, blockId, targetId, userId, pageId),
    );
  }
  return statements;
}

export function copiedBlockStatements(db: D1Database, userId: UserId, pageId: string, blocks: readonly StoredBlock[], timestamp: number): D1PreparedStatement[] {
  const statements: D1PreparedStatement[] = [];
  for (const block of blocks) {
    statements.push(
      db
        .prepare(
          `INSERT INTO blocks (
             user_id, id, page_id, parent_block_id, sort_key, position, type, content_json, updated_at, version
           )
           SELECT ?, ?, ?, ?, ?, 0, ?, ?, ?, 1
           WHERE EXISTS (
             SELECT 1 FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL
           )`,
        )
        .bind(userId, block.id, pageId, block.parentBlockId, block.sortKey, block.type, block.contentJson, timestamp, userId, pageId),
      ...replaceBlockLinkStatements(db, userId, pageId, block.id, block.contentJson),
    );
  }
  return statements;
}

export function blockPlainText(contentJson: string): string {
  try {
    return extractBlockText(readBlockContent(JSON.parse(contentJson)).content);
  } catch {
    return "";
  }
}

export async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  let hex = "";
  for (const byte of new Uint8Array(digest)) {
    hex += byte.toString(16).padStart(2, "0");
  }
  return hex;
}

export function trashPage(row: Row): TrashPage {
  return {
    id: asText(row.id),
    parentId: row.parent_id === null ? null : asText(row.parent_id),
    title: asText(row.title),
    icon: row.icon === null ? null : asText(row.icon),
    deletedAt: new Date(asInt(row.deleted_at)).toISOString(),
  };
}

export type SearchKind = "page" | "block" | "file";

export function searchUpsert(
  db: D1Database,
  userId: UserId,
  kind: SearchKind,
  docId: string,
  pageId: string | null,
  text: string,
): D1PreparedStatement {
  const indexed = indexText(text);
  if (indexed === "") {
    return db
      .prepare("DELETE FROM search_docs WHERE user_id = ? AND kind = ? AND doc_id = ?")
      .bind(userId, kind, docId);
  }
  return db
    .prepare(
      `INSERT INTO search_docs (user_id, kind, doc_id, page_id, text)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT (user_id, kind, doc_id) DO UPDATE SET page_id = excluded.page_id, text = excluded.text`,
    )
    .bind(userId, kind, docId, pageId, indexed);
}

export function trashRowsForBlock(
  db: D1Database,
  userId: UserId,
  databaseId: string,
  blockId: string,
  timestamp: number,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `DELETE FROM search_docs
         WHERE user_id = ? AND page_id IN (
           SELECT id FROM pages WHERE user_id = ? AND database_id = ? AND deleted_at IS NULL
         )`,
      )
      .bind(userId, userId, databaseId),
    db
      .prepare(
        `UPDATE pages
         SET deleted_at = ?, trashed_root = id, trash_block_id = ?, create_key = NULL, updated_at = ?, version = version + 1
         WHERE user_id = ? AND database_id = ? AND deleted_at IS NULL`,
      )
      .bind(timestamp, blockId, timestamp, userId, databaseId),
  ];
}

export async function restoreRowStatements(
  db: D1Database,
  userId: UserId,
  blockId: string,
  timestamp: number,
): Promise<D1PreparedStatement[]> {
  const rows = await db
    .prepare(
      `SELECT id, title FROM pages
       WHERE user_id = ? AND trash_block_id = ? AND deleted_at IS NOT NULL AND trashed_root = id`,
    )
    .bind(userId, blockId)
    .all<Row>();
  return [
    db
      .prepare(
        `UPDATE pages
         SET deleted_at = NULL, trashed_root = NULL, trash_block_id = NULL, updated_at = ?, version = version + 1
         WHERE user_id = ? AND trash_block_id = ? AND deleted_at IS NOT NULL AND trashed_root = id`,
      )
      .bind(timestamp, userId, blockId),
    ...rows.results.map((row) => searchUpsert(db, userId, "page", asText(row.id), asText(row.id), asText(row.title))),
  ];
}
