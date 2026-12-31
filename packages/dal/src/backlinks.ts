import { readBlockContent, type UserId, type ListQuery, type CursorPage, type Backlink, type UserData } from "@workbench/domain";
import { getPage } from "./pages";
import { resolvePage, CURSOR_TIME, CURSOR_ID, pageOf, encodeCursor } from "./paging";
import { asText, asTextOrNull, asInt, type Row } from "./rows";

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

export function backlinkMethods(db: D1Database, userId: UserId) {
  return {
    async listBacklinks(pageId: string, query?: ListQuery): Promise<CursorPage<Backlink> | null> {
      if (!(await getPage(db, userId, pageId))) {
        return null;
      }
      const page = resolvePage(query, CURSOR_TIME, CURSOR_ID);
      const [stamp, afterId] = page.start ?? ["0", ""];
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
          page.start === null ? null : 0,
          Number(stamp),
          Number(stamp),
          afterId,
          page.pageSize + 1,
        )
        .all<Row>();
      return pageOf(
        result.results,
        page.pageSize,
        (row) => ({
          pageId: asText(row.page_id),
          title: asText(row.title),
          snippet: blockSnippet(asTextOrNull(row.content_json) ?? ""),
        }),
        (row) => encodeCursor(asInt(row.updated_at), asText(row.page_id)),
      );
    },
  } satisfies Partial<UserData>;
}
