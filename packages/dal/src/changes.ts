import type { ChangeRow, UserId, ListQuery, CursorPage, UserData } from "@workbench/domain";
import { resolvePage, CURSOR_TIME, CURSOR_ID, pageOf, encodeCursor } from "./paging";
import { asText, asIsoTime, asInt, type Row } from "./rows";

function changeRow(row: Row): ChangeRow {
  const kind = asText(row.kind);
  if (kind !== "block" && kind !== "file" && kind !== "page") {
    throw new Error("Unexpected change kind");
  }
  return { kind, id: asText(row.id), updatedAt: asIsoTime(row.updated_at), deleted: asInt(row.deleted) === 1 };
}

export function changeMethods(db: D1Database, userId: UserId) {
  return {
    async listChanges(since: number, query?: ListQuery): Promise<CursorPage<ChangeRow>> {
      const page = resolvePage(query, CURSOR_TIME, /^(block|file|page)$/, CURSOR_ID);
      const [time, afterKind, afterId] = page.start ?? ["0", "", ""];
      const updatedAt = Number(time);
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
          page.start === null ? null : 0,
          updatedAt,
          updatedAt,
          afterKind,
          updatedAt,
          afterKind,
          afterId,
          page.pageSize + 1,
        )
        .all<Row>();
      return pageOf(result.results, page.pageSize, changeRow, (row) =>
        encodeCursor(asInt(row.updated_at), asText(row.kind), asText(row.id)),
      );
    },
  } satisfies Partial<UserData>;
}
