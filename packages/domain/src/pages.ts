import { ValidationError } from "./errors";
import { codePointLength, readRecord } from "./values";
import type { PageBlock } from "./blocks";
import { parseRowId } from "./ids";

const MAX_PAGE_TITLE_LENGTH = 2000;
const MAX_PAGE_ICON_LENGTH = 32;
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export function parsePageTitle(value: unknown): string {
  if (typeof value !== "string") {
    throw new ValidationError("Title must be a string");
  }
  if (codePointLength(value) > MAX_PAGE_TITLE_LENGTH) {
    throw new ValidationError("Title is too long");
  }
  return value;
}

function parsePageIcon(value: unknown): string | null {
  if (value === null || value === "") {
    return null;
  }
  if (typeof value !== "string") {
    throw new ValidationError("Icon must be a string");
  }
  if (codePointLength(value) > MAX_PAGE_ICON_LENGTH) {
    throw new ValidationError("Icon is too long");
  }
  return value;
}

export type PageCreate = {
  title: string;
  icon: string | null;
  parentId: string | null;
  templateId: string | null;
};

type TemplateKind = "page" | "database";

export type TemplateCreate = {
  kind: TemplateKind;
  title: string;
  databaseId: string | null;
};

export type TemplateSummary = {
  id: string;
  title: string;
  kind: TemplateKind;
  databaseId: string | null;
};

export type TemplateCreated = TemplateSummary & {
  pageId: string;
};

type InsertTemplate = {
  templateId: string;
  afterBlockId: string | null;
};

export type Backlink = {
  pageId: string;
  title: string;
  snippet: string;
};

export type SnapshotSource = "auto" | "manual";

export type SnapshotHead = {
  id: string;
  createdAt: string;
  source: SnapshotSource;
};

export type SnapshotSaved = SnapshotHead & {
  saved: boolean;
};

export type SnapshotDetail = SnapshotHead & {
  title: string | null;
  icon: string | null;
  blocks: PageBlock[];
  nextCursor: string | null;
};

export type PagePatch = {
  title?: string;
  icon?: string | null;
};

export type PageMove = {
  parentId: string | null;
  beforeId: string | null;
};

export function parsePageCreate(value: unknown): PageCreate {
  const body = readRecord(value, "Invalid page");
  if (!("title" in body)) {
    throw new ValidationError("Title is required");
  }
  const title = parsePageTitle(body.title);
  const icon = "icon" in body ? parsePageIcon(body.icon) : null;
  const parentId = !("parentId" in body) || body.parentId === null ? null : parseRowId(body.parentId);
  let templateId: string | null = null;
  if ("templateId" in body && body.templateId !== null && body.templateId !== undefined) {
    templateId = parseRowId(body.templateId);
  }
  return { title, icon, parentId, templateId };
}

export function parseInsertTemplate(value: unknown): InsertTemplate {
  const body = readRecord(value, "Invalid page");
  if (!("templateId" in body) || !("afterBlockId" in body)) {
    throw new ValidationError("Invalid insert");
  }
  return {
    templateId: parseRowId(body.templateId),
    afterBlockId: body.afterBlockId === null ? null : parseRowId(body.afterBlockId),
  };
}

export function parseTemplateCreate(value: unknown): TemplateCreate {
  const body = readRecord(value, "Invalid page");
  if (body.kind !== "page" && body.kind !== "database") {
    throw new ValidationError("Invalid template");
  }
  if (!("title" in body)) {
    throw new ValidationError("Title is required");
  }
  const title = parsePageTitle(body.title);
  if (!("databaseId" in body)) {
    throw new ValidationError("Invalid template");
  }
  if (body.kind === "page") {
    if (body.databaseId !== null) {
      throw new ValidationError("Invalid template");
    }
    return { kind: "page", title, databaseId: null };
  }
  if (typeof body.databaseId !== "string") {
    throw new ValidationError("Invalid template");
  }
  return { kind: "database", title, databaseId: parseRowId(body.databaseId) };
}

export function parseSnapshotSource(value: unknown): SnapshotSource {
  const body = readRecord(value, "Invalid page");
  if (body.source !== "auto" && body.source !== "manual") {
    throw new ValidationError("Invalid snapshot");
  }
  return body.source;
}

export function parsePagePatch(value: unknown): PagePatch {
  const body = readRecord(value, "Invalid page");
  const patch: PagePatch = {};
  if ("title" in body) {
    patch.title = parsePageTitle(body.title);
  }
  if ("icon" in body) {
    patch.icon = parsePageIcon(body.icon);
  }
  if (!("title" in body) && !("icon" in body)) {
    throw new ValidationError("Page update needs a title or an icon");
  }
  return patch;
}

export function parsePageMove(value: unknown): PageMove {
  const body = readRecord(value, "Invalid page");
  if (!("parentId" in body)) {
    throw new ValidationError("parentId is required");
  }
  const parentId = body.parentId === null ? null : parseRowId(body.parentId);
  const beforeId = !("beforeId" in body) || body.beforeId === null ? null : parseRowId(body.beforeId);
  return { parentId, beforeId };
}

export function parseFavoritePlace(value: unknown): { beforeId: string | null } {
  const body = readRecord(value, "Invalid page");
  const beforeId = !("beforeId" in body) || body.beforeId === null ? null : parseRowId(body.beforeId);
  return { beforeId };
}

export type PageRow = {
  id: string;
  parentId: string | null;
  position: number;
};

export type LivePage = {
  id: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  isFavorite: boolean;
  createdAt: string;
  updatedAt: string;
  version: number;
};

export type TrashPage = {
  id: string;
  parentId: string | null;
  title: string;
  icon: string | null;
  deletedAt: string;
};

export type TrashBlock = {
  id: string;
  pageId: string;
  pageTitle: string;
  type: string;
  title: string;
  deletedAt: string;
};
