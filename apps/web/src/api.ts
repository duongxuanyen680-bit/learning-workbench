import { ValidationError, parseAccent, type LivePage, type TrashPage } from "@workbench/domain";

export type ModuleView = {
  id: string;
  title: string;
  enabled: boolean;
};

function readModules(value: unknown): ModuleView[] {
  if (typeof value !== "object" || value === null || !("modules" in value) || !Array.isArray(value.modules)) {
    throw new Error("modules");
  }
  return value.modules.map((item) => {
    if (typeof item !== "object" || item === null) {
      throw new Error("module");
    }
    if (!("id" in item) || typeof item.id !== "string" || item.id === "") {
      throw new Error("module id");
    }
    if (!("title" in item) || typeof item.title !== "string" || item.title === "") {
      throw new Error("module title");
    }
    if (!("status" in item) || typeof item.status !== "string") {
      throw new Error("module status");
    }
    return { id: item.id, title: item.title, enabled: item.status === "enabled" };
  });
}

export async function loadModules(): Promise<ModuleView[]> {
  const response = await fetch("/api/modules");
  if (!response.ok) {
    throw new Error("load");
  }
  return readModules(await response.json());
}

function readAccent(value: unknown): string | null {
  if (typeof value !== "object" || value === null || !("accent" in value)) {
    throw new Error("accent");
  }
  if (value.accent === null) {
    return null;
  }
  try {
    return parseAccent(value.accent);
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new Error("accent");
    }
    throw error;
  }
}

export async function loadAccent(): Promise<string | null> {
  const response = await fetch("/api/preferences");
  if (!response.ok) {
    throw new Error("load accent");
  }
  return readAccent(await response.json());
}

export async function clearAccent(): Promise<null> {
  const response = await fetch("/api/preferences", { method: "DELETE" });
  if (!response.ok) {
    throw new Error("save accent");
  }
  const saved = readAccent(await response.json());
  if (saved !== null) {
    throw new Error("save accent");
  }
  return saved;
}

export async function saveAccent(accent: string): Promise<string> {
  const response = await fetch("/api/preferences", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ accent }),
  });
  if (!response.ok) {
    throw new Error("save accent");
  }
  const saved = readAccent(await response.json());
  if (saved === null) {
    throw new Error("save accent");
  }
  return saved;
}

export async function setModuleEnabled(id: string, enabled: boolean): Promise<boolean> {
  const action = enabled ? "enable" : "disable";
  const response = await fetch(`/api/modules/${encodeURIComponent(id)}/${action}`, { method: "POST" });
  if (!response.ok) {
    throw new Error("save");
  }
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || !("status" in body) || typeof body.status !== "string") {
    throw new Error("save");
  }
  return body.status === "enabled";
}

function readString(record: Record<string, unknown>, key: string): string {
  const value = record[key];
  if (typeof value !== "string") {
    throw new Error(key);
  }
  return value;
}

function readLivePage(value: unknown): LivePage {
  if (typeof value !== "object" || value === null) {
    throw new Error("page");
  }
  const record = value as Record<string, unknown>;
  const parentId = record.parentId;
  const icon = record.icon;
  if (parentId !== null && typeof parentId !== "string") {
    throw new Error("parentId");
  }
  if (icon !== null && typeof icon !== "string") {
    throw new Error("icon");
  }
  if (typeof record.isFavorite !== "boolean" || typeof record.version !== "number") {
    throw new Error("page");
  }
  return {
    id: readString(record, "id"),
    parentId,
    title: readString(record, "title"),
    icon,
    isFavorite: record.isFavorite,
    createdAt: readString(record, "createdAt"),
    updatedAt: readString(record, "updatedAt"),
    version: record.version,
  };
}

function readTrashPage(value: unknown): TrashPage {
  if (typeof value !== "object" || value === null) {
    throw new Error("trash");
  }
  const record = value as Record<string, unknown>;
  const parentId = record.parentId;
  const icon = record.icon;
  if (parentId !== null && typeof parentId !== "string") {
    throw new Error("parentId");
  }
  if (icon !== null && typeof icon !== "string") {
    throw new Error("icon");
  }
  return {
    id: readString(record, "id"),
    parentId,
    title: readString(record, "title"),
    icon,
    deletedAt: readString(record, "deletedAt"),
  };
}

function readCursor(value: unknown): string | null {
  if (value === null) {
    return null;
  }
  if (typeof value !== "string" || value === "") {
    throw new Error("cursor");
  }
  return value;
}

async function readPageList(response: Response): Promise<{ pages: LivePage[]; nextCursor: string | null }> {
  if (!response.ok) {
    throw new Error("load");
  }
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || !("pages" in body) || !Array.isArray(body.pages)) {
    throw new Error("pages");
  }
  if (!("nextCursor" in body)) {
    throw new Error("cursor");
  }
  return { pages: body.pages.map(readLivePage), nextCursor: readCursor(body.nextCursor) };
}

async function loadEveryPage(path: string): Promise<LivePage[]> {
  const items: LivePage[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  // shortcut: stops after 2000 pages, raise the hop cap when one library can be larger
  for (let hop = 0; hop < 40; hop += 1) {
    const url = new URL(path, window.location.origin);
    url.searchParams.set("pageSize", "50");
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }
    const page = await readPageList(await fetch(`${url.pathname}${url.search}`));
    items.push(...page.pages);
    if (page.nextCursor === null || seen.has(page.nextCursor)) {
      return items;
    }
    seen.add(page.nextCursor);
    cursor = page.nextCursor;
  }
  return items;
}

export function loadAllPages(): Promise<LivePage[]> {
  return loadEveryPage("/api/pages");
}

export function loadAllFavorites(): Promise<LivePage[]> {
  return loadEveryPage("/api/favorites");
}

export async function loadAllTrash(): Promise<TrashPage[]> {
  const items: TrashPage[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let hop = 0; hop < 40; hop += 1) {
    const url = new URL("/api/trash", window.location.origin);
    url.searchParams.set("pageSize", "50");
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }
    const response = await fetch(`${url.pathname}${url.search}`);
    if (!response.ok) {
      throw new Error("load");
    }
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("pages" in body) || !Array.isArray(body.pages) || !("nextCursor" in body)) {
      throw new Error("trash");
    }
    items.push(...body.pages.map(readTrashPage));
    const next = readCursor(body.nextCursor);
    if (next === null || seen.has(next)) {
      return items;
    }
    seen.add(next);
    cursor = next;
  }
  return items;
}

async function sendPage(path: string, method: string, body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export async function createPage(parentId: string | null): Promise<LivePage> {
  const response = await sendPage("/api/pages", "POST", { title: "", icon: null, parentId });
  if (!response.ok) {
    throw new Error("create");
  }
  return readLivePage(await response.json());
}

export async function renamePage(id: string, title: string): Promise<LivePage> {
  const response = await sendPage(`/api/pages/${encodeURIComponent(id)}`, "PATCH", { title });
  if (!response.ok) {
    throw new Error("rename");
  }
  return readLivePage(await response.json());
}

export async function movePage(id: string, parentId: string | null, beforeId: string | null): Promise<"ok" | "cycle"> {
  const response = await sendPage(`/api/pages/${encodeURIComponent(id)}/move`, "POST", { parentId, beforeId });
  if (response.status === 409) {
    return "cycle";
  }
  if (!response.ok) {
    throw new Error("move");
  }
  return "ok";
}

export async function favoritePage(id: string, favorite: boolean): Promise<void> {
  const path = `/api/pages/${encodeURIComponent(id)}/favorite`;
  const response = favorite ? await sendPage(path, "POST", {}) : await sendPage(path, "DELETE");
  if (!response.ok) {
    throw new Error("favorite");
  }
}

export async function trashPage(id: string): Promise<void> {
  const response = await sendPage(`/api/pages/${encodeURIComponent(id)}`, "DELETE");
  if (!response.ok) {
    throw new Error("trash");
  }
}

export async function restorePage(id: string): Promise<void> {
  const response = await sendPage(`/api/trash/${encodeURIComponent(id)}/restore`, "POST");
  if (!response.ok) {
    throw new Error("restore");
  }
}

export async function purgePage(id: string): Promise<void> {
  const response = await sendPage(`/api/trash/${encodeURIComponent(id)}`, "DELETE");
  if (!response.ok) {
    throw new Error("purge");
  }
}

export type ServerBlock = {
  id: string;
  parentBlockId: string | null;
  sortKey: string;
  type: string;
  props: Record<string, unknown>;
  content: unknown;
  version: number;
  updatedAt: string;
};

export class BlockSaveError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = "BlockSaveError";
    this.status = status;
    this.code = code;
  }
}

function readServerBlock(value: unknown): ServerBlock {
  if (typeof value !== "object" || value === null) {
    throw new Error("block");
  }
  const record = value as Record<string, unknown>;
  const parentBlockId = record.parentBlockId;
  if (parentBlockId !== null && typeof parentBlockId !== "string") {
    throw new Error("parentBlockId");
  }
  if (typeof record.id !== "string" || typeof record.sortKey !== "string" || typeof record.type !== "string") {
    throw new Error("block");
  }
  if (typeof record.version !== "number" || !("content" in record)) {
    throw new Error("block");
  }
  if (typeof record.props !== "object" || record.props === null || Array.isArray(record.props)) {
    throw new Error("props");
  }
  return {
    id: record.id,
    parentBlockId,
    sortKey: record.sortKey,
    type: record.type,
    props: record.props as Record<string, unknown>,
    content: record.content,
    version: record.version,
    updatedAt: typeof record.updatedAt === "string" ? record.updatedAt : "",
  };
}

export async function loadPageBlocks(pageId: string): Promise<ServerBlock[]> {
  const items: ServerBlock[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  // shortcut: stops after 2000 blocks, raise the hop cap when one page can be larger
  for (let hop = 0; hop < 40; hop += 1) {
    const url = new URL(`/api/pages/${encodeURIComponent(pageId)}/blocks`, window.location.origin);
    url.searchParams.set("pageSize", "50");
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }
    const response = await fetch(`${url.pathname}${url.search}`);
    if (!response.ok) {
      throw new Error("load blocks");
    }
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("blocks" in body) || !Array.isArray(body.blocks) || !("nextCursor" in body)) {
      throw new Error("blocks");
    }
    items.push(...body.blocks.map(readServerBlock));
    const next = readCursor(body.nextCursor);
    if (next === null || seen.has(next)) {
      return items;
    }
    seen.add(next);
    cursor = next;
  }
  return items;
}

export async function putBlockDiff(
  pageId: string,
  diff: { upserts: unknown[]; deletes: unknown[] },
): Promise<ServerBlock[]> {
  let response: Response;
  try {
    response = await fetch(`/api/pages/${encodeURIComponent(pageId)}/blocks`, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(diff),
    });
  } catch (error) {
    throw new BlockSaveError(0, "NETWORK", error instanceof Error ? error.message : "network");
  }
  if (!response.ok) {
    let message = "";
    let code = "";
    try {
      const body: unknown = await response.json();
      if (typeof body === "object" && body !== null && "error" in body) {
        const detail = body.error;
        if (typeof detail === "object" && detail !== null) {
          if ("message" in detail && typeof detail.message === "string") {
            message = detail.message;
          }
          if ("code" in detail && typeof detail.code === "string") {
            code = detail.code;
          }
        }
      }
    } catch {
      message = "";
    }
    throw new BlockSaveError(response.status, code, message);
  }
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || !("blocks" in body) || !Array.isArray(body.blocks)) {
    throw new Error("blocks");
  }
  return body.blocks.map(readServerBlock);
}
