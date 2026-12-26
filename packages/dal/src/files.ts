import {
  MAX_SEARCH_RESULTS,
  MAX_USER_FILE_BYTES,
  PENDING_FILE_MS,
  ROW_ID_PATTERN,
  ValidationError,
  fileObjectKey,
  fileReferenceAllowed,
  isFileBlockType,
  readBlockContent,
  searchSnippet,
  type CursorPage,
  type FileCreate,
  type FileMeta,
  type FileSlot,
  type FileTextCommand,
  type FileTextState,
  type FileUploadSlot,
  type ListQuery,
  type ObjectStore,
  type PlannedUpsert,
  type SearchHit,
  type SearchQuery,
  type UserId,
  type WorkspaceFile,
} from "@workbench/domain";
import { searchUpsert } from "./page-shared";
import { asInt, asText, encodeCursor, resolvePage, slicePage, type Row } from "./sql";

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

export async function assertFileReferences(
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

export function linkedDatabaseId(type: string, contentJson: string): string | null {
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

export async function assertDatabaseBlocks(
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
      throw new ValidationError("Database block is not allowed");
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
      throw new ValidationError("Invalid cursor");
    }
    const [created, id] = parts;
    if (created === undefined || id === undefined || !/^[0-9]+$/.test(created) || !ROW_ID_PATTERN.test(id)) {
      throw new ValidationError("Invalid cursor");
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
  await db.batch([
    db.prepare("DELETE FROM search_docs WHERE user_id = ? AND kind = 'file' AND doc_id = ?").bind(userId, id),
    db.prepare("DELETE FROM file_text WHERE user_id = ? AND file_id = ?").bind(userId, id),
    db.prepare("DELETE FROM files WHERE user_id = ? AND id = ?").bind(userId, id),
  ]);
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


export function fileMethods(db: D1Database, userId: UserId, objects: ObjectStore, now: () => number) {
  return {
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

    listFiles(query: ListQuery | undefined) {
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
