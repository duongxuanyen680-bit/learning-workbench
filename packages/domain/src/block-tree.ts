import { sortKeyBetween } from "./sort-key";

declare const crypto: { randomUUID(): string };

/** 还没写进页面的内容块，父子关系用嵌套表示。 */
export type BlockTree = {
  type: string;
  props: Record<string, unknown>;
  content: unknown;
  children: BlockTree[];
};

/** 页面里的内容块，父子关系和顺序用 parentBlockId 与 sortKey 表示。 */
export type PlacedBlock = {
  id: string;
  parentBlockId: string | null;
  sortKey: string;
  type: string;
  props: Record<string, unknown>;
  content: unknown;
};

/** 给每一块分配编号和位置，父块在子块前面。after 是同级里排在它们前面的那一块的 sortKey。 */
export function placeBlocks(roots: readonly BlockTree[], after: string | null = null): PlacedBlock[] {
  const placed: PlacedBlock[] = [];
  const place = (siblings: readonly BlockTree[], parentBlockId: string | null, previous: string | null): void => {
    let sortKey = previous;
    for (const { type, props, content, children } of siblings) {
      const id = crypto.randomUUID();
      sortKey = sortKeyBetween(sortKey, null);
      placed.push({ id, parentBlockId, sortKey, type, props, content });
      place(children, id, null);
    }
  };
  place(roots, null, after);
  return placed;
}

type Ordered = { id: string; sortKey: string };

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

/** 同级内容块的先后。sortKey 相同时按编号排，保证每次结果一致。 */
export function compareSiblings(left: Ordered, right: Ordered): number {
  return compareText(left.sortKey, right.sortKey) || compareText(left.id, right.id);
}

/** 按父块取出排好序的子块，null 取顶层。 */
export function siblingsOf<T extends Ordered & { parentBlockId: string | null }>(blocks: readonly T[]): (parentBlockId: string | null) => T[] {
  const groups = new Map<string | null, T[]>();
  for (const block of [...blocks].sort(compareSiblings)) {
    const group = groups.get(block.parentBlockId);
    if (group) group.push(block);
    else groups.set(block.parentBlockId, [block]);
  }
  return (parentBlockId) => groups.get(parentBlockId) ?? [];
}
