import type { ObjectStore, UserId } from "@workbench/domain";

/** 直接读表，供测试核对一个用户名下实际存了什么。 */
export async function rawWorkspace(db: D1Database, objects: ObjectStore, userId: UserId) {
  const rows = async <T>(sql: string): Promise<T[]> => (await db.prepare(sql).bind(userId).all<T>()).results;
  const pages = await rows("SELECT id, parent_id AS parentId, position FROM pages WHERE user_id = ? AND deleted_at IS NULL ORDER BY position, id");
  const blocks = await rows<{ content: string }>(
    `SELECT blocks.id, blocks.page_id AS pageId, blocks.position, blocks.type, blocks.content_json AS content
     FROM blocks JOIN pages ON pages.user_id = blocks.user_id AND pages.id = blocks.page_id AND pages.deleted_at IS NULL
     WHERE blocks.user_id = ? AND blocks.deleted_at IS NULL
     ORDER BY blocks.page_id, blocks.position, blocks.id`,
  );
  const databases = await rows("SELECT id FROM databases WHERE user_id = ? ORDER BY id");
  const views = await rows<{ config: string }>(
    "SELECT id, database_id AS databaseId, type, config_json AS config FROM database_views WHERE user_id = ? ORDER BY database_id, id",
  );
  const files = [];
  for (const { key, ...file } of await rows<{ key: string; id: string; byteCount: number; status: string }>(
    "SELECT id, byte_count AS byteCount, status, r2_key AS key FROM files WHERE user_id = ? ORDER BY id",
  )) {
    const object = await objects.get(key);
    await object?.body.cancel();
    files.push({ ...file, objectPresent: object !== null });
  }
  return {
    pages: { items: pages },
    blocks: blocks.map((block) => ({ ...block, content: JSON.parse(block.content) as unknown })),
    databases: { items: databases },
    views: views.map((view) => ({ ...view, config: JSON.parse(view.config) as unknown })),
    files,
  };
}
