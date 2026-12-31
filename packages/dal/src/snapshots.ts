import {
  dayNumber,
  todayTaipei,
  readBlockContent,
  ValidationError,
  ConflictError,
  type PageBlock,
  type SnapshotHead,
  type UserId,
  type ListQuery,
  type CursorPage,
  type SnapshotSource,
  type SnapshotSaved,
  type SnapshotDetail,
  type UserData,
} from "@workbench/domain";
import {
  liveBlocks,
  storedBlock,
  linkedDatabaseId,
  blockPlainText,
  replaceBlockLinkStatements,
  type StoredBlock,
} from "./blocks";
import { sha256Hex } from "./digest";
import { MAX_COPIED_BLOCKS } from "./page-copy";
import { getPage } from "./pages";
import { resolvePage, CURSOR_TIME, CURSOR_ID, pageOf, encodeCursor, CURSOR_PARENT, CURSOR_SORT_KEY } from "./paging";
import { asText, parseJson, asTextOrNull, asIsoTime, asInt, type Row } from "./rows";
import { searchUpsert } from "./search";

const MAX_SNAPSHOTS = 30;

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
  const today = dayNumber(todayTaipei(nowMs));
  for (let index = 0; index < sorted.length; index += 1) {
    const row = sorted[index];
    if (!row) {
      continue;
    }
    const day = todayTaipei(row.createdAt);
    if (index < MAX_SNAPSHOTS) {
      keep.add(row.id);
      seenDay.add(day);
      continue;
    }
    if (seenDay.has(day)) {
      continue;
    }
    seenDay.add(day);
    if (today - dayNumber(day) < SNAPSHOT_DAY_LIMIT) {
      keep.add(row.id);
    }
  }
  if (protectId !== null) {
    keep.add(protectId);
  }
  return keep;
}

function snapshotText(value: unknown): string | null {
  if (value === null || value === undefined) {
    return null;
  }
  return asText(value);
}

function snapshotBlock(row: Row, createdAt: string): PageBlock {
  const stored = readBlockContent(parseJson(row.content_json));
  return {
    id: asText(row.block_id),
    parentBlockId: asTextOrNull(row.parent_block_id),
    sortKey: asText(row.sort_key),
    type: asText(row.type),
    props: stored.props,
    content: stored.content,
    version: 1,
    updatedAt: createdAt,
  };
}

function snapshotHead(row: Row): SnapshotHead {
  const source = asText(row.source);
  if (source !== "auto" && source !== "manual") {
    throw new Error("Unexpected snapshot source");
  }
  return {
    id: asText(row.id),
    createdAt: asIsoTime(row.created_at),
    source,
  };
}

export async function takeSnapshot(db: D1Database, userId: UserId, now: () => number, pageId: string, source: SnapshotSource, protectId: string | null = null): Promise<SnapshotSaved | null> {
  const page = await getPage(db, userId, pageId);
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
  for (let index = 0; index < victims.length; index += 80) {
    const group = victims.slice(index, index + 80);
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

export function snapshotMethods(db: D1Database, userId: UserId, now: () => number) {
  return {
    async listSnapshots(pageId: string, query?: ListQuery): Promise<CursorPage<SnapshotHead> | null> {
      if (!(await getPage(db, userId, pageId))) {
        return null;
      }
      const page = resolvePage(query, CURSOR_TIME, CURSOR_ID);
      const [stamp, afterId] = page.start ?? ["0", ""];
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
          page.start === null ? null : 0,
          Number(stamp),
          Number(stamp),
          afterId,
          page.pageSize + 1,
        )
        .all<Row>();
      return pageOf(result.results, page.pageSize, snapshotHead, (row) => encodeCursor(asInt(row.created_at), asText(row.id)));
    },

    createSnapshot: (pageId: string, source: SnapshotSource, protectId: string | null = null) => takeSnapshot(db, userId, now, pageId, source, protectId),

    async getSnapshot(pageId: string, snapshotId: string, query?: ListQuery): Promise<SnapshotDetail | null> {
      if (!(await getPage(db, userId, pageId))) {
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
      const page = resolvePage(query, CURSOR_PARENT, CURSOR_SORT_KEY, CURSOR_ID);
      const [afterParent, afterKey, afterId] = page.start ?? ["", "", ""];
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
          afterParent,
          afterParent,
          afterKey,
          afterKey,
          afterId,
          page.pageSize + 1,
        )
        .all<Row>();
      const head = snapshotHead(header);
      const blocks = pageOf(
        result.results,
        page.pageSize,
        (row) => snapshotBlock(row, head.createdAt),
        (row) => encodeCursor(asTextOrNull(row.parent_block_id) ?? "", asText(row.sort_key), asText(row.block_id)),
      );
      return {
        ...head,
        title: snapshotText(header.title),
        icon: snapshotText(header.icon),
        blocks: blocks.items,
        nextCursor: blocks.nextCursor,
      };
    },

    async restoreSnapshot(pageId: string, snapshotId: string): Promise<boolean> {
      const page = await getPage(db, userId, pageId);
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
      if (live.filter((b) => b.type === "databaseBlock").length !== snapBlocks.filter((b) => b.type === "databaseBlock").length) {
        throw new ConflictError("Database block does not match");
      }
      const missing = await db.prepare(
        `SELECT 1 FROM page_snapshot_blocks b
         LEFT JOIN files f ON f.user_id = b.user_id AND f.id = json_extract(b.content_json, '$.props.fileId') AND f.status = 'ready'
         WHERE b.user_id = ? AND b.snapshot_id = ? AND json_extract(b.content_json, '$.props.fileId') IS NOT NULL
           AND f.id IS NULL LIMIT 1`,
      ).bind(userId, snapshotId).first();
      if (missing) throw new ConflictError("Missing snapshot attachment");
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
        await takeSnapshot(db, userId, now, pageId, "auto", snapshotId);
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
      for (const block of live) {
        if (snapIds.has(block.id)) {
          continue;
        }
        statements.push(
          db.prepare("DELETE FROM search_docs WHERE user_id = ? AND kind = 'block' AND doc_id = ?").bind(userId, block.id),
          db.prepare("DELETE FROM page_links WHERE user_id = ? AND source_block_id = ?").bind(userId, block.id),
          db.prepare("DELETE FROM blocks WHERE user_id = ? AND page_id = ? AND id = ?").bind(userId, pageId, block.id),
        );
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
    },
  } satisfies Partial<UserData>;
}
