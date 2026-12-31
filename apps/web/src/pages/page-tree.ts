import { DAY_MS, TRASH_RETENTION_MS, type LivePage } from "@workbench/domain";

export const INDENT = 16;

/** 移动会让页面落到自己下面时给用户看的话。 */
export const CYCLE = "不能把页面移到它自己或子页面下面";

export type PageIndex = {
  byId: Map<string, LivePage>;
  childrenOf: Map<string, string[]>;
  roots: string[];
};

type VisibleRow = {
  id: string;
  depth: number;
  parentId: string | null;
};

export function pageLabel(title: string): string {
  return title === "" ? "无标题" : title;
}

export function indexPages(pages: readonly LivePage[]): PageIndex {
  const byId = new Map<string, LivePage>();
  for (const page of pages) {
    byId.set(page.id, page);
  }
  const childrenOf = new Map<string, string[]>();
  const roots: string[] = [];
  for (const page of pages) {
    if (page.parentId === null || !byId.has(page.parentId)) {
      roots.push(page.id);
      continue;
    }
    const siblings = childrenOf.get(page.parentId);
    if (siblings) {
      siblings.push(page.id);
    } else {
      childrenOf.set(page.parentId, [page.id]);
    }
  }
  return { byId, childrenOf, roots };
}

export function isUnder(index: PageIndex, ancestorId: string, nodeId: string): boolean {
  const children = index.childrenOf.get(ancestorId) ?? [];
  for (const child of children) {
    if (child === nodeId || isUnder(index, child, nodeId)) {
      return true;
    }
  }
  return false;
}

export function visibleRows(index: PageIndex, collapsed: ReadonlySet<string>): VisibleRow[] {
  const rows: VisibleRow[] = [];
  const walk = (ids: readonly string[], depth: number, parentId: string | null) => {
    for (const id of ids) {
      rows.push({ id, depth, parentId });
      if (!collapsed.has(id)) {
        walk(index.childrenOf.get(id) ?? [], depth + 1, id);
      }
    }
  };
  walk(index.roots, 0, null);
  return rows;
}

export function ancestorPages(index: PageIndex, id: string): LivePage[] {
  const chain: LivePage[] = [];
  const seen = new Set<string>();
  let parentId = index.byId.get(id)?.parentId ?? null;
  while (parentId) {
    if (seen.has(parentId)) {
      break;
    }
    seen.add(parentId);
    const parent = index.byId.get(parentId);
    if (!parent) {
      break;
    }
    chain.push(parent);
    parentId = parent.parentId;
  }
  chain.reverse();
  return chain;
}

type MovePlan =
  | { ok: true; parentId: string | null; beforeId: string | null; changed: boolean }
  | { ok: false; reason: "cycle" | "missing" };

function arrayMove<T>(items: readonly T[], from: number, to: number): T[] {
  const next = items.slice();
  const [item] = next.splice(from, 1);
  if (item === undefined) {
    return next;
  }
  next.splice(to, 0, item);
  return next;
}

function nextSiblingId(
  rows: readonly VisibleRow[],
  fromIndex: number,
  parentId: string | null,
  activeId: string,
  index: PageIndex,
): string | null {
  for (let cursor = fromIndex; cursor < rows.length; cursor += 1) {
    const row = rows[cursor];
    if (!row || row.id === activeId || isUnder(index, activeId, row.id)) {
      continue;
    }
    if (row.parentId === parentId) {
      return row.id;
    }
    if (parentId !== null && !isUnder(index, parentId, row.id)) {
      return null;
    }
  }
  return null;
}

/** 同级里排在它后面的一页，它在最后时为 null。 */
export function siblingAfter(index: PageIndex, id: string): string | null {
  const page = index.byId.get(id);
  if (!page) {
    return null;
  }
  const siblings = page.parentId === null ? index.roots : (index.childrenOf.get(page.parentId) ?? []);
  const at = siblings.indexOf(id);
  if (at < 0) {
    return null;
  }
  return siblings[at + 1] ?? null;
}

export function planMove(
  index: PageIndex,
  rows: readonly VisibleRow[],
  activeId: string,
  overId: string,
  depthOffset: number,
): MovePlan {
  if (!index.byId.has(activeId) || !index.byId.has(overId)) {
    return { ok: false, reason: "missing" };
  }
  if (overId !== activeId && isUnder(index, activeId, overId)) {
    return { ok: false, reason: "cycle" };
  }
  const from = rows.findIndex((row) => row.id === activeId);
  const to = rows.findIndex((row) => row.id === overId);
  if (from < 0 || to < 0) {
    return { ok: false, reason: "missing" };
  }
  const moved = arrayMove(rows, from, to);
  const previous = moved[to - 1];
  const next = moved.slice(to + 1).find((row) => !isUnder(index, activeId, row.id));
  const active = moved[to];
  if (!active) {
    return { ok: false, reason: "missing" };
  }
  const maxDepth = previous ? previous.depth + 1 : 0;
  const minDepth = next ? next.depth : 0;
  let depth = active.depth + depthOffset;
  if (depth > maxDepth) {
    depth = maxDepth;
  }
  if (depth < minDepth) {
    depth = minDepth;
  }
  if (depth < 0) {
    depth = 0;
  }
  let parentId: string | null;
  if (depth === 0 || !previous) {
    parentId = null;
  } else if (depth === previous.depth) {
    parentId = previous.parentId;
  } else if (depth > previous.depth) {
    parentId = previous.id;
  } else {
    parentId = moved.slice(0, to).reverse().find((row) => row.depth === depth)?.parentId ?? null;
  }
  if (parentId === activeId || (parentId !== null && isUnder(index, activeId, parentId))) {
    return { ok: false, reason: "cycle" };
  }
  const beforeId = nextSiblingId(moved, to + 1, parentId, activeId, index);
  const current = index.byId.get(activeId);
  const changed = current?.parentId !== parentId || siblingAfter(index, activeId) !== beforeId;
  return { ok: true, parentId, beforeId, changed };
}

/** 在本地先把页面放到新位置。同级顺序就是数组里的先后。 */
export function placePage(pages: readonly LivePage[], id: string, parentId: string | null, beforeId: string | null): LivePage[] {
  const moved = pages.find((page) => page.id === id);
  if (!moved) {
    return [...pages];
  }
  const rest = pages.filter((page) => page.id !== id);
  const at = beforeId === null ? -1 : rest.findIndex((page) => page.id === beforeId);
  rest.splice(at < 0 ? rest.length : at, 0, { ...moved, parentId });
  return rest;
}

export function editedLabel(updatedAt: string, now: number): string {
  const then = Date.parse(updatedAt);
  if (!Number.isFinite(then)) {
    return "";
  }
  const delta = Math.max(0, now - then);
  const minute = 60_000;
  const hour = 60 * minute;
  const day = 24 * hour;
  const week = 7 * day;
  if (delta < minute) {
    return "刚刚";
  }
  if (delta < hour) {
    return `${Math.floor(delta / minute)} 分钟前`;
  }
  if (delta < day) {
    return `${Math.floor(delta / hour)} 小时前`;
  }
  if (delta < week) {
    return `${Math.floor(delta / day)} 天前`;
  }
  return `${Math.floor(delta / week)} 周前`;
}

export function taipeiMinute(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: "Asia/Taipei",
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
  }).formatToParts(date);
  const pick = (type: Intl.DateTimeFormatPartTypes) => parts.find((part) => part.type === type)?.value ?? "";
  const hour = pick("hour") === "24" ? "00" : pick("hour");
  return `${pick("year")}-${pick("month")}-${pick("day")} ${hour}:${pick("minute")}`;
}

export function deletedClock(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) {
    return "";
  }
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${date.getFullYear()}年${date.getMonth() + 1}月${date.getDate()}日 ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

export function remainingDays(deletedAt: string, now: number): number {
  const end = Date.parse(deletedAt) + TRASH_RETENTION_MS;
  if (!Number.isFinite(end)) {
    return 0;
  }
  const left = end - now;
  if (left <= 0) {
    return 0;
  }
  return Math.ceil(left / DAY_MS);
}
