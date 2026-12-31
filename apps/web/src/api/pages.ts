import type { Backlink, LivePage } from "@workbench/domain";
import { ApiError, load, orNull, pagesOf, path, send } from "./http";
import { count, flag, listOf, nullable, shape, text } from "./read";

const PAGES_EVENT = "workbench-pages";

/** 页面有增减或内容写入后调用，侧栏和列表据此刷新。 */
export function notifyPagesChanged(): void {
  window.dispatchEvent(new Event(PAGES_EVENT));
}

export function onPagesChanged(listener: () => void): () => void {
  window.addEventListener(PAGES_EVENT, listener);
  return () => window.removeEventListener(PAGES_EVENT, listener);
}

export const readLivePage = shape<LivePage>({
  id: text,
  parentId: nullable(text),
  title: text,
  icon: nullable(text),
  isFavorite: flag,
  createdAt: text,
  updatedAt: text,
  version: count,
});

const readPages = shape<{ pages: LivePage[] }>({ pages: listOf(readLivePage) });
const readBacklinks = shape<{ backlinks: Backlink[] }>({
  backlinks: listOf(shape<Backlink>({ pageId: text, title: text, snippet: text })),
});

async function loadEveryPage(url: string): Promise<LivePage[]> {
  const items: LivePage[] = [];
  for await (const { pages } of pagesOf(url, readPages)) items.push(...pages);
  return items;
}

export function loadAllPages(): Promise<LivePage[]> {
  return loadEveryPage("/api/pages");
}

export function loadAllFavorites(): Promise<LivePage[]> {
  return loadEveryPage("/api/favorites");
}

export function loadPage(id: string): Promise<LivePage | null> {
  return orNull(load(path`/api/pages/${id}`, readLivePage));
}

async function announce(request: Promise<LivePage>): Promise<LivePage> {
  const page = await request;
  notifyPagesChanged();
  return page;
}

/** 从模板新建时要带幂等键，连点只建一页。 */
export type PageTemplate = { templateId: string; idempotencyKey: string };

export function createPage(parentId: string | null, from?: PageTemplate): Promise<LivePage> {
  return announce(load("/api/pages", readLivePage, {
    method: "POST",
    json: { title: "", icon: null, parentId, templateId: from?.templateId },
    idempotencyKey: from?.idempotencyKey,
  }));
}

export function importPageMarkdown(markdown: string, parentId: string | null, idempotencyKey: string): Promise<LivePage> {
  return announce(load("/api/pages/import", readLivePage, { method: "POST", json: { markdown, parentId }, idempotencyKey }));
}

export function duplicatePage(id: string): Promise<LivePage> {
  return announce(load(path`/api/pages/${id}/duplicate`, readLivePage, { method: "POST" }));
}

export async function loadPageMarkdown(id: string): Promise<string> {
  return (await send(path`/api/pages/${id}/markdown`)).text();
}

export function updatePage(id: string, patch: { title?: string; icon?: string | null }): Promise<LivePage> {
  return load(path`/api/pages/${id}`, readLivePage, { method: "PATCH", json: patch });
}

/** 目标位置在自己的下级里时不移动，返回 "cycle"。 */
export async function movePage(id: string, parentId: string | null, beforeId: string | null): Promise<"ok" | "cycle"> {
  try {
    await send(path`/api/pages/${id}/move`, { method: "POST", json: { parentId, beforeId } });
    return "ok";
  } catch (error) {
    if (error instanceof ApiError && error.status === 409) return "cycle";
    throw error;
  }
}

export async function favoritePage(id: string, favorite: boolean): Promise<void> {
  await send(path`/api/pages/${id}/favorite`, favorite ? { method: "POST", json: {} } : { method: "DELETE" });
}

export async function trashPage(id: string): Promise<void> {
  await send(path`/api/pages/${id}`, { method: "DELETE" });
  notifyPagesChanged();
}

export async function listBacklinks(pageId: string): Promise<Backlink[]> {
  return (await load(path`/api/pages/${pageId}/backlinks`, readBacklinks)).backlinks;
}
