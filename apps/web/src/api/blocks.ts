import type { PageBlock } from "@workbench/domain";
import { load, pagesOf, path } from "./http";
import { notifyPagesChanged } from "./pages";
import { count, listOf, nullable, present, record, shape, text } from "./read";

export const readBlock = shape<PageBlock>({
  id: text,
  parentBlockId: nullable(text),
  sortKey: text,
  type: text,
  props: record,
  content: present,
  version: count,
  updatedAt: text,
});

const readBlocks = shape<{ blocks: PageBlock[] }>({ blocks: listOf(readBlock) });

export async function loadPageBlocks(pageId: string): Promise<PageBlock[]> {
  const items: PageBlock[] = [];
  for await (const { blocks } of pagesOf(path`/api/pages/${pageId}/blocks`, readBlocks)) items.push(...blocks);
  return items;
}

/** 整批写入，任何一块失败都不会留下部分结果。返回写入后的内容块。 */
export async function putBlockDiff(pageId: string, diff: { upserts: unknown[]; deletes: unknown[] }): Promise<PageBlock[]> {
  const { blocks } = await load(path`/api/pages/${pageId}/blocks`, readBlocks, {
    method: "PUT",
    headers: { "x-workbench-atomic": "1" },
    json: diff,
  });
  notifyPagesChanged();
  return blocks;
}
