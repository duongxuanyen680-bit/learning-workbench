import {
  PENDING_FILE_MS,
  REFUSALS,
  fileObjectKey,
  MAX_USER_FILE_BYTES,
  ValidationError,
  ConflictError,
  type FileMeta,
  type UserId,
  type ObjectStore,
  type FileCreate,
  type FileUploadSlot,
  type FileSlot,
  type FileTextState,
  type FileTextCommand,
  type UserData,
  type ListQuery,
  type CursorPage,
} from "@workbench/domain";
import { fileReferences } from "./file-references";
import { resolvePage, CURSOR_TIME, CURSOR_ID, pageOf, encodeCursor } from "./paging";
import { asInt, asText, asTextOrNull, type Row } from "./rows";
import { searchUpsert } from "./search";

function fileMeta(row: Row): FileMeta {
  const created = row.created_at === null || row.created_at === undefined ? 0 : asInt(row.created_at);
  const updated = row.updated_at === null || row.updated_at === undefined ? created : asInt(row.updated_at);
  const status = row.status === "pending" ? "pending" : "ready";
  return {
    id: asText(row.id),
    name: asTextOrNull(row.name) ?? "",
    contentType: asText(row.content_type),
    byteCount: asInt(row.byte_count),
    pageId: asTextOrNull(row.page_id),
    status,
    createdAt: new Date(created).toISOString(),
    updatedAt: new Date(updated).toISOString(),
  };
}

export function fileMethods(db: D1Database, userId: UserId, objects: ObjectStore, now: () => number) {
  return {
    async reserveFile(input: FileCreate): Promise<FileUploadSlot | null> {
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
        throw new ValidationError(REFUSALS.storageQuota);
      }
      return { id, byteCount: input.byteCount, expiresAt };
    },

    async fileSlot(id: string): Promise<FileSlot | null> {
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
    },

    async markFileReady(id: string, contentType: string): Promise<FileMeta | null> {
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
    },

    async getFile(id: string): Promise<FileMeta | null> {
      const row = await loadFile(db, userId, id);
      return row ? fileMeta(row) : null;
    },

    async listFiles(query: ListQuery | undefined): Promise<CursorPage<FileMeta>> {
      const page = resolvePage(query, CURSOR_TIME, CURSOR_ID);
      const [createdAt, afterId] = page.start ?? ["-1", ""];
      const result = await db
        .prepare(
          `SELECT id, name, content_type, byte_count, page_id, status, created_at, updated_at
           FROM files
           WHERE user_id = ? AND status = 'ready'
             AND (COALESCE(created_at, 0) > ? OR (COALESCE(created_at, 0) = ? AND id > ?))
           ORDER BY COALESCE(created_at, 0), id
           LIMIT ?`,
        )
        .bind(userId, Number(createdAt), Number(createdAt), afterId, page.pageSize + 1)
        .all<Row>();
      return pageOf(result.results, page.pageSize, fileMeta, (row) => encodeCursor(asInt(row.created_at ?? 0), asText(row.id)));
    },

    async removeFile(id: string): Promise<boolean> {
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
    },

    async getFileTextState(id: string): Promise<FileTextState | null> {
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
    },

    async saveFileText(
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
    },

    async expirePendingFile(id: string): Promise<boolean> {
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
    },
  } satisfies Partial<UserData>;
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
