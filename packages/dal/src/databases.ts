import {
  REFUSALS,
  displayFormula,
  isPropertyType,
  readPropertyConfig,
  readViewConfig,
  isViewType,
  ValidationError,
  viewJson,
  parseRowId,
  parseViewConfig,
  type UserId,
  type DatabaseProperty,
  type ViewConfig,
  type DatabaseDetail,
  type DatabaseCreate,
  type DatabaseCreated,
  type PageDatabaseLink,
  type ListQuery,
  type CursorPage,
  type UserData,
} from "@workbench/domain";
import { resolvePage, CURSOR_ID, pageOf, encodeCursor } from "./paging";
import { asText, parseJson, asInt, type Row } from "./rows";
import { rollbackGuard } from "./statements";

export async function visibleDatabase(db: D1Database, userId: UserId, id: string): Promise<{ id: string; pageId: string; placement: "page" | "inline" } | null> {
  const row = await db
    .prepare(
      `SELECT databases.id, databases.page_id, databases.placement
       FROM databases
       JOIN pages AS host
         ON host.user_id = databases.user_id
        AND host.id = databases.page_id
        AND host.deleted_at IS NULL
       WHERE databases.user_id = ? AND databases.id = ? AND databases.placement IN ('page', 'inline')`,
    )
    .bind(userId, id)
    .first<Row>();
  if (!row) {
    return null;
  }
  const placement = asText(row.placement);
  if (placement !== "page" && placement !== "inline") {
    return null;
  }
  return { id: asText(row.id), pageId: asText(row.page_id), placement };
}

export function showFormulas(properties: readonly DatabaseProperty[]): DatabaseProperty[] {
  const names = new Map(properties.map((property) => [property.id, property.name]));
  return properties.map((property) => {
    if (property.type !== "formula" || !property.formula) {
      return property;
    }
    return {
      ...property,
      formula: { source: displayFormula(property.formula.source, (id) => names.get(id) ?? null) },
    };
  });
}

export async function propertyRows(db: D1Database, userId: UserId, databaseId: string): Promise<DatabaseProperty[]> {
  const result = await db
    .prepare(
      `SELECT id, type, name, config_json
       FROM database_properties
       WHERE user_id = ? AND database_id = ?
       ORDER BY sort_key, id`,
    )
    .bind(userId, databaseId)
    .all<Row>();
  const properties: DatabaseProperty[] = [];
  for (const row of result.results) {
    const type = asText(row.type);
    if (!isPropertyType(type)) {
      continue;
    }
    let stored: unknown = null;
    try {
      stored = parseJson(row.config_json);
    } catch {
      stored = null;
    }
    const config = readPropertyConfig(type, stored);
    properties.push({
      id: asText(row.id),
      name: asText(row.name),
      type,
      options: config.options,
      relation: config.relation,
      rollup: config.rollup,
      formula: config.formula,
    });
  }
  return properties;
}

export async function storedView(
  db: D1Database,
  userId: UserId,
  databaseId: string,
  properties: readonly DatabaseProperty[],
): Promise<{ config: ViewConfig; type: ViewConfig["type"] }> {
  const row = await db
    .prepare(
      `SELECT config_json, type
       FROM database_views
       WHERE user_id = ? AND database_id = ?
       ORDER BY id
       LIMIT 1`,
    )
    .bind(userId, databaseId)
    .first<Row>();
  if (!row) {
    return { config: { filters: [], sorts: [] }, type: "table" };
  }
  let stored: unknown = null;
  try {
    stored = parseJson(row.config_json);
  } catch {
    stored = null;
  }
  const column = asText(row.type);
  return {
    config: readViewConfig(stored, properties),
    type: isViewType(column) ? column : "table",
  };
}

function hostPage(db: D1Database, userId: UserId, pageId: string) {
  return db
    .prepare(
      `SELECT
         EXISTS(
           SELECT 1 FROM blocks
           WHERE blocks.user_id = pages.user_id AND blocks.page_id = pages.id AND blocks.deleted_at IS NULL
         ) AS has_blocks,
         EXISTS(
           SELECT 1 FROM databases
           WHERE databases.user_id = pages.user_id AND databases.page_id = pages.id
         ) AS has_database
       FROM pages
       WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND database_id IS NULL`,
    )
    .bind(userId, pageId);
}

function pageHostBlocked(host: Row, placement: DatabaseCreate["placement"]): boolean {
  return placement === "page" && (asInt(host.has_blocks) === 1 || asInt(host.has_database) === 1);
}

export function databaseMethods(db: D1Database, userId: UserId, now: () => number) {
  return {
    async createDatabase(input: DatabaseCreate): Promise<DatabaseCreated | null> {
      const host = await hostPage(db, userId, input.pageId).first<Row>();
      if (!host) {
        return null;
      }
      if (pageHostBlocked(host, input.placement)) {
        throw new ValidationError(REFUSALS.pageNotEmpty);
      }
      const id = crypto.randomUUID();
      const viewId = crypto.randomUUID();
      try {
        // INSERT...SELECT repeats the host check. The page-placement unique index closes the race.
        await db.batch([
          db
            .prepare(
              `INSERT INTO databases (user_id, id, page_id, placement)
               SELECT ?, ?, ?, ?
               WHERE EXISTS (
                 SELECT 1 FROM pages
                 WHERE user_id = ? AND id = ? AND deleted_at IS NULL AND database_id IS NULL
               )
               AND (
                 ? = 'inline'
                 OR (
                   NOT EXISTS (SELECT 1 FROM blocks WHERE user_id = ? AND page_id = ? AND deleted_at IS NULL)
                   AND NOT EXISTS (SELECT 1 FROM databases WHERE user_id = ? AND page_id = ?)
                 )
               )`,
            )
            .bind(
              userId,
              id,
              input.pageId,
              input.placement,
              userId,
              input.pageId,
              input.placement,
              userId,
              input.pageId,
              userId,
              input.pageId,
            ),
          rollbackGuard(db),
          db
            .prepare(
              `INSERT INTO database_views (user_id, id, database_id, type, config_json)
               VALUES (?, ?, ?, 'table', ?)`,
            )
            .bind(userId, viewId, id, viewJson({ filters: [], sorts: [] })),
          rollbackGuard(db),
        ]);
      } catch (error) {
        const message = error instanceof Error ? error.message : "";
        if (!/constraint failed/i.test(message)) {
          throw error;
        }
        const again = await hostPage(db, userId, input.pageId).first<Row>();
        if (!again) {
          return null;
        }
        if (pageHostBlocked(again, input.placement)) {
          throw new ValidationError(REFUSALS.pageNotEmpty);
        }
        throw error;
      }
      return { id, pageId: input.pageId, placement: input.placement };
    },

    async getDatabase(id: string): Promise<DatabaseDetail | null> {
      const database = await visibleDatabase(db, userId, id);
      if (!database) {
        return null;
      }
      const properties = await propertyRows(db, userId, id);
      const view = await storedView(db, userId, id, properties);
      return {
        ...database,
        properties: showFormulas(properties),
        filters: view.config.filters,
        sorts: view.config.sorts,
        type: view.type ?? "table",
        groupPropertyId: view.config.groupPropertyId ?? null,
        coverPropertyId: view.config.coverPropertyId ?? null,
        datePropertyId: view.config.datePropertyId ?? null,
        filter: view.config.filter ?? null,
      };
    },

    async pageDatabaseLink(pageId: string): Promise<PageDatabaseLink | null> {
      const id = parseRowId(pageId);
      const row = await db
        .prepare(
          `SELECT pages.database_id AS row_database_id,
                  pages.parent_id AS host_page_id,
                  host_db.id AS page_database_id,
                  inline_db.id AS inline_database_id
           FROM pages
           LEFT JOIN databases AS host_db
             ON host_db.user_id = pages.user_id
            AND host_db.page_id = pages.id
            AND host_db.placement = 'page'
           LEFT JOIN databases AS inline_db
             ON inline_db.user_id = pages.user_id
            AND inline_db.page_id = pages.id
            AND inline_db.placement = 'inline'
           WHERE pages.user_id = ? AND pages.id = ? AND pages.deleted_at IS NULL`,
        )
        .bind(userId, id)
        .first<Row>();
      if (!row) {
        return null;
      }
      if (row.page_database_id !== null && row.page_database_id !== undefined) {
        return { role: "host", id: asText(row.page_database_id), pageId: id, placement: "page" };
      }
      if (row.row_database_id === null || row.row_database_id === undefined) {
        if (row.inline_database_id !== null && row.inline_database_id !== undefined) {
          return { role: "inline", id: asText(row.inline_database_id), pageId: id, placement: "inline" };
        }
        return null;
      }
      const databaseId = asText(row.row_database_id);
      if (row.host_page_id === null || row.host_page_id === undefined) {
        return null;
      }
      const hostPageId = asText(row.host_page_id);
      const owned = await db
        .prepare(
          `SELECT databases.id
           FROM databases
           JOIN pages AS host
             ON host.user_id = databases.user_id
            AND host.id = databases.page_id
            AND host.deleted_at IS NULL
           WHERE databases.user_id = ? AND databases.id = ? AND databases.page_id = ?
             AND databases.placement IN ('page', 'inline')`,
        )
        .bind(userId, databaseId, hostPageId)
        .first<Row>();
      if (!owned) {
        return null;
      }
      return { role: "row", databaseId, hostPageId };
    },

    async replaceDatabaseView(id: string, body: unknown): Promise<ViewConfig | null> {
      if (!(await visibleDatabase(db, userId, id))) {
        return null;
      }
      const config = parseViewConfig(body, await propertyRows(db, userId, id));
      const timestamp = now();
      const results = await db.batch([
        db
          .prepare(
            `UPDATE database_views
             SET config_json = ?, type = ?
             WHERE user_id = ? AND database_id = ?`,
          )
          .bind(viewJson(config), config.type ?? "table", userId, id),
        db
          .prepare(
            `UPDATE pages
             SET updated_at = ?, version = version + 1
             WHERE changes() > 0
               AND user_id = ? AND id = (
                 SELECT page_id FROM databases WHERE user_id = ? AND id = ?
               )`,
          )
          .bind(timestamp, userId, userId, id),
      ]);
      if ((results[0]?.meta?.changes ?? 0) === 0) {
        return null;
      }
      return config;
    },

    async listVisibleDatabases(query?: ListQuery): Promise<CursorPage<{ id: string; pageId: string; title: string }>> {
      const page = resolvePage(query, CURSOR_ID);
      const [after] = page.start ?? [""];
      const result = await db
        .prepare(
          `SELECT databases.id AS id, databases.page_id AS page_id, host.title AS title
           FROM databases
           JOIN pages AS host
             ON host.user_id = databases.user_id
            AND host.id = databases.page_id
            AND host.deleted_at IS NULL
            AND host.is_template = 0
           WHERE databases.user_id = ?
             AND databases.placement IN ('page', 'inline')
             AND databases.id > ?
           ORDER BY databases.id ASC
           LIMIT ?`,
        )
        .bind(userId, after, page.pageSize + 1)
        .all<Row>();
      return pageOf(
        result.results,
        page.pageSize,
        (row) => ({ id: asText(row.id), pageId: asText(row.page_id), title: asText(row.title) }),
        (row) => encodeCursor(asText(row.id)),
      );
    },
  } satisfies Partial<UserData>;
}
