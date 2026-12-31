import type { TrashBlock, TrashPage } from "@workbench/domain";
import { pagesOf, path, send } from "./http";
import { notifyPagesChanged } from "./pages";
import { listOf, nullable, optional, shape, text } from "./read";

type TrashItems = { pages: TrashPage[]; blocks?: TrashBlock[] };

const readTrash = shape<TrashItems>({
  pages: listOf(shape<TrashPage>({ id: text, parentId: nullable(text), title: text, icon: nullable(text), deletedAt: text })),
  blocks: optional(listOf(shape<TrashBlock>({ id: text, pageId: text, pageTitle: text, type: text, title: text, deletedAt: text }))),
});

export async function loadAllTrash(): Promise<{ pages: TrashPage[]; blocks: TrashBlock[] }> {
  const pages: TrashPage[] = [];
  const blocks = new Map<string, TrashBlock>();
  for await (const items of pagesOf("/api/trash", readTrash)) {
    pages.push(...items.pages);
    // 每一页结果都带着全部内容块。
    for (const block of items.blocks ?? []) blocks.set(block.id, block);
  }
  return { pages, blocks: [...blocks.values()] };
}

async function changeTrash(url: string, method: "POST" | "DELETE"): Promise<void> {
  await send(url, { method });
  notifyPagesChanged();
}

export function restorePage(id: string): Promise<void> {
  return changeTrash(path`/api/trash/${id}/restore`, "POST");
}

/** 仍被其他内容引用时，服务返回 409。 */
export function purgePage(id: string): Promise<void> {
  return changeTrash(path`/api/trash/${id}`, "DELETE");
}

export function restoreTrashBlock(id: string): Promise<void> {
  return changeTrash(path`/api/trash/blocks/${id}/restore`, "POST");
}

/** 仍被其他内容引用时，服务返回 409。 */
export function purgeTrashBlock(id: string): Promise<void> {
  return changeTrash(path`/api/trash/blocks/${id}`, "DELETE");
}
