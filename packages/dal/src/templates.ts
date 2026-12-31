import {
  sortKeyBetween,
  ConflictError,
  parseRowId,
  ValidationError,
  type UserId,
  type TemplateCreate,
  type TemplateCreated,
  type ListQuery,
  type CursorPage,
  type TemplateSummary,
  type UserData,
} from "@workbench/domain";
import { indexWrittenPage, liveBlocks, copiedBlockStatements, blockPlainText } from "./blocks";
import { assertCopyLimit, copyInlineDatabases, copyBlocks, MAX_COPIED_BLOCKS, placeCopiedRoots } from "./page-copy";
import { replayPlainPage, siblingKey, LIVE_COLUMNS, livePage, getPage } from "./pages";
import { resolvePage, CURSOR_ID, pageOf, encodeCursor } from "./paging";
import { asText, parseJson, asInt, type Row } from "./rows";
import { searchUpsert } from "./search";
import { takeSnapshot } from "./snapshots";
import { isCreateKeyConflict } from "./statements";

function isPageInsertConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /page_inserts/i.test(message) && /create_key/i.test(message);
}

async function readInsert(db: D1Database, userId: UserId, createKey: string): Promise<{ pageId: string; blockIds: string[] } | null> {
  const row = await db
    .prepare(`SELECT page_id, block_ids_json FROM page_inserts WHERE user_id = ? AND create_key = ?`)
    .bind(userId, createKey)
    .first<Row>();
  if (!row) {
    return null;
  }
  let parsed: unknown;
  try {
    parsed = parseJson(row.block_ids_json);
  } catch {
    throw new ConflictError("Inserted blocks are gone");
  }
  if (!Array.isArray(parsed) || parsed.some((item) => typeof item !== "string")) {
    throw new ConflictError("Inserted blocks are gone");
  }
  return { pageId: asText(row.page_id), blockIds: parsed as string[] };
}

async function replayInsert(db: D1Database, userId: UserId, createKey: string, pageId: string): Promise<{ blockIds: string[] } | null> {
  const stored = await readInsert(db, userId, createKey);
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

export function templateMethods(db: D1Database, userId: UserId, now: () => number) {
  return {
    async createTemplate(input: TemplateCreate, createKey: string | null = null): Promise<TemplateCreated | null> {
      const timestamp = now();
      if (input.kind === "page") {
        if (createKey !== null) {
          const replay = await replayPlainPage(db, userId, createKey, input.title, null, true);
          if (replay) {
            return { id: replay.id, title: replay.title, kind: "page", databaseId: null, pageId: replay.id };
          }
        }
        const id = crypto.randomUUID();
        const upper = await siblingKey(db, userId, id, null, null);
        const sortKey = sortKeyBetween(upper, null);
        let row: Row | undefined;
        try {
          const insertPage = db
            .prepare(
              `INSERT INTO pages (
                 user_id, id, parent_id, position, title, icon, is_favorite, sort_key,
                 created_at, updated_at, version, is_template, create_key, origin_page_id
               )
               VALUES (?, ?, NULL, 0, ?, NULL, 0, ?, ?, ?, 1, 1, ?, NULL)
               RETURNING ${LIVE_COLUMNS}`,
            )
            .bind(userId, id, input.title, sortKey, timestamp, timestamp, createKey);
          const inserted = await db.batch<Row>([insertPage, ...indexWrittenPage(db, userId, id, input.title)]);
          row = inserted[0]?.results[0];
        } catch (error) {
          if (createKey === null || !isCreateKeyConflict(error)) {
            throw error;
          }
          const replay = await replayPlainPage(db, userId, createKey, input.title, null, true);
          if (!replay) {
            throw new ConflictError("Create key is in progress");
          }
          return { id: replay.id, title: replay.title, kind: "page", databaseId: null, pageId: replay.id };
        }
        if (!row) {
          return null;
        }
        const page = livePage(row);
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
        const insertPage = db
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
          );
        const inserted = await db.batch<Row>([insertPage, ...indexWrittenPage(db, userId, id, input.title)]);
        const row = inserted[0]?.results[0];
        if (!row) {
          continue;
        }
        const page = livePage(row);
        return { id: page.id, title: page.title, kind: "database", databaseId, pageId: page.id };
      }
      throw new ConflictError("Template was not created");
    },

    async savePageAsTemplate(pageId: string, createKey: string | null): Promise<TemplateCreated | null> {
      const page = await getPage(db, userId, pageId);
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
        const replay = await replayPlainPage(db, userId, createKey, page.title, pageId, true);
        if (replay) {
          return { id: replay.id, title: replay.title, kind: "page", databaseId: null, pageId: replay.id };
        }
      }
      const sourceBlocks = await liveBlocks(db, userId, pageId);
      assertCopyLimit(sourceBlocks);
      const id = crypto.randomUUID();
      const copied = await copyInlineDatabases(db, userId, pageId, id, copyBlocks(sourceBlocks, pageId, id));
      const timestamp = now();
      const sortKey = sortKeyBetween(await siblingKey(db, userId, id, null, null), null);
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
          ...indexWrittenPage(db, userId, id, page.title, copied.blocks),
        ]);
        row = inserted[0]?.results[0];
      } catch (error) {
        if (createKey === null || !isCreateKeyConflict(error)) {
          throw error;
        }
        const replay = await replayPlainPage(db, userId, createKey, page.title, pageId, true);
        if (!replay) {
          throw new ConflictError("Create key is in progress");
        }
        return { id: replay.id, title: replay.title, kind: "page", databaseId: null, pageId: replay.id };
      }
      if (!row) {
        return null;
      }
      const created = livePage(row);
      return { id: created.id, title: created.title, kind: "page", databaseId: null, pageId: created.id };
    },

    async insertTemplate(
      pageId: string,
      templateId: string,
      afterBlockId: string | null,
      createKey: string,
    ): Promise<{ blockIds: string[] } | null> {
      const page = await getPage(db, userId, pageId);
      if (!page) {
        return null;
      }
      const replay = await replayInsert(db, userId, createKey, pageId);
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
      const shot = await takeSnapshot(db, userId, now, pageId, "manual");
      if (!shot) {
        return null;
      }
      const copied = await copyInlineDatabases(db, userId, templateId, pageId, copyBlocks(templateBlocks, templateId, pageId));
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
        const again = await replayInsert(db, userId, createKey, pageId);
        if (!again) {
          throw new ConflictError("Inserted blocks are gone");
        }
        return again;
      }
      return { blockIds };
    },

    async listTemplates(filter: { kind: "page" } | { databaseId: string }, query?: ListQuery): Promise<CursorPage<TemplateSummary>> {
      const page = resolvePage(query, CURSOR_ID);
      const [after] = page.start ?? [""];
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
      return pageOf(
        result.results,
        page.pageSize,
        (row) => ({
          id: asText(row.id),
          title: asText(row.title),
          kind: "kind" in filter ? "page" : "database",
          databaseId: "kind" in filter ? null : asText(row.database_id),
        }),
        (row) => encodeCursor(asText(row.id)),
      );
    },
  } satisfies Partial<UserData>;
}
