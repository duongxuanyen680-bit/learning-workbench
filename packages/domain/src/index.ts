declare const userIdBrand: unique symbol;
declare const moduleIdBrand: unique symbol;

export type UserId = string & { readonly [userIdBrand]: true };
export type ModuleId = string & { readonly [moduleIdBrand]: true };

const USER_ID_PATTERN = /^usr_[a-z0-9_]{1,32}$/;
const MODULE_ID_PATTERN = /^[a-z][a-z0-9]*(\.[a-z][a-z0-9]*)+$/;
export const ROW_ID_PATTERN = /^[A-Za-z0-9_-]{1,80}$/;

export const APP_NAME = "学习工作台";
export const MAX_PAGE_SIZE = 50;
export const MAX_RECORD_JSON_BYTES = 32768;

export function asUserId(value: string): UserId {
  if (!USER_ID_PATTERN.test(value)) {
    throw new Error("Invalid user id");
  }
  return value as UserId;
}

export function asModuleId(value: string): ModuleId {
  if (!MODULE_ID_PATTERN.test(value)) {
    throw new Error("Invalid module id");
  }
  return value as ModuleId;
}

export const DEFAULT_USER_ID = asUserId("usr_default");

export class ModuleDisabledError extends Error {
  readonly code = "MODULE_DISABLED";

  constructor() {
    super("Module is disabled");
    this.name = "ModuleDisabledError";
  }
}

export class ValidationError extends Error {
  readonly code = "VALIDATION_ERROR";

  constructor(message: string) {
    super(message);
    this.name = "ValidationError";
  }
}

declare const accentBrand: unique symbol;

export type AccentHex = string & { readonly [accentBrand]: true };

const ACCENT_PATTERN = /^#[0-9a-f]{6}$/;

export function parseAccent(value: unknown): AccentHex {
  if (typeof value !== "string" || !ACCENT_PATTERN.test(value)) {
    throw new ValidationError("Accent must be #rrggbb");
  }
  return value as AccentHex;
}

export type AccentPreference = {
  accent: AccentHex | null;
};

type Rgb = { r: number; g: number; b: number };

const BLACK: Rgb = { r: 0, g: 0, b: 0 };
const WHITE: Rgb = { r: 255, g: 255, b: 255 };
const MIN_LINE_CONTRAST = 3;

function parseHexColor(value: string): Rgb | null {
  const hex = value.trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) {
    return null;
  }
  const n = Number.parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function linearChannel(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(color: Rgb): number {
  return 0.2126 * linearChannel(color.r) + 0.7152 * linearChannel(color.g) + 0.0722 * linearChannel(color.b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const left = relativeLuminance(a);
  const right = relativeLuminance(b);
  const lighter = Math.max(left, right);
  const darker = Math.min(left, right);
  return (lighter + 0.05) / (darker + 0.05);
}

export function onAccentHex(accent: AccentHex): "#000000" | "#ffffff" {
  const rgb = parseHexColor(accent);
  if (!rgb) {
    return "#000000";
  }
  return contrastRatio(rgb, BLACK) >= contrastRatio(rgb, WHITE) ? "#000000" : "#ffffff";
}

export function accentLineHex(accent: AccentHex, pageHex: string, inkHex: string): string {
  const accentRgb = parseHexColor(accent);
  const pageRgb = parseHexColor(pageHex);
  const inkRgb = parseHexColor(inkHex);
  const ink = inkHex.trim();
  if (!accentRgb || !pageRgb || !inkRgb) {
    return ink;
  }
  if (contrastRatio(accentRgb, pageRgb) >= MIN_LINE_CONTRAST) {
    return accent;
  }
  return ink;
}

export type ApiErrorBody = {
  error: {
    code: string;
    message: string;
  };
};

export const MODULE_STATUSES = ["absent", "installed", "enabled", "disabled"] as const;
export type ModuleStatus = (typeof MODULE_STATUSES)[number];
export type ModuleCommand = "enable" | "disable";

export function moduleTransition(status: ModuleStatus, command: ModuleCommand): ModuleStatus {
  if (command === "disable") {
    return status === "absent" ? "absent" : "disabled";
  }
  return "enabled";
}

export function enableWritesInstalledFirst(status: ModuleStatus): boolean {
  return status === "absent";
}

export type ListQuery = {
  cursor?: string | null;
  pageSize?: number;
};

export type CursorPage<T> = {
  items: T[];
  nextCursor: string | null;
};

export type StoredRecord = {
  id: string;
  body: unknown;
  updatedAt: string;
};

export type ModuleRecords = {
  list(query?: ListQuery): Promise<CursorPage<StoredRecord>>;
  get(recordId: string): Promise<StoredRecord | null>;
  put(recordId: string, body: unknown): Promise<StoredRecord>;
  remove(recordId: string): Promise<boolean>;
};

export type PageRow = {
  id: string;
  parentId: string | null;
  position: number;
};

export type BlockRow = {
  id: string;
  pageId: string;
  position: number;
  type: string;
  content: unknown;
};

export type DatabaseRow = {
  id: string;
};

export type DatabaseViewRow = {
  id: string;
  databaseId: string;
  type: string;
  config: unknown;
};

export type UserData = {
  moduleState(moduleId: ModuleId): Promise<ModuleStatus>;
  enable(moduleId: ModuleId, version: number): Promise<ModuleStatus>;
  disable(moduleId: ModuleId): Promise<ModuleStatus>;
  preference(): Promise<AccentPreference>;
  setAccent(accent: AccentHex | null): Promise<AccentPreference>;
  records(moduleId: ModuleId): ModuleRecords;
  listPages(query?: ListQuery): Promise<CursorPage<PageRow>>;
  listBlocks(pageId: string, query?: ListQuery): Promise<CursorPage<BlockRow>>;
  listDatabases(query?: ListQuery): Promise<CursorPage<DatabaseRow>>;
  listDatabaseViews(databaseId: string, query?: ListQuery): Promise<CursorPage<DatabaseViewRow>>;
};

export type CardModel = {
  value: string;
  lines: [] | [string] | [string, string] | [string, string, string];
};

export type UserModuleTx = ModuleRecords;

export type ModuleCtx = {
  records: ModuleRecords;
};

// shortcut: page and settings handles stay unknown until week 2 renders them
export type PageHandle = unknown;
export type SettingsHandle = unknown;

export type Manifest = {
  id: ModuleId;
  version: number;
  title: string;
  migrations: ReadonlyArray<(tx: UserModuleTx) => Promise<void>>;
  card?: (ctx: ModuleCtx) => Promise<CardModel>;
  sidebar?: { href: string; title: string };
  page?: (ctx: ModuleCtx) => PageHandle;
  settings?: (ctx: ModuleCtx) => SettingsHandle;
};
