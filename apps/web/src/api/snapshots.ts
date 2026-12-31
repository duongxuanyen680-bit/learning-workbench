import type { SnapshotDetail, SnapshotHead, SnapshotSaved, SnapshotSource } from "@workbench/domain";
import { readBlock } from "./blocks";
import { load, nextCursor, path, send } from "./http";
import { notifyPagesChanged } from "./pages";
import { flag, listOf, nullable, oneOf, shape, text } from "./read";

type SnapshotPage = { snapshots: SnapshotHead[]; nextCursor: string | null };

const head = { id: text, createdAt: text, source: oneOf(["auto", "manual"]) };
const readList = shape<SnapshotPage>({ snapshots: listOf(shape<SnapshotHead>(head)), nextCursor });
const readSaved = shape<SnapshotSaved>({ ...head, saved: flag });
const readSnapshotDetail = shape<SnapshotDetail>({
  ...head, title: nullable(text), icon: nullable(text), blocks: listOf(readBlock), nextCursor,
});

export function listSnapshots(pageId: string, cursor?: string | null): Promise<SnapshotPage> {
  return load(path`/api/pages/${pageId}/snapshots`, readList, { query: { cursor } });
}

/** 内容和上一版相同时不新增，返回的 saved 为 false。 */
export async function createSnapshot(pageId: string, source: SnapshotSource): Promise<SnapshotSaved> {
  const saved = await load(path`/api/pages/${pageId}/snapshots`, readSaved, { method: "POST", json: { source } });
  notifyPagesChanged();
  return saved;
}

export function loadSnapshot(pageId: string, snapshotId: string, cursor?: string | null): Promise<SnapshotDetail> {
  return load(path`/api/pages/${pageId}/snapshots/${snapshotId}`, readSnapshotDetail, { query: { cursor } });
}

/** 历史版本里的数据库或附件已经对不上当前页面时，服务返回 409。 */
export async function restoreSnapshot(pageId: string, snapshotId: string): Promise<void> {
  await send(path`/api/pages/${pageId}/snapshots/${snapshotId}/restore`, { method: "POST", json: {} });
  notifyPagesChanged();
}
