import { fileReferences } from "./file-references";
import {
  MAX_PAGE_SIZE,
  MAX_RECORD_JSON_BYTES,
  MAX_SEARCH_RESULTS,
  MAX_USER_FILE_BYTES,
  PENDING_FILE_MS,
  ModuleDisabledError,
  ROW_ID_PATTERN,
  ValidationError,
  extractBlockText,
  fileObjectKey,
  fileReferenceAllowed,
  isFileBlockType,
  parseAccent,
  searchSnippet,
  type AccentHex,
  type AccentPreference,
  type FileCreate,
  type FileMeta,
  type FileSlot,
  type FileTextCommand,
  type FileTextState,
  type FileUploadSlot,
  type ObjectStore,
  type SearchHit,
  type SearchQuery,
  type WorkspaceFile,
  enableWritesInstalledFirst,
  moduleTransition,
  planBlockDiff,
  readBlockContent,
  type CursorPage,
  type DatabaseRow,
  type DatabaseViewRow,
  type ListQuery,
  type ModuleId,
  type ModuleRecords,
  type ModuleStatus,
  type PageBlock,
  type PlannedUpsert,
  type StoredRecord,
  type UserData,
  type UserId,
  ConflictError,
  DEFAULT_DAILY_CAP,
  DEFAULT_LADDER,
  dueItems,
  libraryView,
  parseLadder,
  parseRowId as parseAnyId,
  scheduleForgot,
  scheduleOpen,
  scheduleRemember,
  summarize,
  takeQueue,
  todayTaipei,
  type CauseKey,
  type Ladder,
  type ReviewAnswer,
  type ReviewItem,
  type ReviewItemCreate,
  type ReviewItemId,
  type ReviewKind,
  type ReviewLibraryCreated,
  type ReviewLibraryPatch,
  type ReviewLibraryView,
  type ReviewLog,
  type ReviewLogId,
  type ReviewQueue,
  type ReviewResult,
  type ReviewSessionId,
  type ReviewStatus,
  type ReviewSummary,
  type SubjectId,
  type TaipeiDate,
} from "@workbench/domain";
import { databaseMethods, pageMethods, purgeExpiredPages, replaceBlockLinkStatements, restoreRowStatements, searchUpsert, trashRowsForBlock } from "./pages";

export { purgeExpiredPages };

type Row = Record<string, unknown>;

type PageRequest = {
  pageSize: number;
  cursor: string | null;
};

function validation(message: string): ValidationError {
  return new ValidationError(message);
}

function resolvePage(query: ListQuery | undefined, maxCursor = 256): PageRequest {
  const pageSize = query?.pageSize ?? MAX_PAGE_SIZE;
  if (!Number.isInteger(pageSize) || pageSize < 1 || pageSize > MAX_PAGE_SIZE) {
    throw validation(`pageSize must be an integer from 1 to ${MAX_PAGE_SIZE}`);
  }
  const cursor = query?.cursor ?? null;
  if (cursor === null || cursor === "") {
    return { pageSize, cursor: null };
  }
  if (typeof cursor !== "string" || cursor.length > maxCursor) {
    throw validation("Invalid cursor");
  }
  return { pageSize, cursor: decodeCursor(cursor) };
}

function encodeCursor(value: string): string {
  const bytes = new TextEncoder().encode(value);
  let binary = "";
  for (const byte of bytes) {
    binary += String.fromCharCode(byte);
  }
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
}

function decodeCursor(cursor: string): string {
  if (!/^[A-Za-z0-9_-]+$/.test(cursor)) {
    throw validation("Invalid cursor");
  }
  const padded = cursor.replaceAll("-", "+").replaceAll("_", "/") + "=".repeat((4 - (cursor.length % 4)) % 4);
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw validation("Invalid cursor");
  }
  const bytes = Uint8Array.from(binary, (char) => char.charCodeAt(0));
  return new TextDecoder().decode(bytes);
}

function parseRowId(value: string): string {
  if (!ROW_ID_PATTERN.test(value)) {
    throw validation("Invalid id");
  }
  return value;
}

function asText(value: unknown): string {
  if (typeof value !== "string") {
    throw new Error("Unexpected text column");
  }
  return value;
}

function asInt(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value)) {
    throw new Error("Unexpected integer column");
  }
  return value;
}

function parseJson(value: unknown): unknown {
  return JSON.parse(asText(value));
}

function asStatus(value: unknown): ModuleStatus {
  if (value === "installed" || value === "enabled" || value === "disabled") {
    return value;
  }
  throw new Error("Unexpected module status");
}

function asAccent(value: unknown): AccentHex | null {
  if (value === null) {
    return null;
  }
  try {
    return parseAccent(value);
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new Error("Unexpected accent column");
    }
    throw error;
  }
}

function slicePage<T>(rows: T[], pageSize: number, cursorOf: (row: T) => string): CursorPage<T> {
  const hasMore = rows.length > pageSize;
  const items = hasMore ? rows.slice(0, pageSize) : rows;
  const last = items[items.length - 1];
  return {
    items,
    nextCursor: hasMore && last !== undefined ? cursorOf(last) : null,
  };
}

// 80-character parent, 256-character sort key, 80-character id, and two separators encode to 558 characters.
const MAX_BLOCK_CURSOR = 768;

function blockCursor(parentId: string | null, sortKey: string, id: string): string {
  return encodeCursor(`${parentId ?? ""}\n${sortKey}\n${id}`);
}

function blockStart(query: ListQuery | undefined): {
  pageSize: number;
  parentId: string;
  sortKey: string;
  id: string;
} {
  const page = resolvePage(query, MAX_BLOCK_CURSOR);
  if (page.cursor === null) {
    return { pageSize: page.pageSize, parentId: "", sortKey: "", id: "" };
  }
  const parts = page.cursor.split("\n");
  if (parts.length !== 3) {
    throw validation("Invalid cursor");
  }
  const [parentId, sortKey, id] = parts;
  if (parentId === undefined || sortKey === undefined || id === undefined) {
    throw validation("Invalid cursor");
  }
  if (parentId !== "" && !ROW_ID_PATTERN.test(parentId)) {
    throw validation("Invalid cursor");
  }
  if (!/^[0-9A-Za-z]+$/.test(sortKey) || !ROW_ID_PATTERN.test(id)) {
    throw validation("Invalid cursor");
  }
  return { pageSize: page.pageSize, parentId, sortKey, id };
}

function mapPageBlock(row: Row): PageBlock {
  const stored = readBlockContent(parseJson(row.content_json));
  return {
    id: asText(row.id),
    parentBlockId: row.parent_block_id === null ? null : asText(row.parent_block_id),
    sortKey: asText(row.sort_key),
    type: asText(row.type),
    props: stored.props,
    content: stored.content,
    version: asInt(row.version),
    updatedAt: new Date(asInt(row.updated_at)).toISOString(),
  };
}

function storedJson(body: unknown): string {
  let text: string;
  try {
    const encoded = JSON.stringify(body);
    if (typeof encoded !== "string") {
      throw validation("Record body must be JSON");
    }
    text = encoded;
  } catch (error) {
    if (error instanceof ValidationError) {
      throw error;
    }
    throw validation("Record body must be JSON");
  }
  if (new TextEncoder().encode(text).byteLength > MAX_RECORD_JSON_BYTES) {
    throw validation("Record JSON is too large");
  }
  return text;
}

function mapRecord(row: Row): StoredRecord {
  return {
    id: asText(row.id),
    body: parseJson(row.body_json),
    updatedAt: new Date(asInt(row.updated_at)).toISOString(),
  };
}

function fileMeta(row: Row): FileMeta {
  const created = row.created_at === null || row.created_at === undefined ? 0 : asInt(row.created_at);
  const updated = row.updated_at === null || row.updated_at === undefined ? created : asInt(row.updated_at);
  const status = row.status === "pending" ? "pending" : "ready";
  return {
    id: asText(row.id),
    name: row.name === null || row.name === undefined ? "" : asText(row.name),
    contentType: asText(row.content_type),
    byteCount: asInt(row.byte_count),
    pageId: row.page_id === null || row.page_id === undefined ? null : asText(row.page_id),
    status,
    createdAt: new Date(created).toISOString(),
    updatedAt: new Date(updated).toISOString(),
  };
}

const LIVE_SEARCH = `(
  (d.kind = 'file' AND (
    d.page_id IS NULL OR EXISTS (
      SELECT 1 FROM pages AS live
      WHERE live.user_id = d.user_id AND live.id = d.page_id AND live.deleted_at IS NULL AND live.is_template = 0
    )
  ))
  OR (d.kind = 'page' AND EXISTS (
    SELECT 1 FROM pages AS live
    WHERE live.user_id = d.user_id AND live.id = d.doc_id AND live.deleted_at IS NULL AND live.is_template = 0
  ))
  OR (d.kind = 'block' AND EXISTS (
    SELECT 1 FROM pages AS live
    WHERE live.user_id = d.user_id AND live.id = d.page_id AND live.deleted_at IS NULL AND live.is_template = 0
  ) AND EXISTS (
    SELECT 1 FROM blocks AS live_block
    WHERE live_block.user_id = d.user_id AND live_block.id = d.doc_id AND live_block.deleted_at IS NULL
  ))
)`;

function searchHits(rows: readonly Row[], needle: string): SearchHit[] {
  return rows.map((row) => {
    const kind = asText(row.kind);
    if (kind !== "page" && kind !== "block" && kind !== "file") {
      throw new Error("Unexpected search kind");
    }
    return {
      kind,
      id: asText(row.doc_id),
      pageId: row.page_id === null || row.page_id === undefined ? null : asText(row.page_id),
      title: asText(row.title),
      snippet: searchSnippet(asText(row.text), needle),
    };
  });
}

type LibraryRow = {
  ladder: Ladder;
  dailyCap: number;
};

type SessionRow = {
  id: ReviewSessionId;
  lastLogId: ReviewLogId | null;
};

function dayOf(value: unknown): TaipeiDate {
  if (typeof value !== "string" || !/^(\d{4})-(\d{2})-(\d{2})$/.test(value)) {
    throw new Error("Unexpected review date");
  }
  return value as TaipeiDate;
}

function kindOf(value: unknown): ReviewKind {
  if (value === "mistake" || value === "card") {
    return value;
  }
  throw new Error("Unexpected review kind");
}

function statusOf(value: unknown): ReviewStatus {
  if (value === "learning" || value === "mastered") {
    return value;
  }
  throw new Error("Unexpected review status");
}

function resultOf(value: unknown): ReviewResult {
  if (value === "remember" || value === "forgot") {
    return value;
  }
  throw new Error("Unexpected review result");
}

function causeOf(value: unknown): CauseKey | null {
  if (value === null) {
    return null;
  }
  if (value === "forgot" || value === "confused" || value === "incomplete" || value === "other") {
    return value;
  }
  throw new Error("Unexpected cause");
}

function subjectOf(value: unknown): SubjectId | null {
  if (value === null) {
    return null;
  }
  return parseAnyId(value) as SubjectId;
}

function itemFrom(row: Row): ReviewItem {
  const shared = {
    id: parseAnyId(row.id) as ReviewItemId,
    kind: kindOf(row.kind),
    source: row.source === null ? null : asText(row.source),
    subjectId: subjectOf(row.subject_id),
    createdOn: dayOf(row.created_on),
    createdAt: asInt(row.created_at),
    trashed: row.trashed_at !== null,
    intervalDays: asInt(row.interval_days),
  };
  const status = statusOf(row.status);
  if (status === "mastered") {
    if (row.due_on !== null) {
      throw new Error("Mastered review item has a due date");
    }
    return { ...shared, status, dueOn: null };
  }
  if (row.due_on === null) {
    throw new Error("Learning review item is missing a due date");
  }
  return { ...shared, status, dueOn: dayOf(row.due_on) };
}

function logFrom(row: Row): ReviewLog {
  const result = resultOf(row.result);
  const causeKey = causeOf(row.cause_key);
  const shared = {
    id: parseAnyId(row.id) as ReviewLogId,
    itemId: parseAnyId(row.item_id) as ReviewItemId,
    subjectId: subjectOf(row.subject_id),
    createdAt: asInt(row.created_at),
    taipeiOn: dayOf(row.taipei_on),
    intervalBefore: asInt(row.interval_before),
    intervalAfter: asInt(row.interval_after),
    statusBefore: statusOf(row.status_before),
    dueBefore: dayOf(row.due_before),
    dueAfter: row.due_after === null ? null : dayOf(row.due_after),
    sessionId: parseAnyId(row.session_id) as ReviewSessionId,
  };
  if (result === "remember") {
    if (causeKey !== null) {
      throw new Error("Remember log has a cause");
    }
    return { ...shared, result, causeKey: null };
  }
  return { ...shared, result, causeKey };
}

function learningFrom(item: ReviewItem, intervalDays: number, dueOn: TaipeiDate): ReviewItem {
  return {
    id: item.id,
    kind: item.kind,
    source: item.source,
    subjectId: item.subjectId,
    createdOn: item.createdOn,
    createdAt: item.createdAt,
    trashed: item.trashed,
    status: "learning",
    intervalDays,
    dueOn,
  };
}

function masteredFrom(item: ReviewItem, intervalDays: number): ReviewItem {
  return {
    id: item.id,
    kind: item.kind,
    source: item.source,
    subjectId: item.subjectId,
    createdOn: item.createdOn,
    createdAt: item.createdAt,
    trashed: item.trashed,
    status: "mastered",
    intervalDays,
    dueOn: null,
  };
}

function reviewMethods(db: D1Database, userId: UserId, now: () => number) {
  async function readLibrary(): Promise<LibraryRow | null> {
    const row = await db
      .prepare("SELECT ladder_json, daily_cap FROM review_libraries WHERE user_id = ?")
      .bind(userId)
      .first<Row>();
    if (!row) {
      return null;
    }
    const parsed: unknown = JSON.parse(asText(row.ladder_json));
    return { ladder: parseLadder(parsed), dailyCap: asInt(row.daily_cap) };
  }

  async function readItem(id: string): Promise<ReviewItem | null> {
    const row = await db
      .prepare(
        `SELECT id, kind, interval_days, due_on, status, source, subject_id, created_on, created_at, trashed_at
         FROM review_items WHERE user_id = ? AND id = ?`,
      )
      .bind(userId, parseAnyId(id))
      .first<Row>();
    return row ? itemFrom(row) : null;
  }

  // shortcut: list loads every review row for the user. Add a cursor when a library can pass a few hundred.
  async function listItems(uncategorized = false): Promise<ReviewItem[]> {
    const filter = uncategorized
      ? `AND (
           subject_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM review_subjects AS owned
             WHERE owned.user_id = review_items.user_id AND owned.id = review_items.subject_id
           )
         )`
      : "";
    const result = await db
      .prepare(
        `SELECT id, kind, interval_days, due_on, status, source, subject_id, created_on, created_at, trashed_at
         FROM review_items WHERE user_id = ? ${filter} ORDER BY id ASC`,
      )
      .bind(userId)
      .all<Row>();
    return result.results.map(itemFrom);
  }

  async function subjectOwned(subjectId: SubjectId): Promise<boolean> {
    const row = await db
      .prepare("SELECT 1 AS ok FROM review_subjects WHERE user_id = ? AND id = ?")
      .bind(userId, subjectId)
      .first();
    return row !== null;
  }

  async function requireOwnedSubject(subjectId: SubjectId | null): Promise<void> {
    if (subjectId === null || (await subjectOwned(subjectId))) {
      return;
    }
    throw new ValidationError("Subject was not found", "subject_not_found");
  }

  function taken(error: unknown): boolean {
    return error instanceof Error && error.message.includes("UNIQUE");
  }

  async function listLogs(): Promise<ReviewLog[]> {
    const result = await db
      .prepare(
        `SELECT id, item_id, subject_id, created_at, taipei_on, result, interval_before, interval_after,
                status_before, due_before, due_after, cause_key, session_id
         FROM review_logs WHERE user_id = ? ORDER BY created_at ASC, id ASC`,
      )
      .bind(userId)
      .all<Row>();
    return result.results.map(logFrom);
  }

  async function readLog(id: string): Promise<ReviewLog | null> {
    const row = await db
      .prepare(
        `SELECT id, item_id, subject_id, created_at, taipei_on, result, interval_before, interval_after,
                status_before, due_before, due_after, cause_key, session_id
         FROM review_logs WHERE user_id = ? AND id = ?`,
      )
      .bind(userId, parseAnyId(id))
      .first<Row>();
    return row ? logFrom(row) : null;
  }

  async function readSession(): Promise<SessionRow | null> {
    const row = await db.prepare("SELECT id, last_log_id FROM review_sessions WHERE user_id = ?").bind(userId).first<Row>();
    if (!row) {
      return null;
    }
    return {
      id: parseAnyId(row.id) as ReviewSessionId,
      lastLogId: row.last_log_id === null ? null : (parseAnyId(row.last_log_id) as ReviewLogId),
    };
  }

  function libraryAt(row: LibraryRow): ReviewLibraryView {
    return libraryView(row.ladder, row.dailyCap, now());
  }

  async function requireActiveSession(sessionId: ReviewSessionId): Promise<SessionRow> {
    const session = await readSession();
    if (!session || session.id !== sessionId) {
      throw new ConflictError("Review session is stale");
    }
    return session;
  }

  async function writeSchedule(item: ReviewItem): Promise<void> {
    await db
      .prepare(
        `UPDATE review_items SET interval_days = ?, due_on = ?, status = ?
         WHERE user_id = ? AND id = ?`,
      )
      .bind(item.intervalDays, item.dueOn, item.status, userId, item.id)
      .run();
  }

  return {
    async ensureReviewLibrary(): Promise<ReviewLibraryCreated> {
      const existing = await readLibrary();
      if (existing) {
        return { ...libraryAt(existing), created: false };
      }
      await db
        .prepare(
          `INSERT INTO review_libraries (user_id, ladder_json, daily_cap)
           VALUES (?, ?, ?)
           ON CONFLICT(user_id) DO NOTHING`,
        )
        .bind(userId, JSON.stringify(DEFAULT_LADDER), DEFAULT_DAILY_CAP)
        .run();
      const stored = await readLibrary();
      if (!stored) {
        throw new Error("Review library did not persist");
      }
      return { ...libraryAt(stored), created: true };
    },

    async getReviewLibrary(): Promise<ReviewLibraryView | null> {
      const stored = await readLibrary();
      return stored ? libraryAt(stored) : null;
    },

    async patchReviewLibrary(patch: ReviewLibraryPatch): Promise<ReviewLibraryView | null> {
      const stored = await readLibrary();
      if (!stored) {
        return null;
      }
      const ladder = patch.ladder ?? stored.ladder;
      const dailyCap = patch.dailyCap ?? stored.dailyCap;
      await db
        .prepare("UPDATE review_libraries SET ladder_json = ?, daily_cap = ? WHERE user_id = ?")
        .bind(JSON.stringify(ladder), dailyCap, userId)
        .run();
      return libraryView(ladder, dailyCap, now());
    },

    async createReviewItem(input: ReviewItemCreate): Promise<ReviewItem | null> {
      const library = await readLibrary();
      if (!library) {
        return null;
      }
      await requireOwnedSubject(input.subjectId);
      const today = todayTaipei(now());
      const opened = scheduleOpen(library.ladder, today);
      const item: ReviewItem = {
        id: parseAnyId(crypto.randomUUID()) as ReviewItemId,
        kind: input.kind,
        source: input.source,
        subjectId: input.subjectId,
        createdOn: today,
        createdAt: now(),
        trashed: false,
        status: "learning",
        intervalDays: opened.intervalDays,
        dueOn: opened.dueOn,
      };
      const written = await db
        .prepare(
          `INSERT INTO review_items (
             user_id, id, kind, interval_days, due_on, status, source, subject_id, created_on, created_at, trashed_at
           ) VALUES (?, ?, ?, ?, ?, 'learning', ?, ?, ?, ?, NULL)`,
        )
        .bind(
          userId,
          item.id,
          item.kind,
          item.intervalDays,
          item.dueOn,
          item.source,
          item.subjectId,
          item.createdOn,
          item.createdAt,
        )
        .run();
      if ((written.meta?.changes ?? 0) < 1) {
        throw new Error("Review item did not persist");
      }
      return item;
    },

    async listReviewItems(uncategorized = false): Promise<ReviewItem[]> {
      return listItems(uncategorized);
    },

    async getReviewItem(id: string): Promise<ReviewItem | null> {
      return readItem(id);
    },

    async patchReviewSubject(id: string, subjectId: SubjectId | null): Promise<ReviewItem | null> {
      const item = await readItem(id);
      if (!item) {
        return null;
      }
      await requireOwnedSubject(subjectId);
      await db
        .prepare("UPDATE review_items SET subject_id = ? WHERE user_id = ? AND id = ?")
        .bind(subjectId, userId, item.id)
        .run();
      if (item.status === "mastered") {
        return { ...masteredFrom(item, item.intervalDays), subjectId };
      }
      return { ...learningFrom(item, item.intervalDays, item.dueOn), subjectId };
    },

    async trashReviewItem(id: string): Promise<ReviewItem | null> {
      const item = await readItem(id);
      if (!item) {
        return null;
      }
      if (!item.trashed) {
        await db
          .prepare("UPDATE review_items SET trashed_at = ? WHERE user_id = ? AND id = ? AND trashed_at IS NULL")
          .bind(now(), userId, item.id)
          .run();
      }
      if (item.status === "mastered") {
        return { ...masteredFrom(item, item.intervalDays), trashed: true };
      }
      return { ...learningFrom(item, item.intervalDays, item.dueOn), trashed: true };
    },

    async restoreReviewItem(id: string): Promise<ReviewItem | null> {
      const item = await readItem(id);
      if (!item) {
        return null;
      }
      if (item.trashed) {
        await db
          .prepare("UPDATE review_items SET trashed_at = NULL WHERE user_id = ? AND id = ?")
          .bind(userId, item.id)
          .run();
      }
      if (item.status === "mastered") {
        return { ...masteredFrom(item, item.intervalDays), trashed: false };
      }
      return { ...learningFrom(item, item.intervalDays, item.dueOn), trashed: false };
    },

    async purgeReviewItem(id: string): Promise<boolean> {
      const written = await db.prepare("DELETE FROM review_items WHERE user_id = ? AND id = ?").bind(userId, parseAnyId(id)).run();
      return (written.meta?.changes ?? 0) > 0;
    },

    async rejoinReviewItem(id: string): Promise<ReviewItem | null> {
      const item = await readItem(id);
      if (!item) {
        return null;
      }
      if (item.trashed || item.status !== "mastered") {
        throw new ConflictError("Review item is not active");
      }
      const library = await readLibrary();
      if (!library) {
        return null;
      }
      const opened = scheduleOpen(library.ladder, todayTaipei(now()));
      const next = learningFrom(item, opened.intervalDays, opened.dueOn);
      await writeSchedule(next);
      return next;
    },

    async openReviewSession(): Promise<ReviewSessionId> {
      const id = parseAnyId(crypto.randomUUID()) as ReviewSessionId;
      const written = await db
        .prepare(
          `INSERT INTO review_sessions (user_id, id, last_log_id)
           VALUES (?, ?, NULL)
           ON CONFLICT(user_id) DO UPDATE SET id = excluded.id, last_log_id = NULL`,
        )
        .bind(userId, id)
        .run();
      if ((written.meta?.changes ?? 0) < 1) {
        throw new Error("Review session did not persist");
      }
      return id;
    },

    // shortcut: one request at a time per user is the tested case. Concurrent answers on the same session can both append.
    async answerReviewItem(id: string, answer: ReviewAnswer): Promise<{ item: ReviewItem; log: ReviewLog } | null> {
      const session = await requireActiveSession(answer.sessionId);
      const item = await readItem(id);
      if (!item) {
        return null;
      }
      if (item.trashed || item.status !== "learning") {
        throw new ConflictError("Review item is not active");
      }
      const library = await readLibrary();
      if (!library) {
        return null;
      }
      const nowMs = now();
      const today = todayTaipei(nowMs);
      const scheduled =
        answer.result === "forgot" ? scheduleForgot(library.ladder, today) : scheduleRemember(item.intervalDays, library.ladder, today);
      const next = scheduled.status === "mastered" ? masteredFrom(item, scheduled.intervalDays) : learningFrom(item, scheduled.intervalDays, scheduled.dueOn);
      const shared = {
        id: parseAnyId(crypto.randomUUID()) as ReviewLogId,
        itemId: item.id,
        subjectId: item.subjectId,
        createdAt: nowMs,
        taipeiOn: today,
        intervalBefore: item.intervalDays,
        intervalAfter: scheduled.intervalDays,
        statusBefore: item.status,
        dueBefore: item.dueOn,
        dueAfter: scheduled.dueOn,
        sessionId: session.id,
      };
      const log: ReviewLog =
        answer.result === "forgot"
          ? { ...shared, result: "forgot", causeKey: answer.causeKey }
          : { ...shared, result: "remember", causeKey: null };
      await db.batch([
        db
          .prepare(
            `INSERT INTO review_logs (
               user_id, id, item_id, subject_id, created_at, taipei_on, result,
               interval_before, interval_after, status_before, due_before, due_after, cause_key, session_id
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            userId,
            log.id,
            log.itemId,
            log.subjectId,
            log.createdAt,
            log.taipeiOn,
            log.result,
            log.intervalBefore,
            log.intervalAfter,
            log.statusBefore,
            log.dueBefore,
            log.dueAfter,
            log.causeKey,
            log.sessionId,
          ),
        db
          .prepare("UPDATE review_items SET interval_days = ?, due_on = ?, status = ? WHERE user_id = ? AND id = ?")
          .bind(next.intervalDays, next.dueOn, next.status, userId, next.id),
        db.prepare("UPDATE review_sessions SET last_log_id = ? WHERE user_id = ? AND id = ?").bind(log.id, userId, session.id),
      ]);
      return { item: next, log };
    },

    async listReviewLogs(): Promise<ReviewLog[]> {
      return listLogs();
    },

    async undoReview(sessionId: ReviewSessionId, logId: ReviewLogId): Promise<ReviewItem> {
      const session = await requireActiveSession(sessionId);
      if (session.lastLogId !== logId) {
        throw new ConflictError("Review undo is not the last answer");
      }
      const log = await readLog(logId);
      if (!log) {
        throw new ConflictError("Review undo is not the last answer");
      }
      const item = await readItem(log.itemId);
      if (!item || item.trashed) {
        throw new ConflictError("Review item is not active");
      }
      const next =
        log.statusBefore === "mastered" ? masteredFrom(item, log.intervalBefore) : learningFrom(item, log.intervalBefore, log.dueBefore);
      await db.batch([
        db
          .prepare("UPDATE review_items SET interval_days = ?, due_on = ?, status = ? WHERE user_id = ? AND id = ?")
          .bind(next.intervalDays, next.dueOn, next.status, userId, next.id),
        db.prepare("DELETE FROM review_logs WHERE user_id = ? AND id = ?").bind(userId, log.id),
        db.prepare("UPDATE review_sessions SET last_log_id = NULL WHERE user_id = ? AND id = ?").bind(userId, session.id),
      ]);
      return next;
    },

    async reviewSummary(): Promise<ReviewSummary | null> {
      const library = await readLibrary();
      if (!library) {
        return null;
      }
      return summarize(await listItems(), await listLogs(), todayTaipei(now()));
    },

    async reviewQueue(): Promise<ReviewQueue | null> {
      const library = await readLibrary();
      if (!library) {
        return null;
      }
      const today = todayTaipei(now());
      return takeQueue(await listItems(), today, library.dailyCap, await listLogs());
    },

    async reviewDue(): Promise<ReviewItem[] | null> {
      const library = await readLibrary();
      if (!library) {
        return null;
      }
      return dueItems(await listItems(), todayTaipei(now()));
    },

    async listSubjects(): Promise<{
      subjects: { id: string; name: string; colorSeq: number; color: string | null; itemCount: number }[];
      uncategorizedCount: number;
    }> {
      const listed = await db
        .prepare(
          `SELECT id, name, color_seq, color,
                  (SELECT COUNT(*) FROM review_items
                   WHERE review_items.user_id = review_subjects.user_id
                     AND review_items.subject_id = review_subjects.id) AS item_count
           FROM review_subjects
           WHERE user_id = ?
           ORDER BY color_seq ASC, created_at ASC, id ASC`,
        )
        .bind(userId)
        .all<Row>();
      const bare = await db
        .prepare(
          `SELECT COUNT(*) AS n FROM review_items
           WHERE user_id = ?
             AND (
               subject_id IS NULL
               OR NOT EXISTS (
                 SELECT 1 FROM review_subjects AS owned
                 WHERE owned.user_id = review_items.user_id AND owned.id = review_items.subject_id
               )
             )`,
        )
        .bind(userId)
        .first<Row>();
      return {
        subjects: listed.results.map((row) => ({
          id: parseAnyId(row.id),
          name: asText(row.name),
          colorSeq: asInt(row.color_seq),
          color: row.color === null ? null : asText(row.color),
          itemCount: asInt(row.item_count),
        })),
        uncategorizedCount: asInt(bare?.n ?? 0),
      };
    },

    async getSubject(id: string): Promise<{ id: string; name: string; colorSeq: number; color: string | null; itemCount: number } | null> {
      const listed = await this.listSubjects();
      return listed.subjects.find((item) => item.id === parseAnyId(id)) ?? null;
    },

    async createSubject(input: { name: string; nameKey: string }): Promise<{ id: string; name: string; colorSeq: number; color: string | null; itemCount: number }> {
      const id = parseAnyId(crypto.randomUUID());
      try {
        const written = await db.batch([
          db.prepare("UPDATE users SET created_at = created_at WHERE id = ?").bind(userId),
          db
            .prepare(
              `INSERT INTO review_subjects (user_id, id, name, name_key, color_seq, color, created_at)
               SELECT ?, ?, ?, ?, next_subject_color_seq, NULL, ?
               FROM users WHERE id = ?`,
            )
            .bind(userId, id, input.name, input.nameKey, now(), userId),
          db.prepare("UPDATE users SET next_subject_color_seq = next_subject_color_seq + 1 WHERE id = ?").bind(userId),
        ]);
        if ((written[1]?.meta?.changes ?? 0) < 1) {
          throw new Error("Subject did not persist");
        }
      } catch (error) {
        if (taken(error)) {
          throw new ConflictError("Subject name is taken");
        }
        throw error;
      }
      const stored = await this.getSubject(id);
      if (!stored) {
        throw new Error("Subject did not persist");
      }
      return stored;
    },

    async patchSubject(
      id: string,
      patch: { name?: { name: string; nameKey: string }; color?: string | null },
    ): Promise<{ id: string; name: string; colorSeq: number; color: string | null; itemCount: number } | null> {
      const subjectId = parseAnyId(id);
      const current = await this.getSubject(subjectId);
      if (!current) {
        return null;
      }
      if (patch.name === undefined && patch.color === undefined) {
        return current;
      }
      const name = patch.name?.name ?? current.name;
      const nameKey = patch.name?.nameKey;
      const color = patch.color === undefined ? current.color : patch.color;
      try {
        await db.batch([
          db.prepare("UPDATE users SET created_at = created_at WHERE id = ?").bind(userId),
          nameKey === undefined
            ? db
                .prepare("UPDATE review_subjects SET color = ? WHERE user_id = ? AND id = ?")
                .bind(color, userId, subjectId)
            : db
                .prepare("UPDATE review_subjects SET name = ?, name_key = ?, color = ? WHERE user_id = ? AND id = ?")
                .bind(name, nameKey, color, userId, subjectId),
        ]);
      } catch (error) {
        if (taken(error)) {
          throw new ConflictError("Subject name is taken");
        }
        throw error;
      }
      return this.getSubject(subjectId);
    },

    async deleteSubject(id: string, moveToNone: boolean): Promise<{ movedCount: number } | { itemCount: number } | null> {
      const subjectId = parseAnyId(id);
      const current = await this.getSubject(subjectId);
      if (!current) {
        return null;
      }
      if (!moveToNone) {
        const removed = await db
          .prepare(
            `DELETE FROM review_subjects
             WHERE user_id = ? AND id = ?
               AND NOT EXISTS (
                 SELECT 1 FROM review_items WHERE user_id = ? AND subject_id = ?
               )`,
          )
          .bind(userId, subjectId, userId, subjectId)
          .run();
        if ((removed.meta?.changes ?? 0) > 0) {
          return { movedCount: 0 };
        }
        const still = await this.getSubject(subjectId);
        if (!still) {
          return null;
        }
        return { itemCount: still.itemCount };
      }
      const written = await db.batch([
        db.prepare("UPDATE users SET created_at = created_at WHERE id = ?").bind(userId),
        db.prepare("UPDATE review_items SET subject_id = NULL WHERE user_id = ? AND subject_id = ?").bind(userId, subjectId),
        db.prepare("DELETE FROM review_subjects WHERE user_id = ? AND id = ?").bind(userId, subjectId),
      ]);
      if ((written[2]?.meta?.changes ?? 0) < 1) {
        return null;
      }
      return { movedCount: written[1]?.meta?.changes ?? 0 };
    },

    async getGoal(): Promise<{ name: string; on: string } | null> {
      const row = await db.prepare("SELECT goal_name, goal_on FROM users WHERE id = ?").bind(userId).first<Row>();
      if (!row || row.goal_name === null || row.goal_on === null) {
        return null;
      }
      return { name: asText(row.goal_name), on: asText(row.goal_on) };
    },

    async putGoal(goal: { kind: "unset" } | { kind: "set"; name: string; on: string }): Promise<{ name: string; on: string } | null> {
      if (goal.kind === "unset") {
        await db.prepare("UPDATE users SET goal_name = NULL, goal_on = NULL WHERE id = ?").bind(userId).run();
        return null;
      }
      await db.prepare("UPDATE users SET goal_name = ?, goal_on = ? WHERE id = ?").bind(goal.name, goal.on, userId).run();
      return { name: goal.name, on: goal.on };
    },
  };
}

export function forUser(db: D1Database, userId: UserId, objects: ObjectStore, now: () => number = Date.now): UserData {
  async function readStatus(moduleId: ModuleId): Promise<ModuleStatus> {
    const row = await db
      .prepare("SELECT status FROM user_modules WHERE user_id = ? AND module_id = ?")
      .bind(userId, moduleId)
      .first<Row>();
    if (!row) {
      return "absent";
    }
    return asStatus(row.status);
  }

  function records(moduleId: ModuleId): ModuleRecords {
    async function readOne(recordId: string): Promise<StoredRecord | null> {
      const row = await db
        .prepare(
          `SELECT id, body_json, updated_at
           FROM module_records
           WHERE user_id = ? AND module_id = ? AND id = ?`,
        )
        .bind(userId, moduleId, recordId)
        .first<Row>();
      return row ? mapRecord(row) : null;
    }

    return {
      async list(query) {
        const page = resolvePage(query);
        let after = "";
        if (page.cursor !== null) {
          after = parseRowId(page.cursor);
        }
        const result = await db
          .prepare(
            `SELECT id, body_json, updated_at
             FROM module_records
             WHERE user_id = ? AND module_id = ? AND id > ?
             ORDER BY id ASC
             LIMIT ?`,
          )
          .bind(userId, moduleId, after, page.pageSize + 1)
          .all<Row>();
        return slicePage(result.results.map(mapRecord), page.pageSize, (row) => encodeCursor(row.id));
      },

      async get(recordId) {
        return readOne(parseRowId(recordId));
      },

      async put(recordId, body) {
        const id = parseRowId(recordId);
        const bodyJson = storedJson(body);
        const updatedAt = Date.now();
        const written = await db
          .prepare(
            `INSERT INTO module_records (user_id, module_id, id, schema_version, body_json, updated_at)
             SELECT ?, ?, ?, schema_version, ?, ?
             FROM user_modules
             WHERE user_id = ? AND module_id = ? AND status = 'enabled'
             ON CONFLICT (user_id, module_id, id) DO UPDATE SET
               body_json = excluded.body_json,
               updated_at = excluded.updated_at,
               schema_version = excluded.schema_version`,
          )
          .bind(userId, moduleId, id, bodyJson, updatedAt, userId, moduleId)
          .run();
        if ((written.meta?.changes ?? 0) > 0) {
          const stored = await readOne(id);
          if (!stored) {
            throw new Error("Record write did not persist");
          }
          return stored;
        }
        if ((await readStatus(moduleId)) !== "enabled") {
          throw new ModuleDisabledError();
        }
        const stored = await readOne(id);
        if (stored && JSON.stringify(stored.body) === bodyJson) {
          return stored;
        }
        throw new Error("Record write did not persist");
      },

      async remove(recordId) {
        const id = parseRowId(recordId);
        const removed = await db
          .prepare(
            `DELETE FROM module_records
             WHERE user_id = ? AND module_id = ? AND id = ?
             AND EXISTS (
               SELECT 1 FROM user_modules
               WHERE user_modules.user_id = module_records.user_id
                 AND user_modules.module_id = module_records.module_id
                 AND user_modules.status = 'enabled'
             )`,
          )
          .bind(userId, moduleId, id)
          .run();
        if ((removed.meta?.changes ?? 0) > 0) {
          return true;
        }
        if ((await readStatus(moduleId)) !== "enabled") {
          throw new ModuleDisabledError();
        }
        return false;
      },
    };
  }

  async function listById<T>(
    sql: string,
    binds: unknown[],
    query: ListQuery | undefined,
    map: (row: Row) => T,
    cursorOf: (row: T) => string,
  ): Promise<CursorPage<T>> {
    const page = resolvePage(query);
    let after = "";
    if (page.cursor !== null) {
      after = parseRowId(page.cursor);
    }
    const result = await db
      .prepare(sql)
      .bind(...binds, after, page.pageSize + 1)
      .all<Row>();
    return slicePage(result.results.map(map), page.pageSize, cursorOf);
  }

  function positionCursor(position: number, id: string): string {
    return encodeCursor(`${position}\n${id}`);
  }

  function positionStart(query: ListQuery | undefined): { pageSize: number; position: number; id: string } {
    const page = resolvePage(query);
    if (page.cursor === null) {
      return { pageSize: page.pageSize, position: -1, id: "" };
    }
    const splitAt = page.cursor.indexOf("\n");
    if (splitAt <= 0) {
      throw validation("Invalid cursor");
    }
    const positionText = page.cursor.slice(0, splitAt);
    const id = page.cursor.slice(splitAt + 1);
    if (!/^[0-9]+$/.test(positionText)) {
      throw validation("Invalid cursor");
    }
    return { pageSize: page.pageSize, position: Number(positionText), id: parseRowId(id) };
  }

  async function preference(): Promise<AccentPreference> {
    const row = await db.prepare("SELECT accent FROM users WHERE id = ?").bind(userId).first<Row>();
    if (!row) {
      throw new Error("User is missing");
    }
    return { accent: asAccent(row.accent) };
  }

  async function setAccent(accent: AccentHex | null): Promise<AccentPreference> {
    const written = await db.prepare("UPDATE users SET accent = ? WHERE id = ?").bind(accent, userId).run();
    if ((written.meta?.changes ?? 0) > 0) {
      return { accent };
    }
    const stored = await preference();
    if (stored.accent !== accent) {
      throw new Error("Accent write did not persist");
    }
    return stored;
  }

  return {
    moduleState: readStatus,
    preference,
    setAccent,

    async enable(moduleId, version) {
      const current = await readStatus(moduleId);
      const next = moduleTransition(current, "enable");
      if (next === current) {
        return current;
      }
      if (enableWritesInstalledFirst(current)) {
        await db.batch([
          db
            .prepare(
              `INSERT INTO user_modules (user_id, module_id, status, schema_version)
               VALUES (?, ?, 'installed', ?)
               ON CONFLICT (user_id, module_id) DO NOTHING`,
            )
            .bind(userId, moduleId, version),
          db
            .prepare(
              `UPDATE user_modules SET status = 'enabled'
               WHERE user_id = ? AND module_id = ?`,
            )
            .bind(userId, moduleId),
        ]);
        return next;
      }
      await db
        .prepare(
          `UPDATE user_modules SET status = 'enabled'
           WHERE user_id = ? AND module_id = ?`,
        )
        .bind(userId, moduleId)
        .run();
      return next;
    },

    async disable(moduleId) {
      const current = await readStatus(moduleId);
      const next = moduleTransition(current, "disable");
      if (next === current) {
        return current;
      }
      await db
        .prepare(
          `UPDATE user_modules SET status = 'disabled'
           WHERE user_id = ? AND module_id = ?`,
        )
        .bind(userId, moduleId)
        .run();
      return next;
    },

    records,

    async listPages(query) {
      const start = positionStart(query);
      const result = await db
        .prepare(
          `SELECT id, parent_id, position
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL
             AND (position > ? OR (position = ? AND id > ?))
           ORDER BY position ASC, id ASC
           LIMIT ?`,
        )
        .bind(userId, start.position, start.position, start.id, start.pageSize + 1)
        .all<Row>();
      return slicePage(
        result.results.map((row) => ({
          id: asText(row.id),
          parentId: row.parent_id === null ? null : asText(row.parent_id),
          position: asInt(row.position),
        })),
        start.pageSize,
        (row) => positionCursor(row.position, row.id),
      );
    },

    async listBlocks(pageId, query) {
      const id = parseRowId(pageId);
      const start = positionStart(query);
      const result = await db
        .prepare(
          `SELECT id, page_id, position, type, content_json
           FROM blocks
           WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL
             AND (position > ? OR (position = ? AND id > ?))
           ORDER BY position ASC, id ASC
           LIMIT ?`,
        )
        .bind(userId, id, start.position, start.position, start.id, start.pageSize + 1)
        .all<Row>();
      return slicePage(
        result.results.map((row) => ({
          id: asText(row.id),
          pageId: asText(row.page_id),
          position: asInt(row.position),
          type: asText(row.type),
          content: parseJson(row.content_json),
        })),
        start.pageSize,
        (row) => positionCursor(row.position, row.id),
      );
    },

    async listPageBlocks(pageId, query) {
      const id = parseRowId(pageId);
      const page = await db
        .prepare("SELECT id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
        .bind(userId, id)
        .first<Row>();
      if (!page) {
        return null;
      }
      const start = blockStart(query);
      const result = await db
        .prepare(
          `SELECT id, parent_block_id, sort_key, type, content_json, version, updated_at
           FROM blocks
           WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL
             AND (
               COALESCE(parent_block_id, '') > ?
               OR (
                 COALESCE(parent_block_id, '') = ?
                 AND (sort_key > ? OR (sort_key = ? AND id > ?))
               )
             )
           ORDER BY COALESCE(parent_block_id, ''), sort_key, id
           LIMIT ?`,
        )
        .bind(
          userId,
          id,
          start.parentId,
          start.parentId,
          start.sortKey,
          start.sortKey,
          start.id,
          start.pageSize + 1,
        )
        .all<Row>();
      return slicePage(result.results.map(mapPageBlock), start.pageSize, (row) =>
        blockCursor(row.parentBlockId, row.sortKey, row.id),
      );
    },

    async applyBlockDiff(pageId, diff) {
      const id = parseRowId(pageId);
      const page = await db
        .prepare("SELECT id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
        .bind(userId, id)
        .first<Row>();
      if (!page) {
        return null;
      }
      const stored = await db
        .prepare(
          `SELECT id, parent_block_id, version, type, content_json, deleted_at
           FROM blocks
           WHERE user_id = ? AND page_id = ?`,
        )
        .bind(userId, id)
        .all<Row>();
      const storedById = new Map(stored.results.map((row) => [asText(row.id), row]));
      const existing = stored.results.map((row) => ({
        id: asText(row.id),
        parentBlockId: row.parent_block_id === null ? null : asText(row.parent_block_id),
        type: asText(row.type),
        version: asInt(row.version),
        deleted: row.deleted_at !== null && row.deleted_at !== undefined,
      }));
      const opIds = [...diff.upserts.map((item) => item.id), ...diff.deletes.map((item) => item.id)];
      const foreign = new Set<string>();
      if (opIds.length > 0) {
        const placeholders = opIds.map(() => "?").join(", ");
        const others = await db
          .prepare(
            `SELECT id FROM blocks
             WHERE id IN (${placeholders}) AND NOT (user_id = ? AND page_id = ?)`,
          )
          .bind(...opIds, userId, id)
          .all<Row>();
        for (const row of others.results) {
          foreign.add(asText(row.id));
        }
      }
      const plan = planBlockDiff(existing, foreign, diff);
      if (!plan) {
        return null;
      }
      await assertFileReferences(db, userId, id, plan.upserts);
      await assertDatabaseBlocks(db, userId, id, plan.upserts);
      const timestamp = now();
      // A 0-row write still counts as batch success. This statement throws so D1 rolls the batch back.
      // Row trash is optional: an empty database changes 0 rows and must not trip this guard.
      const rollback = () =>
        db.prepare(
          `INSERT INTO blocks (user_id, id, page_id, position, type, content_json)
           SELECT NULL, NULL, NULL, NULL, NULL, NULL
           WHERE changes() = 0`,
        );
      const statements: D1PreparedStatement[] = [];
      for (const item of plan.deletes) {
        const stored = storedById.get(item.id);
        const databaseId = stored ? linkedDatabaseId(asText(stored.type), asText(stored.content_json)) : null;
        if (databaseId) {
          statements.push(...trashRowsForBlock(db, userId, databaseId, item.id, timestamp));
        }
        statements.push(
          db
            .prepare(
              `UPDATE blocks
               SET deleted_at = ?, trashed_root = ?, version = version + 1
               WHERE user_id = ? AND page_id = ? AND id = ? AND version = ? AND deleted_at IS NULL`,
            )
            .bind(timestamp, item.trashedRoot, userId, id, item.id, item.baseVersion),
          rollback(),
          searchUpsert(db, userId, "block", item.id, id, ""),
        );
      }
      for (const item of plan.upserts) {
        if (item.restore) {
          if (item.type === "databaseBlock" && typeof item.props.databaseId === "string") {
            statements.push(...(await restoreRowStatements(db, userId, item.id, timestamp)));
          }
          statements.push(
            db
              .prepare(
                `UPDATE blocks
                 SET parent_block_id = ?, sort_key = ?, position = 0, type = ?, content_json = ?,
                     updated_at = ?, version = version + 1, deleted_at = NULL, trashed_root = NULL
                 WHERE user_id = ? AND page_id = ? AND id = ? AND version = ? AND deleted_at IS NOT NULL`,
              )
              .bind(
                item.parentBlockId,
                item.sortKey,
                item.type,
                item.contentJson,
                timestamp,
                userId,
                id,
                item.id,
                item.previousVersion,
              ),
            rollback(),
            searchUpsert(db, userId, "block", item.id, id, extractBlockText(item.content)),
            ...replaceBlockLinkStatements(db, userId, id, item.id, item.contentJson),
          );
          continue;
        }
        if (item.previousVersion === null) {
          statements.push(
            db
              .prepare(
                // Primary key is (user_id, id). This keeps another user's row with the same id from committing.
                `INSERT INTO blocks (
                   user_id, id, page_id, parent_block_id, sort_key, position, type, content_json, updated_at, version
                 )
                 SELECT ?, ?, ?, ?, ?, 0, ?, ?, ?, 1
                 WHERE NOT EXISTS (SELECT 1 FROM blocks WHERE id = ?)`,
              )
              .bind(
                userId,
                item.id,
                id,
                item.parentBlockId,
                item.sortKey,
                item.type,
                item.contentJson,
                timestamp,
                item.id,
              ),
            rollback(),
            searchUpsert(db, userId, "block", item.id, id, extractBlockText(item.content)),
            ...replaceBlockLinkStatements(db, userId, id, item.id, item.contentJson),
          );
          continue;
        }
        statements.push(
          db
            .prepare(
              `UPDATE blocks
               SET parent_block_id = ?, sort_key = ?, position = 0, type = ?, content_json = ?,
                   updated_at = ?, version = version + 1
               WHERE user_id = ? AND page_id = ? AND id = ? AND version = ?`,
            )
            .bind(
              item.parentBlockId,
              item.sortKey,
              item.type,
              item.contentJson,
              timestamp,
              userId,
              id,
              item.id,
              item.previousVersion,
            ),
          rollback(),
          searchUpsert(db, userId, "block", item.id, id, extractBlockText(item.content)),
          ...replaceBlockLinkStatements(db, userId, id, item.id, item.contentJson),
        );
      }
      await db.batch(statements);
      const updatedAt = new Date(timestamp).toISOString();
      return plan.upserts.map((item) => ({
        id: item.id,
        parentBlockId: item.parentBlockId,
        sortKey: item.sortKey,
        type: item.type,
        props: item.props,
        content: item.content,
        version: item.version,
        updatedAt,
      }));
    },

    listDatabases(query) {
      return listById(
        `SELECT id FROM databases
         WHERE user_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
        [userId],
        query,
        (row): DatabaseRow => ({ id: asText(row.id) }),
        (row) => encodeCursor(row.id),
      );
    },

    listDatabaseViews(databaseId, query) {
      const id = parseRowId(databaseId);
      return listById(
        `SELECT id, database_id, type, config_json
         FROM database_views
         WHERE user_id = ? AND database_id = ? AND id > ?
         ORDER BY id ASC
         LIMIT ?`,
        [userId, id],
        query,
        (row): DatabaseViewRow => ({
          id: asText(row.id),
          databaseId: asText(row.database_id),
          type: asText(row.type),
          config: parseJson(row.config_json),
        }),
        (row) => encodeCursor(row.id),
      );
    },

    ...pageMethods(db, userId, objects, now),
    ...databaseMethods(db, userId, objects, now),
    ...reviewMethods(db, userId, now),

    reserveFile(input: FileCreate): Promise<FileUploadSlot | null> {
      return reserveFile(db, userId, objects, now, input);
    },

    fileSlot(id: string): Promise<FileSlot | null> {
      return fileSlot(db, userId, now, id);
    },

    markFileReady(id: string, contentType: string): Promise<FileMeta | null> {
      return markFileReady(db, userId, now, id, contentType);
    },

    getFile(id: string): Promise<FileMeta | null> {
      return getFile(db, userId, id);
    },

    listFiles(query) {
      return listFiles(db, userId, query);
    },

    removeFile(id: string): Promise<boolean> {
      return removeFile(db, userId, objects, id);
    },

    getFileTextState(id: string): Promise<FileTextState | null> {
      return getFileTextState(db, userId, id);
    },

    saveFileText(id: string, command: FileTextCommand) {
      return saveFileText(db, userId, now, id, command);
    },

    expirePendingFile(id: string): Promise<boolean> {
      return expirePendingFile(db, userId, objects, id);
    },

    search(query: SearchQuery): Promise<SearchHit[]> {
      return searchFiles(db, userId, query);
    },

    workspaceFiles(): Promise<WorkspaceFile[]> {
      return workspaceFiles(db, userId, objects);
    },
  };
}

async function assertFileReferences(
  db: D1Database,
  userId: UserId,
  pageId: string,
  upserts: readonly PlannedUpsert[],
): Promise<void> {
  const linked = upserts.filter((item) => isFileBlockType(item.type));
  if (linked.length === 0) {
    return;
  }
  const marks = linked.map(() => "?").join(", ");
  const existing = await db
    .prepare(
      `SELECT id, type, content_json FROM blocks
       WHERE user_id = ? AND page_id = ? AND id IN (${marks})`,
    )
    .bind(userId, pageId, ...linked.map((item) => item.id))
    .all<Row>();
  const previous = new Map<string, { fileId: string; type: string; contentType: string }>();
  for (const row of existing.results) {
    const stored = readBlockContent(JSON.parse(asText(row.content_json)));
    if (typeof stored.props.fileId === "string") {
      previous.set(asText(row.id), {
        fileId: stored.props.fileId,
        type: asText(row.type),
        contentType: typeof stored.props.contentType === "string" ? stored.props.contentType : "",
      });
    }
  }
  for (const item of linked) {
    const fileId = typeof item.props.fileId === "string" ? item.props.fileId : "";
    const claimed = typeof item.props.contentType === "string" ? item.props.contentType : "";
    const prev = previous.get(item.id);
    const file = await db
      .prepare("SELECT content_type, status FROM files WHERE user_id = ? AND id = ?")
      .bind(userId, fileId)
      .first<Row>();
    if (prev && prev.fileId === fileId && prev.type === item.type && !file) {
      if (claimed !== prev.contentType) {
        throw new ValidationError("File reference is not allowed");
      }
      continue;
    }
    if (!file || file.status !== "ready" || claimed !== asText(file.content_type) || !fileReferenceAllowed(item.type, asText(file.content_type))) {
      throw new ValidationError("File reference is not allowed");
    }
  }
}

function linkedDatabaseId(type: string, contentJson: string): string | null {
  if (type !== "databaseBlock") {
    return null;
  }
  try {
    const stored = readBlockContent(JSON.parse(contentJson));
    return typeof stored.props.databaseId === "string" ? stored.props.databaseId : null;
  } catch {
    return null;
  }
}

async function assertDatabaseBlocks(
  db: D1Database,
  userId: UserId,
  pageId: string,
  upserts: readonly PlannedUpsert[],
): Promise<void> {
  const linked = upserts.filter((item) => item.type === "databaseBlock");
  if (linked.length === 0) {
    return;
  }
  const marks = linked.map(() => "?").join(", ");
  const existing = await db
    .prepare(
      `SELECT id, content_json
       FROM blocks
       WHERE user_id = ? AND page_id = ? AND id IN (${marks})`,
    )
    .bind(userId, pageId, ...linked.map((item) => item.id))
    .all<Row>();
  const previous = new Map<string, string>();
  for (const row of existing.results) {
    const stored = readBlockContent(JSON.parse(asText(row.content_json)));
    if (typeof stored.props.databaseId === "string") {
      previous.set(asText(row.id), stored.props.databaseId);
    }
  }
  for (const item of linked) {
    const databaseId = typeof item.props.databaseId === "string" ? item.props.databaseId : "";
    if (previous.get(item.id) === databaseId) {
      continue;
    }
    const database = await db
      .prepare("SELECT placement, page_id FROM databases WHERE user_id = ? AND id = ?")
      .bind(userId, databaseId)
      .first<Row>();
    if (!database || database.placement !== "inline" || database.page_id !== pageId) {
      throw validation("Database block is not allowed");
    }
  }
}

async function reserveFile(
  db: D1Database,
  userId: UserId,
  objects: ObjectStore,
  now: () => number,
  input: FileCreate,
): Promise<FileUploadSlot | null> {
  if (input.pageId !== null) {
    const page = await db
      .prepare("SELECT id FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
      .bind(userId, input.pageId)
      .first<Row>();
    if (!page) {
      return null;
    }
  }
  const id = crypto.randomUUID();
  const timestamp = now();
  const expiresAt = timestamp + PENDING_FILE_MS;
  const expired = await db
    .prepare(
      `SELECT r2_key FROM files
       WHERE user_id = ? AND status = 'pending' AND (expires_at IS NULL OR expires_at < ?)`,
    )
    .bind(userId, timestamp)
    .all<Row>();
  // The user-row write takes the reserved lock before SUM, so two reservations cannot both pass.
  const results = await db.batch([
    db.prepare("UPDATE users SET created_at = created_at WHERE id = ?").bind(userId),
    db
      .prepare(
        `DELETE FROM files
         WHERE user_id = ? AND status = 'pending' AND (expires_at IS NULL OR expires_at < ?)`,
      )
      .bind(userId, timestamp),
    db
      .prepare(
        `INSERT INTO files (
           user_id, id, byte_count, content_type, r2_key, status, name, page_id, created_at, updated_at, expires_at
         )
         SELECT ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?
         WHERE (
           SELECT COALESCE(SUM(byte_count), 0) FROM files
           WHERE user_id = ?
             AND (status = 'ready' OR (status = 'pending' AND expires_at IS NOT NULL AND expires_at >= ?))
         ) + ? <= ?`,
      )
      .bind(
        userId,
        id,
        input.byteCount,
        input.contentType,
        fileObjectKey(userId, id),
        input.name,
        input.pageId,
        timestamp,
        timestamp,
        expiresAt,
        userId,
        timestamp,
        input.byteCount,
        MAX_USER_FILE_BYTES,
      ),
  ]);
  const expiredKeys = expired.results.map((row) => asText(row.r2_key));
  if (expiredKeys.length > 0) {
    const keyMarks = expiredKeys.map(() => "?").join(", ");
    const still = await db
      .prepare(`SELECT r2_key FROM files WHERE user_id = ? AND r2_key IN (${keyMarks})`)
      .bind(userId, ...expiredKeys)
      .all<Row>();
    const live = new Set(still.results.map((row) => asText(row.r2_key)));
    for (const key of expiredKeys) {
      if (!live.has(key)) {
        await objects.delete(key);
      }
    }
  }
  if ((results[2]?.meta?.changes ?? 0) < 1) {
    throw new ValidationError("Storage quota exceeded");
  }
  return { id, byteCount: input.byteCount, expiresAt };
}

async function loadFile(db: D1Database, userId: UserId, id: string): Promise<Row | null> {
  return db
    .prepare(
      `SELECT id, name, content_type, byte_count, page_id, status, created_at, updated_at, expires_at, r2_key
       FROM files WHERE user_id = ? AND id = ?`,
    )
    .bind(userId, id)
    .first<Row>();
}

async function fileSlot(db: D1Database, userId: UserId, now: () => number, id: string): Promise<FileSlot | null> {
  const row = await loadFile(db, userId, id);
  if (!row) {
    return null;
  }
  const file = fileMeta(row);
  const expiresAt = row.expires_at === null || row.expires_at === undefined ? null : asInt(row.expires_at);
  if (file.status === "ready") {
    return { state: "ready", byteCount: file.byteCount, contentType: file.contentType, expiresAt, file };
  }
  if (expiresAt === null || expiresAt < now()) {
    return { state: "expired", byteCount: file.byteCount, contentType: file.contentType, expiresAt, file };
  }
  return { state: "pending", byteCount: file.byteCount, contentType: file.contentType, expiresAt, file };
}

async function markFileReady(
  db: D1Database,
  userId: UserId,
  now: () => number,
  id: string,
  contentType: string,
): Promise<FileMeta | null> {
  const timestamp = now();
  const updated = await db
    .prepare(
      `UPDATE files
       SET status = 'ready', content_type = ?, updated_at = ?, expires_at = NULL
       WHERE user_id = ? AND id = ? AND status = 'pending'
         AND expires_at IS NOT NULL AND expires_at >= ?
       RETURNING id, name, content_type, byte_count, page_id, status, created_at, updated_at`,
    )
    .bind(contentType, timestamp, userId, id, timestamp)
    .all<Row>();
  const row = updated.results[0];
  if (!row) {
    return null;
  }
  const file = fileMeta(row);
  const live = file.pageId === null
    ? true
    : Boolean(
        await db
          .prepare("SELECT 1 AS hit FROM pages WHERE user_id = ? AND id = ? AND deleted_at IS NULL")
          .bind(userId, file.pageId)
          .first<Row>(),
      );
  const statements = [];
  if (live && file.name !== "") {
    statements.push(searchUpsert(db, userId, "file", file.id, file.pageId, file.name));
  }
  if (file.contentType === "application/pdf") {
    statements.push(
      db
        .prepare(
          `INSERT OR IGNORE INTO file_text (user_id, file_id, state, char_count, updated_at)
           VALUES (?, ?, 'pending', 0, ?)`,
        )
        .bind(userId, file.id, timestamp),
    );
  }
  if (statements.length > 0) {
    await db.batch(statements);
  }
  return file;
}

async function getFileTextState(db: D1Database, userId: UserId, id: string): Promise<FileTextState | null> {
  const row = await loadFile(db, userId, id);
  if (!row) {
    return null;
  }
  const file = fileMeta(row);
  if (file.status !== "ready") {
    return null;
  }
  if (file.contentType !== "application/pdf") {
    return "none";
  }
  const text = await db
    .prepare("SELECT state FROM file_text WHERE user_id = ? AND file_id = ?")
    .bind(userId, id)
    .first<Row>();
  if (!text) {
    return "none";
  }
  const state = asText(text.state);
  if (state === "pending" || state === "done" || state === "scanned" || state === "failed") {
    return state;
  }
  return "none";
}

async function saveFileText(
  db: D1Database,
  userId: UserId,
  now: () => number,
  id: string,
  command: FileTextCommand,
): Promise<Exclude<FileTextState, "none" | "pending"> | "missing" | "not-pdf"> {
  const row = await loadFile(db, userId, id);
  if (!row) {
    return "missing";
  }
  const file = fileMeta(row);
  if (file.status !== "ready") {
    return "missing";
  }
  if (file.contentType !== "application/pdf") {
    return "not-pdf";
  }
  const state = command.kind === "text" ? "done" : command.kind;
  const body = command.kind === "text" ? command.text : "";
  const charCount = command.kind === "text" ? Array.from(body).length : 0;
  const searchText = state === "done" ? (file.name === "" ? body : `${file.name}\n${body}`) : file.name;
  const statements = [
    db
      .prepare(
        `INSERT INTO file_text (user_id, file_id, state, char_count, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT (user_id, file_id) DO UPDATE SET
           state = excluded.state,
           char_count = excluded.char_count,
           updated_at = excluded.updated_at`,
      )
      .bind(userId, id, state, charCount, now()),
  ];
  if (searchText === "") {
    statements.push(db.prepare("DELETE FROM search_docs WHERE user_id = ? AND kind = 'file' AND doc_id = ?").bind(userId, id));
  } else {
    statements.push(searchUpsert(db, userId, "file", file.id, file.pageId, searchText));
  }
  await db.batch(statements);
  return state;
}

async function getFile(db: D1Database, userId: UserId, id: string): Promise<FileMeta | null> {
  const row = await loadFile(db, userId, id);
  return row ? fileMeta(row) : null;
}

async function listFiles(db: D1Database, userId: UserId, query: ListQuery | undefined): Promise<CursorPage<FileMeta>> {
  const page = resolvePage(query);
  let createdAt = -1;
  let cursorId = "";
  if (page.cursor !== null) {
    const parts = page.cursor.split("\n");
    if (parts.length !== 2) {
      throw validation("Invalid cursor");
    }
    const [created, id] = parts;
    if (created === undefined || id === undefined || !/^[0-9]+$/.test(created) || !ROW_ID_PATTERN.test(id)) {
      throw validation("Invalid cursor");
    }
    createdAt = Number(created);
    cursorId = id;
  }
  const result = await db
    .prepare(
      `SELECT id, name, content_type, byte_count, page_id, status, created_at, updated_at
       FROM files
       WHERE user_id = ? AND status = 'ready'
         AND (COALESCE(created_at, 0) > ? OR (COALESCE(created_at, 0) = ? AND id > ?))
       ORDER BY COALESCE(created_at, 0), id
       LIMIT ?`,
    )
    .bind(userId, createdAt, createdAt, cursorId, page.pageSize + 1)
    .all<Row>();
  return slicePage(result.results.map(fileMeta), page.pageSize, (file) =>
    encodeCursor(`${Date.parse(file.createdAt)}\n${file.id}`),
  );
}

async function removeFile(db: D1Database, userId: UserId, objects: ObjectStore, id: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT r2_key FROM files WHERE user_id = ? AND id = ?")
    .bind(userId, id)
    .first<Row>();
  if (!row) {
    return false;
  }
  const result = await db.batch([
    db.prepare(
      `WITH ${fileReferences} DELETE FROM files WHERE user_id = ? AND id = ?
       AND NOT EXISTS (SELECT 1 FROM file_refs WHERE user_id = ? AND file_id = ?) RETURNING id`,
    ).bind(userId, id, userId, id),
    db.prepare("DELETE FROM search_docs WHERE user_id = ? AND kind = 'file' AND doc_id = ? AND NOT EXISTS (SELECT 1 FROM files WHERE user_id = ? AND id = ?)").bind(userId, id, userId, id),
    db.prepare("DELETE FROM file_text WHERE user_id = ? AND file_id = ? AND NOT EXISTS (SELECT 1 FROM files WHERE user_id = ? AND id = ?)").bind(userId, id, userId, id),
  ]);
  if (!result[0]?.results.length) throw new ConflictError("Attachment is referenced");
  await objects.delete(asText(row.r2_key));
  return true;
}

async function expirePendingFile(db: D1Database, userId: UserId, objects: ObjectStore, id: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT r2_key FROM files WHERE user_id = ? AND id = ? AND status = 'pending'")
    .bind(userId, id)
    .first<Row>();
  if (!row) {
    return false;
  }
  const removed = await db
    .prepare("DELETE FROM files WHERE user_id = ? AND id = ? AND status = 'pending'")
    .bind(userId, id)
    .run();
  if ((removed.meta?.changes ?? 0) < 1) {
    return false;
  }
  await objects.delete(asText(row.r2_key));
  return true;
}

async function searchFiles(db: D1Database, userId: UserId, query: SearchQuery): Promise<SearchHit[]> {
  const title = `CASE WHEN d.kind = 'block' THEN COALESCE((
    SELECT p.title FROM pages p WHERE p.user_id = d.user_id AND p.id = d.page_id
  ), '') ELSE d.text END`;
  const sql = query.mode === "match"
    ? `SELECT d.kind, d.doc_id, d.page_id, d.text, ${title} AS title
       FROM search_fts
       JOIN search_docs d ON d.rowid = search_fts.rowid
       WHERE search_fts MATCH ? AND d.user_id = ? AND ${LIVE_SEARCH}
       ORDER BY d.kind, d.doc_id
       LIMIT ?`
    : `SELECT d.kind, d.doc_id, d.page_id, d.text, ${title} AS title
       FROM search_docs d
       WHERE d.user_id = ? AND d.text LIKE ? ESCAPE '\\' AND ${LIVE_SEARCH}
       ORDER BY d.kind, d.doc_id
       LIMIT ?`;
  const result = query.mode === "match"
    ? await db.prepare(sql).bind(query.pattern, userId, MAX_SEARCH_RESULTS).all<Row>()
    : await db.prepare(sql).bind(userId, query.pattern, MAX_SEARCH_RESULTS).all<Row>();
  return searchHits(result.results, query.needle);
}

async function workspaceFiles(db: D1Database, userId: UserId, objects: ObjectStore): Promise<WorkspaceFile[]> {
  const result = await db
    .prepare("SELECT id, byte_count, status, r2_key FROM files WHERE user_id = ? ORDER BY id")
    .bind(userId)
    .all<Row>();
  const files: WorkspaceFile[] = [];
  for (const row of result.results) {
    const object = await objects.get(asText(row.r2_key));
    if (object) {
      await object.body.cancel();
    }
    files.push({
      id: asText(row.id),
      byteCount: asInt(row.byte_count),
      status: asText(row.status),
      objectPresent: object !== null,
    });
  }
  return files;
}
