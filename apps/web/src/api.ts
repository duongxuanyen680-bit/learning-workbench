import {
  ROLLUP_FNS,
  SUBJECT_COLOR_KEYS,
  ValidationError,
  isManualSwatch,
  isPropertyType,
  isViewType,
  parseAccent,
  swatchFor,
  type DatabaseCreated,
  type DatabaseDetail,
  type DatabaseProperty,
  type DatabaseQueryRow,
  type FilterGroup,
  type LivePage,
  type PageDatabaseLink,
  type Placement,
  type PropertyType,
  type PublicCell,
  type PublicOption,
  type RollupFn,
  type SubjectPaint,
  type SubjectPublic,
  type SubjectPublicList,
  type TrashBlock,
  type TrashPage,
  type ViewConfig,
  type ViewFilter,
  type ViewSort,
  type ViewType,
} from "@workbench/domain";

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

function readNullableString(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value === null) {
    return null;
  }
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

function readTrashBlock(value: unknown): TrashBlock {
  if (typeof value !== "object" || value === null) {
    throw new Error("trash");
  }
  const record = value as Record<string, unknown>;
  return {
    id: readString(record, "id"),
    pageId: readString(record, "pageId"),
    pageTitle: readString(record, "pageTitle"),
    type: readString(record, "type"),
    title: readString(record, "title"),
    deletedAt: readString(record, "deletedAt"),
  };
}

export async function loadAllTrash(): Promise<{ pages: TrashPage[]; blocks: TrashBlock[] }> {
  const pages: TrashPage[] = [];
  const blocks: TrashBlock[] = [];
  const seenBlocks = new Set<string>();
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
    pages.push(...body.pages.map(readTrashPage));
    if ("blocks" in body && Array.isArray(body.blocks)) {
      for (const item of body.blocks) {
        const block = readTrashBlock(item);
        if (!seenBlocks.has(block.id)) {
          seenBlocks.add(block.id);
          blocks.push(block);
        }
      }
    }
    const next = readCursor(body.nextCursor);
    if (next === null || seen.has(next)) {
      return { pages, blocks };
    }
    seen.add(next);
    cursor = next;
  }
  return { pages, blocks };
}

const PAGES_EVENT = "workbench-pages";

function notifyPagesChanged(): void {
  window.dispatchEvent(new Event(PAGES_EVENT));
}

export function onPagesChanged(listener: () => void): () => void {
  window.addEventListener(PAGES_EVENT, listener);
  return () => window.removeEventListener(PAGES_EVENT, listener);
}

type OpenIntent = { key: string; inflight: boolean };

const intents = new Map<string, OpenIntent>();

export function claimIntent(id: string): string | null {
  const existing = intents.get(id);
  if (existing) {
    if (existing.inflight) {
      return null;
    }
    existing.inflight = true;
    return existing.key;
  }
  const key = crypto.randomUUID();
  intents.set(id, { key, inflight: true });
  return key;
}

export function settleIntent(id: string, done: boolean, dropKey = false): void {
  const existing = intents.get(id);
  if (!existing) {
    return;
  }
  if (done || dropKey) {
    intents.delete(id);
    return;
  }
  existing.inflight = false;
}

async function sendPage(path: string, method: string, body?: unknown): Promise<Response> {
  return fetch(path, {
    method,
    headers: body === undefined ? undefined : { "content-type": "application/json" },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

export async function loadPage(id: string): Promise<LivePage | null> {
  const response = await fetch(`/api/pages/${encodeURIComponent(id)}`);
  if (response.status === 404) {
    return null;
  }
  if (!response.ok) {
    throw new Error((await readErrorMessage(response)) || "page");
  }
  return readLivePage(await response.json());
}

export class CreateError extends Error {
  status: number;

  constructor(status: number) {
    super(`create ${status}`);
    this.name = "CreateError";
    this.status = status;
  }
}

export async function createPage(parentId: string | null, templateId?: string, idempotencyKey?: string): Promise<LivePage> {
  const payload: { title: string; icon: null; parentId: string | null; templateId?: string } = {
    title: "",
    icon: null,
    parentId,
  };
  if (templateId !== undefined) {
    payload.templateId = templateId;
  }
  const headers = new Headers({ "content-type": "application/json" });
  if (templateId !== undefined && idempotencyKey !== undefined) {
    headers.set("Idempotency-Key", idempotencyKey);
  }
  const response = await fetch("/api/pages", {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  if (!response.ok) {
    throw new CreateError(response.status);
  }
  const created = readLivePage(await response.json());
  notifyPagesChanged();
  return created;
}

export function downloadName(title: string, extension: string, fallback: string): string {
  let cleaned = "";
  for (const char of title) {
    const code = char.codePointAt(0) ?? 0;
    if (code !== 0x0d && code !== 0x0a && code !== 0x22 && code !== 0x2f && code !== 0x5c) {
      cleaned += char;
    }
  }
  const base = cleaned.trim();
  return `${base === "" ? fallback : base}.${extension}`;
}

export function downloadText(name: string, text: string, type: string): void {
  downloadBlob(name, new Blob([text], { type }));
}

function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export async function exportWorkspace(includeFiles: boolean): Promise<"ok" | "too-large"> {
  const response = await fetch("/api/account/export", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ includeFiles }),
  });
  if (!response.ok) {
    const message = await readErrorMessage(response);
    if (response.status === 400 && message === "Export is too large") {
      return "too-large";
    }
    throw new Error(message || "export");
  }
  downloadBlob("workbench.zip", await response.blob());
  return "ok";
}

export async function loadPageMarkdown(id: string): Promise<string> {
  const response = await fetch(`/api/pages/${encodeURIComponent(id)}/markdown`);
  if (!response.ok) {
    throw new Error((await readErrorMessage(response)) || "markdown");
  }
  return response.text();
}

export async function importPageMarkdown(markdown: string, parentId: string | null, idempotencyKey?: string): Promise<LivePage> {
  const headers = new Headers({ "content-type": "application/json" });
  if (idempotencyKey !== undefined) {
    headers.set("Idempotency-Key", idempotencyKey);
  }
  const response = await fetch("/api/pages/import", {
    method: "POST",
    headers,
    body: JSON.stringify({ markdown, parentId }),
  });
  if (response.status !== 201) {
    throw new Error((await readErrorMessage(response)) || "import");
  }
  const created = readLivePage(await response.json());
  notifyPagesChanged();
  return created;
}

export async function renamePage(id: string, title: string): Promise<LivePage> {
  const response = await sendPage(`/api/pages/${encodeURIComponent(id)}`, "PATCH", { title });
  if (!response.ok) {
    throw new Error("rename");
  }
  return readLivePage(await response.json());
}

export async function updatePage(id: string, patch: { title?: string; icon?: string | null }): Promise<LivePage> {
  const response = await sendPage(`/api/pages/${encodeURIComponent(id)}`, "PATCH", patch);
  if (!response.ok) {
    throw new Error("update");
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
  notifyPagesChanged();
}

export async function restorePage(id: string): Promise<void> {
  const response = await sendPage(`/api/trash/${encodeURIComponent(id)}/restore`, "POST");
  if (!response.ok) {
    throw new Error("restore");
  }
  notifyPagesChanged();
}

export async function purgePage(id: string): Promise<void> {
  const response = await sendPage(`/api/trash/${encodeURIComponent(id)}`, "DELETE");
  if (!response.ok) {
    throw new Error("purge");
  }
  notifyPagesChanged();
}

export async function restoreTrashBlock(id: string): Promise<void> {
  const response = await sendPage(`/api/trash/blocks/${encodeURIComponent(id)}/restore`, "POST");
  if (!response.ok) {
    throw new Error("restore");
  }
  notifyPagesChanged();
}

export async function purgeTrashBlock(id: string): Promise<void> {
  const response = await sendPage(`/api/trash/blocks/${encodeURIComponent(id)}`, "DELETE");
  if (!response.ok) {
    throw new Error("purge");
  }
  notifyPagesChanged();
}

export type StoredFile = {
  id: string;
  name: string;
  contentType: string;
  byteCount: number;
  pageId: string | null;
  updatedAt: string;
};

export type SearchHitView = {
  kind: "page" | "block" | "file";
  id: string;
  pageId: string | null;
  title: string;
  snippet: string;
};

export function fileContentPath(id: string): string {
  return `/api/files/${encodeURIComponent(id)}/content`;
}

function readStoredFile(value: unknown): StoredFile {
  if (typeof value !== "object" || value === null) {
    throw new Error("file");
  }
  const record = value as Record<string, unknown>;
  const pageId = record.pageId;
  if (pageId !== null && typeof pageId !== "string") {
    throw new Error("pageId");
  }
  if (typeof record.byteCount !== "number") {
    throw new Error("byteCount");
  }
  return {
    id: readString(record, "id"),
    name: readString(record, "name"),
    contentType: readString(record, "contentType"),
    byteCount: record.byteCount,
    pageId,
    updatedAt: readString(record, "updatedAt"),
  };
}

export class ApiError extends Error {
  readonly status: number;
  readonly code: string;
  readonly serverMessage: string;

  constructor(status: number, code: string, serverMessage: string) {
    super(serverMessage || code || `request ${status}`);
    this.name = "ApiError";
    this.status = status;
    this.code = code;
    this.serverMessage = serverMessage;
  }
}

async function readErrorDetail(response: Response): Promise<{ code: string; message: string }> {
  try {
    const body: unknown = await response.json();
    if (typeof body === "object" && body !== null && "error" in body) {
      const detail = body.error;
      if (typeof detail === "object" && detail !== null) {
        const message = "message" in detail && typeof detail.message === "string" ? detail.message : "";
        const code = "code" in detail && typeof detail.code === "string" ? detail.code : "";
        return { code, message };
      }
    }
  } catch {
    return { code: "", message: "" };
  }
  return { code: "", message: "" };
}

async function readErrorMessage(response: Response): Promise<string> {
  return (await readErrorDetail(response)).message;
}

async function requestJson(path: string, init?: RequestInit): Promise<unknown> {
  const response = await fetch(path, init);
  if (!response.ok) {
    const detail = await readErrorDetail(response);
    throw new ApiError(response.status, detail.code, detail.message);
  }
  return response.json();
}

export class ReserveError extends Error {
  readonly status: number;
  readonly serverMessage: string;

  constructor(status: number, serverMessage: string) {
    super(serverMessage);
    this.name = "ReserveError";
    this.status = status;
    this.serverMessage = serverMessage;
  }
}

export async function loadAllFiles(): Promise<StoredFile[]> {
  const items: StoredFile[] = [];
  const seen = new Set<string>();
  let cursor: string | null = null;
  for (let hop = 0; hop < 40; hop += 1) {
    const url = new URL("/api/files", window.location.origin);
    url.searchParams.set("pageSize", "50");
    if (cursor) {
      url.searchParams.set("cursor", cursor);
    }
    const response = await fetch(`${url.pathname}${url.search}`);
    if (!response.ok) {
      throw new Error("files");
    }
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("files" in body) || !Array.isArray(body.files) || !("nextCursor" in body)) {
      throw new Error("files");
    }
    items.push(...body.files.map(readStoredFile));
    const next = readCursor(body.nextCursor);
    if (next === null || seen.has(next)) {
      return items;
    }
    seen.add(next);
    cursor = next;
  }
  return items;
}

export async function reserveFile(input: {
  name: string;
  contentType: string;
  byteCount: number;
  pageId?: string | null;
}): Promise<{ id: string; uploadPath: string }> {
  const payload: Record<string, unknown> = {
    name: input.name,
    contentType: input.contentType,
    byteCount: input.byteCount,
  };
  if (input.pageId) {
    payload.pageId = input.pageId;
  }
  let response: Response;
  try {
    response = await fetch("/api/files", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    throw new ReserveError(0, "network");
  }
  if (!response.ok) {
    throw new ReserveError(response.status, await readErrorMessage(response));
  }
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null) {
    throw new ReserveError(response.status, "network");
  }
  const record = body as Record<string, unknown>;
  const uploadPath = record.uploadPath;
  if (typeof record.id !== "string" || typeof uploadPath !== "string" || record.method !== "PUT") {
    throw new ReserveError(response.status, "network");
  }
  if (!uploadPath.startsWith("/api/files/") || uploadPath.includes("://") || uploadPath.startsWith("//")) {
    throw new ReserveError(response.status, "network");
  }
  return { id: record.id, uploadPath };
}

export async function deleteStoredFile(id: string): Promise<void> {
  const response = await fetch(`/api/files/${encodeURIComponent(id)}`, { method: "DELETE" });
  if (!response.ok) {
    throw new Error("delete");
  }
}

function readSearchHit(value: unknown): SearchHitView {
  if (typeof value !== "object" || value === null) {
    throw new Error("hit");
  }
  const record = value as Record<string, unknown>;
  const kind = record.kind;
  if (kind !== "page" && kind !== "block" && kind !== "file") {
    throw new Error("kind");
  }
  const pageId = record.pageId;
  if (pageId !== null && typeof pageId !== "string") {
    throw new Error("pageId");
  }
  return {
    kind,
    id: readString(record, "id"),
    pageId,
    title: readString(record, "title"),
    snippet: readString(record, "snippet"),
  };
}

export async function searchWorkbench(query: string): Promise<SearchHitView[]> {
  const url = new URL("/api/search", window.location.origin);
  url.searchParams.set("q", query);
  const response = await fetch(`${url.pathname}${url.search}`);
  if (!response.ok) {
    throw new Error("search");
  }
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || !("results" in body) || !Array.isArray(body.results)) {
    throw new Error("search");
  }
  return body.results.map(readSearchHit);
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
    const detail = await readErrorDetail(response);
    throw new BlockSaveError(response.status, detail.code, detail.message);
  }
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || !("blocks" in body) || !Array.isArray(body.blocks)) {
    throw new Error("blocks");
  }
  const written = body.blocks.map(readServerBlock);
  notifyPagesChanged();
  return written;
}

function plainRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("record");
  }
  return value as Record<string, unknown>;
}

function parseOption(value: unknown): PublicOption {
  const record = plainRecord(value);
  if (typeof record.id !== "string" || typeof record.name !== "string") {
    throw new Error("option");
  }
  if (record.group === undefined) {
    return { id: record.id, name: record.name };
  }
  if (record.group !== "todo" && record.group !== "doing" && record.group !== "done") {
    throw new Error("option");
  }
  return { id: record.id, name: record.name, group: record.group };
}

function parseRelationConfig(value: unknown): DatabaseProperty["relation"] {
  if (value === undefined || value === null) {
    return null;
  }
  const record = plainRecord(value);
  if (typeof record.targetDatabaseId !== "string" || typeof record.twoWay !== "boolean") {
    throw new Error("property");
  }
  if (record.reversePropertyId !== null && typeof record.reversePropertyId !== "string") {
    throw new Error("property");
  }
  return {
    targetDatabaseId: record.targetDatabaseId,
    twoWay: record.twoWay,
    reversePropertyId: typeof record.reversePropertyId === "string" ? record.reversePropertyId : null,
  };
}

function parseRollupConfig(value: unknown): DatabaseProperty["rollup"] {
  if (value === undefined || value === null) {
    return null;
  }
  const record = plainRecord(value);
  if (typeof record.relationPropertyId !== "string" || typeof record.fn !== "string" || !ROLLUP_FNS.some((fn) => fn === record.fn)) {
    throw new Error("property");
  }
  if (record.fn === "count") {
    if (record.targetPropertyId !== null) {
      throw new Error("property");
    }
    return { relationPropertyId: record.relationPropertyId, targetPropertyId: null, fn: "count" };
  }
  if (typeof record.targetPropertyId !== "string") {
    throw new Error("property");
  }
  return {
    relationPropertyId: record.relationPropertyId,
    targetPropertyId: record.targetPropertyId,
    fn: record.fn as "sum" | "average" | "min" | "max" | "percent",
  };
}

function parseFormulaConfig(value: unknown): DatabaseProperty["formula"] {
  if (value === undefined || value === null) {
    return null;
  }
  const record = plainRecord(value);
  if (typeof record.source !== "string") {
    throw new Error("property");
  }
  return { source: record.source };
}

function parseProperty(value: unknown): DatabaseProperty {
  const record = plainRecord(value);
  if (typeof record.id !== "string" || typeof record.name !== "string" || typeof record.type !== "string" || !isPropertyType(record.type)) {
    throw new Error("property");
  }
  if (!Array.isArray(record.options)) {
    throw new Error("property");
  }
  return {
    id: record.id,
    name: record.name,
    type: record.type,
    options: record.options.map(parseOption),
    relation: parseRelationConfig(record.relation),
    rollup: parseRollupConfig(record.rollup),
    formula: parseFormulaConfig(record.formula),
  };
}

function parseCellValue(value: unknown): PublicCell | null {
  if (value === null) {
    return null;
  }
  if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
    return value;
  }
  if (Array.isArray(value)) {
    if (value.every((item) => typeof item === "string")) {
      return value as string[];
    }
    return value.map((item) => {
      const record = plainRecord(item);
      if (typeof record.pageId !== "string" || typeof record.title !== "string") {
        throw new Error("cell");
      }
      return { pageId: record.pageId, title: record.title };
    });
  }
  const record = plainRecord(value);
  if ("error" in record) {
    if (
      record.error !== "type" &&
      record.error !== "divide" &&
      record.error !== "cycle" &&
      record.error !== "missing" &&
      record.error !== "syntax"
    ) {
      throw new Error("cell");
    }
    return { error: record.error };
  }
  if (typeof record.fileId !== "string" || (record.name !== null && typeof record.name !== "string")) {
    throw new Error("cell");
  }
  return { fileId: record.fileId, name: typeof record.name === "string" ? record.name : null };
}

function parseFilter(value: unknown): ViewFilter {
  const record = plainRecord(value);
  if (typeof record.propertyId !== "string" || typeof record.operator !== "string") {
    throw new Error("filter");
  }
  if (!("value" in record)) {
    return { propertyId: record.propertyId, operator: record.operator };
  }
  const filterValue = record.value;
  if (typeof filterValue !== "string" && typeof filterValue !== "number" && typeof filterValue !== "boolean") {
    throw new Error("filter");
  }
  return { propertyId: record.propertyId, operator: record.operator, value: filterValue };
}

function parseSort(value: unknown): ViewSort {
  const record = plainRecord(value);
  if (typeof record.propertyId !== "string" || (record.direction !== "asc" && record.direction !== "desc")) {
    throw new Error("sort");
  }
  return { propertyId: record.propertyId, direction: record.direction };
}

function readViewType(value: unknown): ViewType {
  if (typeof value === "string" && isViewType(value)) {
    return value;
  }
  return "table";
}

function readNullableId(value: unknown): string | null {
  return typeof value === "string" ? value : null;
}

function readStoredGroup(value: unknown): FilterGroup | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return null;
  }
  const record = value as Record<string, unknown>;
  if ((record.op !== "and" && record.op !== "or") || !Array.isArray(record.items) || record.items.length === 0) {
    return null;
  }
  const items: FilterGroup["items"] = [];
  for (const item of record.items) {
    if (typeof item === "object" && item !== null && ("op" in item || "items" in item)) {
      const child = readStoredGroup(item);
      if (!child) {
        return null;
      }
      items.push(child);
      continue;
    }
    try {
      items.push(parseFilter(item));
    } catch {
      return null;
    }
  }
  return { op: record.op, items };
}

function parseDetail(value: unknown): DatabaseDetail {
  const record = plainRecord(value);
  if (typeof record.id !== "string" || typeof record.pageId !== "string" || (record.placement !== "page" && record.placement !== "inline")) {
    throw new Error("database");
  }
  if (!Array.isArray(record.properties) || !Array.isArray(record.filters) || !Array.isArray(record.sorts)) {
    throw new Error("database");
  }
  return {
    id: record.id,
    pageId: record.pageId,
    placement: record.placement,
    properties: record.properties.map(parseProperty),
    filters: record.filters.map(parseFilter),
    sorts: record.sorts.map(parseSort),
    type: readViewType(record.type),
    groupPropertyId: readNullableId(record.groupPropertyId),
    coverPropertyId: readNullableId(record.coverPropertyId),
    datePropertyId: readNullableId(record.datePropertyId),
    filter: readStoredGroup(record.filter),
  };
}

function parseQueryRow(value: unknown): DatabaseQueryRow {
  const record = plainRecord(value);
  if (typeof record.id !== "string" || typeof record.title !== "string" || typeof record.createdAt !== "string" || typeof record.updatedAt !== "string") {
    throw new Error("row");
  }
  const cells = plainRecord(record.cells);
  const parsed: Record<string, PublicCell | null> = {};
  for (const key of Object.keys(cells)) {
    parsed[key] = parseCellValue(cells[key]);
  }
  return { id: record.id, title: record.title, createdAt: record.createdAt, updatedAt: record.updatedAt, cells: parsed };
}

function parseLink(value: unknown): PageDatabaseLink {
  const record = plainRecord(value);
  if (record.role === "host" && typeof record.id === "string" && typeof record.pageId === "string" && record.placement === "page") {
    return { role: "host", id: record.id, pageId: record.pageId, placement: "page" };
  }
  if (record.role === "inline" && typeof record.id === "string" && typeof record.pageId === "string" && record.placement === "inline") {
    return { role: "inline", id: record.id, pageId: record.pageId, placement: "inline" };
  }
  if (record.role === "row" && typeof record.databaseId === "string" && typeof record.hostPageId === "string") {
    return { role: "row", databaseId: record.databaseId, hostPageId: record.hostPageId };
  }
  throw new Error("database link");
}

async function databaseJson(response: Response): Promise<unknown> {
  if (!response.ok) {
    throw new Error((await readErrorMessage(response)) || "database");
  }
  return response.json();
}

export async function loadPageDatabaseLink(pageId: string): Promise<PageDatabaseLink | null> {
  const response = await fetch(`/api/pages/${encodeURIComponent(pageId)}/database`);
  if (response.status === 404) {
    return null;
  }
  return parseLink(await databaseJson(response));
}

export async function createDatabase(pageId: string, placement: Placement): Promise<DatabaseCreated> {
  const response = await fetch("/api/databases", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ pageId, placement }),
  });
  const body = plainRecord(await databaseJson(response));
  if (response.status !== 201 || typeof body.id !== "string" || typeof body.pageId !== "string" || (body.placement !== "page" && body.placement !== "inline")) {
    throw new Error("database");
  }
  return { id: body.id, pageId: body.pageId, placement: body.placement };
}

export async function loadDatabase(id: string): Promise<DatabaseDetail> {
  const response = await fetch(`/api/databases/${encodeURIComponent(id)}`);
  return parseDetail(await databaseJson(response));
}

export async function saveDatabaseView(id: string, config: ViewConfig): Promise<ViewConfig> {
  const response = await fetch(`/api/databases/${encodeURIComponent(id)}/view`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(config),
  });
  const body = plainRecord(await databaseJson(response));
  if (!Array.isArray(body.filters) || !Array.isArray(body.sorts)) {
    throw new Error("view");
  }
  const saved: ViewConfig = {
    filters: body.filters.map(parseFilter),
    sorts: body.sorts.map(parseSort),
  };
  if ("type" in body) {
    saved.type = readViewType(body.type);
  }
  if ("groupPropertyId" in body) {
    saved.groupPropertyId = readNullableId(body.groupPropertyId);
  }
  if ("coverPropertyId" in body) {
    saved.coverPropertyId = readNullableId(body.coverPropertyId);
  }
  if ("datePropertyId" in body) {
    saved.datePropertyId = readNullableId(body.datePropertyId);
  }
  if ("filter" in body) {
    saved.filter = body.filter === null ? null : readStoredGroup(body.filter);
  }
  return saved;
}

export type PropertyWrite = {
  name: string;
  type: PropertyType;
  options?: { name: string; group?: "todo" | "doing" | "done" }[];
  relation?: { targetDatabaseId: string; twoWay: boolean };
  rollup?: { relationPropertyId: string; targetPropertyId: string | null; fn: RollupFn };
  formula?: { source: string };
};

export async function createDatabaseProperty(id: string, input: PropertyWrite): Promise<DatabaseProperty> {
  const response = await fetch(`/api/databases/${encodeURIComponent(id)}/properties`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(input),
  });
  if (response.status !== 201) {
    throw new Error((await readErrorMessage(response)) || "property");
  }
  return parseProperty(await response.json());
}

export async function updateDatabaseProperty(
  id: string,
  propertyId: string,
  patch: {
    relation?: { twoWay: boolean };
    rollup?: { relationPropertyId: string; targetPropertyId: string | null; fn: RollupFn };
    formula?: { source: string };
  },
): Promise<DatabaseProperty> {
  const response = await fetch(`/api/databases/${encodeURIComponent(id)}/properties/${encodeURIComponent(propertyId)}`, {
    method: "PATCH",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(patch),
  });
  if (!response.ok) {
    throw new Error((await readErrorMessage(response)) || "property");
  }
  return parseProperty(await response.json());
}

export async function loadVisibleDatabases(): Promise<{ databases: { id: string; pageId: string; title: string }[]; nextCursor: string | null }> {
  const response = await fetch("/api/databases?pageSize=50");
  const body = plainRecord(await databaseJson(response));
  if (!Array.isArray(body.databases)) {
    throw new Error("databases");
  }
  return {
    databases: body.databases.map((item) => {
      const record = plainRecord(item);
      if (typeof record.id !== "string" || typeof record.pageId !== "string" || typeof record.title !== "string") {
        throw new Error("databases");
      }
      return { id: record.id, pageId: record.pageId, title: record.title };
    }),
    nextCursor: typeof body.nextCursor === "string" ? body.nextCursor : null,
  };
}

export async function deleteDatabaseProperty(id: string, propertyId: string): Promise<void> {
  const response = await fetch(`/api/databases/${encodeURIComponent(id)}/properties/${encodeURIComponent(propertyId)}`, { method: "DELETE" });
  if (!response.ok) {
    throw new Error((await readErrorMessage(response)) || "property");
  }
}

export async function createDatabaseRow(id: string, title: string, idempotencyKey?: string, templateId?: string): Promise<LivePage> {
  const headers = new Headers({ "content-type": "application/json" });
  if (idempotencyKey !== undefined) {
    headers.set("Idempotency-Key", idempotencyKey);
  }
  const payload: { title: string; templateId?: string } = { title };
  if (templateId !== undefined) {
    payload.templateId = templateId;
  }
  const response = await fetch(`/api/databases/${encodeURIComponent(id)}/rows`, {
    method: "POST",
    headers,
    body: JSON.stringify(payload),
  });
  if (response.status !== 201) {
    throw new Error((await readErrorMessage(response)) || "row");
  }
  return readLivePage(await response.json());
}

export async function loadDatabaseCsv(id: string): Promise<{ csv: string; note: string }> {
  const response = await fetch(`/api/databases/${encodeURIComponent(id)}/csv`);
  if (!response.ok) {
    throw new Error((await readErrorMessage(response)) || "csv");
  }
  const encoded = response.headers.get("x-workbench-export-note") ?? "";
  return { csv: await response.text(), note: decodeURIComponent(encoded) };
}

export async function importDatabaseCsv(id: string, csv: string, idempotencyKey: string): Promise<string[]> {
  const response = await fetch(`/api/databases/${encodeURIComponent(id)}/csv`, {
    method: "POST",
    headers: {
      "content-type": "text/csv; charset=utf-8",
      "Idempotency-Key": idempotencyKey,
    },
    body: csv,
  });
  if (response.status !== 201) {
    throw new Error((await readErrorMessage(response)) || "csv");
  }
  const payload: unknown = await response.json();
  if (typeof payload !== "object" || payload === null || !("rowIds" in payload) || !Array.isArray(payload.rowIds)) {
    throw new Error("csv");
  }
  return payload.rowIds.map((item) => {
    if (typeof item !== "string") {
      throw new Error("csv");
    }
    return item;
  });
}

export async function deleteDatabaseRow(id: string, pageId: string): Promise<void> {
  const response = await fetch(`/api/databases/${encodeURIComponent(id)}/rows/${encodeURIComponent(pageId)}`, { method: "DELETE" });
  if (!response.ok) {
    throw new Error((await readErrorMessage(response)) || "row");
  }
}

export async function saveDatabaseCell(id: string, pageId: string, propertyId: string, value: unknown): Promise<DatabaseQueryRow> {
  const response = await fetch(`/api/databases/${encodeURIComponent(id)}/rows/${encodeURIComponent(pageId)}/cells`, {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ propertyId, value }),
  });
  return parseQueryRow(await databaseJson(response));
}

export async function loadDatabaseRows(id: string, cursor: string | null, unfiltered = false): Promise<{ rows: DatabaseQueryRow[]; nextCursor: string | null }> {
  const url = new URL(`/api/databases/${encodeURIComponent(id)}/rows`, window.location.origin);
  url.searchParams.set("pageSize", "50");
  if (cursor) {
    url.searchParams.set("cursor", cursor);
  }
  if (unfiltered) {
    url.searchParams.set("unfiltered", "1");
  }
  const response = await fetch(`${url.pathname}${url.search}`);
  const body = plainRecord(await databaseJson(response));
  if (!Array.isArray(body.rows)) {
    throw new Error("rows");
  }
  return { rows: body.rows.map(parseQueryRow), nextCursor: readCursor(body.nextCursor) };
}

export type TemplateSummary = {
  id: string;
  title: string;
  kind: "page" | "database";
  databaseId: string | null;
};

export type TemplateCreated = TemplateSummary & { pageId: string };

export type Backlink = { pageId: string; title: string; snippet: string };

export type SnapshotHead = {
  id: string;
  createdAt: string;
  source: "auto" | "manual";
};

export type SnapshotSaved = SnapshotHead & { saved: boolean };

export type SnapshotDetail = SnapshotHead & {
  title: string | null;
  icon: string | null;
  blocks: ServerBlock[];
  nextCursor: string | null;
};

function readTemplateSummary(value: unknown): TemplateSummary {
  const record = plainRecord(value);
  if (record.kind !== "page" && record.kind !== "database") {
    throw new Error("template");
  }
  if (record.databaseId !== null && typeof record.databaseId !== "string") {
    throw new Error("template");
  }
  return {
    id: readString(record, "id"),
    title: readString(record, "title"),
    kind: record.kind,
    databaseId: record.databaseId,
  };
}

function readSnapshotHead(value: unknown): SnapshotHead {
  const record = plainRecord(value);
  if (record.source !== "auto" && record.source !== "manual") {
    throw new Error("snapshot");
  }
  return {
    id: readString(record, "id"),
    createdAt: readString(record, "createdAt"),
    source: record.source,
  };
}

export async function createTemplate(
  input: {
    kind: "page" | "database";
    title: string;
    databaseId: string | null;
  },
  idempotencyKey?: string,
): Promise<TemplateCreated> {
  const headers = new Headers({ "content-type": "application/json" });
  if (idempotencyKey !== undefined) {
    headers.set("Idempotency-Key", idempotencyKey);
  }
  const response = await fetch("/api/templates", {
    method: "POST",
    headers,
    body: JSON.stringify(input),
  });
  if (response.status !== 201) {
    throw new CreateError(response.status);
  }
  const record = plainRecord(await response.json());
  const summary = readTemplateSummary(record);
  return { ...summary, pageId: readString(record, "pageId") };
}

export async function insertPageTemplate(
  pageId: string,
  templateId: string,
  afterBlockId: string | null,
  idempotencyKey: string,
): Promise<string[]> {
  const response = await fetch(`/api/pages/${encodeURIComponent(pageId)}/insert-template`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "Idempotency-Key": idempotencyKey,
    },
    body: JSON.stringify({ templateId, afterBlockId }),
  });
  if (response.status !== 201) {
    throw new Error((await readErrorMessage(response)) || "insert");
  }
  const record = plainRecord(await response.json());
  if (!Array.isArray(record.blockIds)) {
    throw new Error("insert");
  }
  return record.blockIds.map((item) => {
    if (typeof item !== "string") {
      throw new Error("insert");
    }
    return item;
  });
}

export async function savePageAsTemplate(pageId: string, idempotencyKey?: string): Promise<TemplateCreated> {
  const headers = new Headers({ "content-type": "application/json" });
  if (idempotencyKey !== undefined) {
    headers.set("Idempotency-Key", idempotencyKey);
  }
  const response = await fetch(`/api/pages/${encodeURIComponent(pageId)}/template`, {
    method: "POST",
    headers,
    body: "{}",
  });
  if (response.status !== 201) {
    throw new Error((await readErrorMessage(response)) || "template");
  }
  const record = plainRecord(await response.json());
  return { ...readTemplateSummary(record), pageId: readString(record, "pageId") };
}

export async function listTemplates(filter: { kind: "page" } | { databaseId: string }): Promise<TemplateSummary[]> {
  const url = new URL("/api/templates", window.location.origin);
  if ("kind" in filter) {
    url.searchParams.set("kind", "page");
  } else {
    url.searchParams.set("databaseId", filter.databaseId);
  }
  const response = await fetch(`${url.pathname}${url.search}`);
  const body = plainRecord(await databaseJson(response));
  if (!Array.isArray(body.templates)) {
    throw new Error("templates");
  }
  return body.templates.map(readTemplateSummary);
}

export async function listBacklinks(pageId: string): Promise<Backlink[]> {
  const response = await fetch(`/api/pages/${encodeURIComponent(pageId)}/backlinks`);
  const body = plainRecord(await databaseJson(response));
  if (!Array.isArray(body.backlinks)) {
    throw new Error("backlinks");
  }
  return body.backlinks.map((item) => {
    const record = plainRecord(item);
    return { pageId: readString(record, "pageId"), title: readString(record, "title"), snippet: readString(record, "snippet") };
  });
}

export async function listSnapshots(
  pageId: string,
  cursor?: string | null,
): Promise<{ snapshots: SnapshotHead[]; nextCursor: string | null }> {
  const url = new URL(`/api/pages/${encodeURIComponent(pageId)}/snapshots`, window.location.origin);
  if (cursor) {
    url.searchParams.set("cursor", cursor);
  }
  const response = await fetch(`${url.pathname}${url.search}`);
  const body = plainRecord(await databaseJson(response));
  if (!Array.isArray(body.snapshots)) {
    throw new Error("snapshots");
  }
  return { snapshots: body.snapshots.map(readSnapshotHead), nextCursor: readCursor(body.nextCursor) };
}

export async function createSnapshot(pageId: string, source: "auto" | "manual"): Promise<SnapshotSaved> {
  const response = await sendPage(`/api/pages/${encodeURIComponent(pageId)}/snapshots`, "POST", { source });
  if (!response.ok) {
    throw new Error("snapshot");
  }
  const record = plainRecord(await response.json());
  if (typeof record.saved !== "boolean") {
    throw new Error("snapshot");
  }
  const saved = { ...readSnapshotHead(record), saved: record.saved };
  notifyPagesChanged();
  return saved;
}

export async function loadSnapshot(pageId: string, snapshotId: string, cursor?: string | null): Promise<SnapshotDetail> {
  const url = new URL(`/api/pages/${encodeURIComponent(pageId)}/snapshots/${encodeURIComponent(snapshotId)}`, window.location.origin);
  if (cursor) {
    url.searchParams.set("cursor", cursor);
  }
  const response = await fetch(`${url.pathname}${url.search}`);
  const body = plainRecord(await databaseJson(response));
  if (!Array.isArray(body.blocks)) {
    throw new Error("snapshot");
  }
  return {
    ...readSnapshotHead(body),
    title: readNullableString(body, "title"),
    icon: readNullableString(body, "icon"),
    blocks: body.blocks.map(readServerBlock),
    nextCursor: readCursor(body.nextCursor),
  };
}

export async function restoreSnapshot(pageId: string, snapshotId: string): Promise<void> {
  const response = await sendPage(`/api/pages/${encodeURIComponent(pageId)}/snapshots/${encodeURIComponent(snapshotId)}/restore`, "POST", {});
  if (!response.ok) {
    throw new Error("restore");
  }
  notifyPagesChanged();
}

export type ReviewItemRow = {
  id: string;
  source: string | null;
  subjectId: string | null;
};

export type GoalValue = {
  name: string;
  on: string;
};

export type PdfTextPhase = "pending" | "done" | "scanned" | "failed" | "none";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readPaint(value: unknown): SubjectPaint | null {
  if (!isRecord(value) || typeof value.mode !== "string") {
    return null;
  }
  if (value.mode === "default") {
    return { mode: "default" };
  }
  if (value.mode === "auto" && typeof value.swatch === "string") {
    const auto = swatchFor(0, null);
    const fallback = auto.mode === "auto" ? auto.swatch : "brown";
    const swatch = SUBJECT_COLOR_KEYS.find((key) => key === value.swatch) ?? fallback;
    return { mode: "auto", swatch };
  }
  if (value.mode === "manual" && typeof value.swatch === "string" && isManualSwatch(value.swatch)) {
    return { mode: "manual", swatch: value.swatch };
  }
  return null;
}

function readSubject(value: unknown): SubjectPublic | null {
  if (!isRecord(value)) {
    return null;
  }
  const paint = readPaint(value.paint);
  if (
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.colorSeq !== "number" ||
    typeof value.itemCount !== "number" ||
    paint === null
  ) {
    return null;
  }
  return { id: value.id, name: value.name, colorSeq: value.colorSeq, paint, itemCount: value.itemCount };
}

function readSubjectList(value: unknown): SubjectPublicList | null {
  if (!isRecord(value) || !Array.isArray(value.subjects) || typeof value.uncategorizedCount !== "number") {
    return null;
  }
  const subjects: SubjectPublic[] = [];
  for (const item of value.subjects) {
    const row = readSubject(item);
    if (row === null) {
      return null;
    }
    subjects.push(row);
  }
  return { subjects, uncategorizedCount: value.uncategorizedCount };
}

function readReviewItemList(value: unknown): ReviewItemRow[] | null {
  if (!isRecord(value) || !Array.isArray(value.items)) {
    return null;
  }
  const items: ReviewItemRow[] = [];
  for (const item of value.items) {
    if (!isRecord(item) || typeof item.id !== "string") {
      return null;
    }
    const source = item.source;
    const subjectId = item.subjectId;
    if ((source !== null && typeof source !== "string") || (subjectId !== null && typeof subjectId !== "string")) {
      return null;
    }
    items.push({ id: item.id, source, subjectId });
  }
  return items;
}

function readGoalValue(value: unknown): GoalValue | null | undefined {
  if (!isRecord(value) || !("goal" in value)) {
    return undefined;
  }
  if (value.goal === null) {
    return null;
  }
  if (!isRecord(value.goal) || typeof value.goal.name !== "string" || typeof value.goal.on !== "string") {
    return undefined;
  }
  return { name: value.goal.name, on: value.goal.on };
}

function jsonInit(method: string, body: unknown): RequestInit {
  return {
    method,
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
}

export async function loadSubjects(): Promise<SubjectPublicList> {
  const listed = readSubjectList(await requestJson("/api/review/subjects"));
  if (listed === null) {
    throw new Error("load");
  }
  return listed;
}

export async function createSubject(name: string): Promise<void> {
  await requestJson("/api/review/subjects", jsonInit("POST", { name }));
}

export async function updateSubject(id: string, patch: { name?: string; color?: string | null }): Promise<void> {
  await requestJson(`/api/review/subjects/${encodeURIComponent(id)}`, jsonInit("PATCH", patch));
}

export async function deleteSubject(id: string, moveToNone: boolean): Promise<number | null> {
  const path = moveToNone
    ? `/api/review/subjects/${encodeURIComponent(id)}?moveTo=none`
    : `/api/review/subjects/${encodeURIComponent(id)}`;
  const response = await fetch(path, { method: "DELETE" });
  if (response.status === 404 || !response.ok) {
    return null;
  }
  const body: unknown = await response.json();
  if (!isRecord(body) || typeof body.movedCount !== "number") {
    return null;
  }
  return body.movedCount;
}

export async function loadReviewItems(filter: "none" | null): Promise<ReviewItemRow[]> {
  const query = filter === "none" ? "/api/review/items?subject=none" : "/api/review/items";
  const items = readReviewItemList(await requestJson(query));
  if (items === null) {
    throw new Error("load");
  }
  return items;
}

export async function assignReviewItemSubject(id: string, subjectId: string | null): Promise<void> {
  await requestJson(`/api/review/items/${encodeURIComponent(id)}`, jsonInit("PATCH", { subjectId }));
}

export async function loadGoal(): Promise<GoalValue | null | undefined> {
  return readGoalValue(await requestJson("/api/settings/goal"));
}

export async function saveGoal(goalName: string, goalOn: string): Promise<GoalValue | null | undefined> {
  return readGoalValue(await requestJson("/api/settings/goal", jsonInit("PUT", { goal_name: goalName, goal_on: goalOn })));
}

export async function checkFileStatus(fileId: string): Promise<"ready" | "missing" | "error"> {
  const response = await fetch(`/api/files/${encodeURIComponent(fileId)}`);
  await response.body?.cancel();
  if (response.status === 404) {
    return "missing";
  }
  return response.ok ? "ready" : "error";
}

export async function probeFileContent(fileId: string): Promise<"missing" | "error"> {
  const response = await fetch(fileContentPath(fileId));
  await response.body?.cancel();
  return response.status === 404 ? "missing" : "error";
}

export async function fetchFileBytes(fileId: string): Promise<{ kind: "ready"; data: Uint8Array } | { kind: "missing" } | { kind: "error" }> {
  const response = await fetch(fileContentPath(fileId));
  if (response.status === 404) {
    await response.body?.cancel();
    return { kind: "missing" };
  }
  if (!response.ok) {
    await response.body?.cancel();
    return { kind: "error" };
  }
  return { kind: "ready", data: new Uint8Array(await response.arrayBuffer()) };
}

function pdfTextPath(fileId: string): string {
  return `/api/files/${encodeURIComponent(fileId)}/text`;
}

export async function postPdfText(fileId: string, text: string): Promise<void> {
  const response = await fetch(pdfTextPath(fileId), {
    method: "POST",
    headers: { "content-type": "text/plain;charset=utf-8" },
    body: text,
  });
  await response.body?.cancel();
  if (!response.ok) {
    throw new Error("text");
  }
}

export async function postPdfTextFailed(fileId: string): Promise<void> {
  const response = await fetch(pdfTextPath(fileId), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ failed: true }),
  });
  await response.body?.cancel();
}

export async function fetchPdfTextState(fileId: string): Promise<PdfTextPhase | null> {
  const response = await fetch(pdfTextPath(fileId));
  if (response.status === 404) {
    await response.body?.cancel();
    return null;
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new Error("text");
  }
  const body: unknown = await response.json();
  if (!isRecord(body) || !("state" in body)) {
    throw new Error("text");
  }
  const state = body.state;
  if (state === "pending" || state === "done" || state === "scanned" || state === "failed" || state === "none") {
    return state;
  }
  throw new Error("text");
}


