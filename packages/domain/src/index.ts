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
