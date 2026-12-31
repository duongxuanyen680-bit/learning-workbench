import {
  indexText,
  readBlockContent,
  extractBlockText,
  searchSnippet,
  MAX_SEARCH_RESULTS,
  type UserId,
  type SearchHit,
  type SearchQuery,
  type UserData,
} from "@workbench/domain";
import { asText, parseJson, asTextOrNull, type Row } from "./rows";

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

export function deleteSearchForPages(db: D1Database, userId: UserId, pageIds: readonly string[]): D1PreparedStatement | null {
  if (pageIds.length === 0) {
    return null;
  }
  const marks = pageIds.map(() => "?").join(", ");
  return db
    .prepare(`DELETE FROM search_docs WHERE user_id = ? AND page_id IN (${marks}) AND kind <> 'file'`)
    .bind(userId, ...pageIds);
}

export async function rebuildSearch(db: D1Database, userId: UserId, pageIds: readonly string[]): Promise<void> {
  if (pageIds.length === 0) {
    return;
  }
  const marks = pageIds.map(() => "?").join(", ");
  const pageRows = await db
    .prepare(
      `SELECT id, title FROM pages
       WHERE user_id = ? AND deleted_at IS NULL AND id IN (${marks})`,
    )
    .bind(userId, ...pageIds)
    .all<Row>();
  const blockRows = await db
    .prepare(
      `SELECT id, page_id, content_json FROM blocks
       WHERE user_id = ? AND deleted_at IS NULL AND page_id IN (${marks})`,
    )
    .bind(userId, ...pageIds)
    .all<Row>();
  const fileRows = await db
    .prepare(
      `SELECT id, page_id, name FROM files
       WHERE user_id = ? AND status = 'ready' AND name IS NOT NULL AND page_id IN (${marks})`,
    )
    .bind(userId, ...pageIds)
    .all<Row>();
  const keptText = new Map<string, string>();
  if (fileRows.results.length > 0) {
    const fileIds = fileRows.results.map((file) => asText(file.id));
    const idMarks = fileIds.map(() => "?").join(", ");
    const prior = await db
      .prepare(
        `SELECT d.doc_id AS doc_id, d.text AS text
         FROM search_docs d
         JOIN file_text t ON t.user_id = d.user_id AND t.file_id = d.doc_id
         WHERE d.user_id = ? AND d.kind = 'file' AND t.state = 'done' AND d.doc_id IN (${idMarks})`,
      )
      .bind(userId, ...fileIds)
      .all<Row>();
    for (const row of prior.results) {
      keptText.set(asText(row.doc_id), asText(row.text));
    }
  }
  const statements: D1PreparedStatement[] = [
    db.prepare(`DELETE FROM search_docs WHERE user_id = ? AND page_id IN (${marks})`).bind(userId, ...pageIds),
  ];
  for (const page of pageRows.results) {
    const title = asText(page.title);
    if (title !== "") {
      statements.push(searchUpsert(db, userId, "page", asText(page.id), asText(page.id), title));
    }
  }
  for (const block of blockRows.results) {
    const stored = readBlockContent(parseJson(block.content_json));
    const text = extractBlockText(stored.content);
    if (text !== "") {
      statements.push(searchUpsert(db, userId, "block", asText(block.id), asText(block.page_id), text));
    }
  }
  for (const file of fileRows.results) {
    const name = asText(file.name);
    const indexed = keptText.get(asText(file.id)) ?? name;
    if (indexed !== "") {
      statements.push(searchUpsert(db, userId, "file", asText(file.id), asText(file.page_id), indexed));
    }
  }
  await db.batch(statements);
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
      pageId: asTextOrNull(row.page_id),
      title: asText(row.title),
      snippet: searchSnippet(asText(row.text), needle),
    };
  });
}

export function searchMethods(db: D1Database, userId: UserId) {
  return {
    async search(query: SearchQuery): Promise<SearchHit[]> {
      // 索引里的文件文字是文件名加正文，标题只取文件名。
      const title = `CASE d.kind
        WHEN 'block' THEN COALESCE((SELECT p.title FROM pages p WHERE p.user_id = d.user_id AND p.id = d.page_id), '')
        WHEN 'file' THEN COALESCE((SELECT f.name FROM files f WHERE f.user_id = d.user_id AND f.id = d.doc_id), '')
        ELSE d.text END`;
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
    },
  } satisfies Partial<UserData>;
}
