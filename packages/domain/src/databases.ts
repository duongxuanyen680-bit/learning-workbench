import type { DatabaseProperty } from "./properties";
import type { ViewFilter, ViewSort, ViewType, FilterGroup } from "./views";
import { readRecord, isRecord } from "./values";
import { invalid } from "./errors";
import { parseRowId, ROW_ID_PATTERN } from "./ids";
import { parsePageTitle } from "./pages";

export const PLACEMENTS = ["page", "inline"] as const;
export type Placement = (typeof PLACEMENTS)[number];

export type DatabaseCreate = {
  pageId: string;
  placement: Placement;
};

export type DatabaseCreated = {
  id: string;
  pageId: string;
  placement: Placement;
};

export type DatabaseDetail = DatabaseCreated & {
  properties: DatabaseProperty[];
  filters: ViewFilter[];
  sorts: ViewSort[];
  type: ViewType;
  groupPropertyId: string | null;
  coverPropertyId: string | null;
  datePropertyId: string | null;
  filter: FilterGroup | null;
};

export type PageDatabaseLink =
  | { role: "host"; id: string; pageId: string; placement: "page" }
  | { role: "inline"; id: string; pageId: string; placement: "inline" }
  | { role: "row"; databaseId: string; hostPageId: string };

export function parseDatabaseCreate(value: unknown): DatabaseCreate {
  const body = readRecord(value, "Invalid database");
  if (body.placement !== "page" && body.placement !== "inline") {
    invalid("Invalid placement");
  }
  return { pageId: parseRowId(body.pageId), placement: body.placement };
}

type RowCreate = {
  title: string;
  templateId: string | null;
};

function parseRowTitle(value: unknown): string {
  const body = readRecord(value, "Title is required");
  if (!("title" in body)) {
    invalid("Title is required");
  }
  return parsePageTitle(body.title);
}

export function parseRowCreate(value: unknown): RowCreate {
  const title = parseRowTitle(value);
  if (!isRecord(value) || !("templateId" in value) || value.templateId === null || value.templateId === undefined) {
    return { title, templateId: null };
  }
  return { title, templateId: parseRowId(value.templateId) };
}

export function parseIdempotencyKey(value: string | null): string | null {
  if (value === null) {
    return null;
  }
  if (!ROW_ID_PATTERN.test(value)) {
    invalid("Invalid idempotency key");
  }
  return value;
}
