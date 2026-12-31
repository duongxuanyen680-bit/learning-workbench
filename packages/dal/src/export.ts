import {
  REFUSALS,
  ROW_ID_PATTERN,
  ValidationError,
  CSV_EXPORT_NOTE,
  zipSafeSegment,
  fileObjectKey,
  type UserId,
  type WorkspaceExportPart,
  type UserData,
} from "@workbench/domain";
import { databaseCsv } from "./database-csv";
import { pageMarkdown } from "./markdown";
import { asInt, asText, asTextOrNull, type Row } from "./rows";

/** 一个压缩包最多放多少个条目（含导出说明），以及附件总共多大。 */
const MAX_EXPORT_ENTRIES = 200;
const MAX_EXPORT_FILE_BYTES = 20 * 1024 * 1024;

function exportEntryId(value: string): string {
  if (!ROW_ID_PATTERN.test(value)) {
    throw new Error("Export entry missing");
  }
  return value;
}

export function exportMethods(db: D1Database, userId: UserId, now: () => number) {
  return {
    // Counts finish before page, csv, or file bodies so a rejected export never reads R2.
    async exportWorkspace(includeFiles: boolean): Promise<WorkspaceExportPart[]> {
      const pageCount = await db
        .prepare(
          `SELECT COUNT(*) AS n
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL AND is_template = 0 AND database_id IS NULL`,
        )
        .bind(userId)
        .first<Row>();
      const databaseCount = await db
        .prepare(
          `SELECT COUNT(*) AS n
           FROM databases
           JOIN pages AS host
             ON host.user_id = databases.user_id
            AND host.id = databases.page_id
            AND host.deleted_at IS NULL
            AND host.is_template = 0
           WHERE databases.user_id = ?
             AND databases.placement IN ('page', 'inline')`,
        )
        .bind(userId)
        .first<Row>();
      const fileCount = includeFiles
        ? await db
            .prepare(
              `SELECT COUNT(*) AS n, COALESCE(SUM(byte_count), 0) AS bytes
               FROM files
               WHERE user_id = ? AND status = 'ready'`,
            )
            .bind(userId)
            .first<Row>()
        : null;
      const pagesN = asInt(pageCount?.n);
      const databasesN = asInt(databaseCount?.n);
      const filesN = includeFiles ? asInt(fileCount?.n) : 0;
      const fileBytes = includeFiles ? asInt(fileCount?.bytes) : 0;
      if (pagesN + databasesN + filesN + 1 > MAX_EXPORT_ENTRIES || fileBytes > MAX_EXPORT_FILE_BYTES) {
        throw new ValidationError(REFUSALS.exportTooLarge);
      }

      const pageRows = await db
        .prepare(
          `SELECT id
           FROM pages
           WHERE user_id = ? AND deleted_at IS NULL AND is_template = 0 AND database_id IS NULL
           ORDER BY id ASC`,
        )
        .bind(userId)
        .all<Row>();
      const databaseRows = await db
        .prepare(
          `SELECT databases.id AS id
           FROM databases
           JOIN pages AS host
             ON host.user_id = databases.user_id
            AND host.id = databases.page_id
            AND host.deleted_at IS NULL
            AND host.is_template = 0
           WHERE databases.user_id = ?
             AND databases.placement IN ('page', 'inline')
           ORDER BY databases.id ASC`,
        )
        .bind(userId)
        .all<Row>();
      const fileRows = includeFiles
        ? await db
            .prepare(
              `SELECT id, name
               FROM files
               WHERE user_id = ? AND status = 'ready'
               ORDER BY id ASC`,
            )
            .bind(userId)
            .all<Row>()
        : { results: [] as Row[] };
      if (pageRows.results.length + databaseRows.results.length + fileRows.results.length + 1 > MAX_EXPORT_ENTRIES) {
        throw new ValidationError(REFUSALS.exportTooLarge);
      }

      const parts: WorkspaceExportPart[] = [{ name: "导出说明.txt", text: CSV_EXPORT_NOTE }];
      for (const row of pageRows.results) {
        const id = exportEntryId(asText(row.id));
        const markdown = await pageMarkdown(db, userId, id);
        if (!markdown) {
          throw new Error("Export entry missing");
        }
        parts.push({ name: `pages/${id}.md`, text: markdown.markdown });
      }
      for (const row of databaseRows.results) {
        const id = exportEntryId(asText(row.id));
        const csv = await databaseCsv(db, userId, now, id);
        if (!csv) {
          throw new Error("Export entry missing");
        }
        parts.push({ name: `databases/${id}.csv`, text: csv.csv });
      }
      for (const row of fileRows.results) {
        const id = exportEntryId(asText(row.id));
        const storedName = asTextOrNull(row.name) ?? "";
        parts.push({ name: `files/${id}/${zipSafeSegment(storedName)}`, r2Key: fileObjectKey(userId, id) });
      }
      return parts;
    },
  } satisfies Partial<UserData>;
}
