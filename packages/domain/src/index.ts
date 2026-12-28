import type { BlockDiff, PageBlock } from "./blocks";
import type {
  CellRequest,
  DatabaseCreate,
  DatabaseCreated,
  DatabaseDetail,
  DatabaseProperty,
  DatabaseQueryRow,
  PageDatabaseLink,
  PropertyCreate,
  PropertyPatch,
  ViewConfig,
} from "./databases";
import type { FileCreate, FileMeta, FileTextCommand, FileTextState, FileUploadSlot, ObjectStore, SearchHit, SearchQuery } from "./files";
import type {
  ReviewAnswer,
  ReviewItem,
  ReviewItemCreate,
  ReviewLibraryCreated,
  ReviewLibraryPatch,
  ReviewLibraryView,
  ReviewLog,
  ReviewLogId,
  ReviewQueue,
  ReviewSessionId,
  ReviewSummary,
  SubjectId,
} from "./review";
import type { GoalRecord, GoalValue, StoredSubject, SubjectDeleteResult, SubjectList, SubjectName, SubjectPatch } from "./subjects";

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
export const MAX_PAGE_TITLE_LENGTH = 2000;
export const MAX_PAGE_ICON_LENGTH = 32;
export const TRASH_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

export { sortKeyBetween } from "./sort-key";
export {
  BLOCK_TYPES,
  MAX_BLOCK_DIFF_BYTES,
  MAX_BLOCK_OPS,
  MAX_LOCAL_BLOCK_OPS,
  mentionPageIds,
  parseBlockDiff,
  planBlockDiff,
  readBlockContent,
} from "./blocks";
export {
  MAX_OPTIONS,
  MAX_PROPERTIES,
  MAX_RELATION_LINKS,
  cellFromJson,
  configJson,
  encodeCell,
  orderRows,
  parseCellRequest,
  parseDatabaseCreate,
  parsePropertyCreate,
  parsePropertyPatch,
  parseRowCreate,
  parseRowTitle,
  filterOperators,
  isPropertyType,
  isViewType,
  parseIdempotencyKey,
  appendViewFilter,
  parseViewConfig,
  propertyWritable,
  removeViewFilterLeaf,
  replaceViewFilterLeaf,
  propertyConfigJson,
  readPropertyConfig,
  readPropertyOptions,
  readViewConfig,
  toPublicRow,
  viewJson,
  viewWithoutProperty,
} from "./databases";
export {
  MAX_FILE_BYTES,
  MAX_FILE_NAME_LENGTH,
  MAX_FILE_TEXT_BYTES,
  MAX_FILE_TEXT_CODE_POINTS,
  MAX_LIKE_CODE_POINTS,
  MAX_SEARCH_QUERY,
  MAX_SEARCH_RESULTS,
  MAX_USER_FILE_BYTES,
  PENDING_FILE_MS,
  declaredFileType,
  extractBlockText,
  fileBlockProps,
  fileDisposition,
  fileObjectKey,
  fileReferenceAllowed,
  indexText,
  isFileBlockType,
  isTextFileType,
  matchStoredType,
  parseFileByteCount,
  parseFileCreate,
  parseFileName,
  parseFileTextPost,
  parseSearchQuery,
  searchSnippet,
} from "./files";
export {
  CSV_EXPORT_NOTE,
  MAX_CSV_COLUMNS,
  MAX_CSV_ROWS,
  MAX_IMPORT_TEXT_BYTES,
  csvColumnNames,
  databaseToCsv,
  planCsvImport,
} from "./csv";
export { readZipEntries, storeZip, zipSafeSegment } from "./zip";
export type { CsvPlannedCell, CsvPlannedRow } from "./csv";
export {
  MAX_MARKDOWN_REQUEST_BYTES,
  markdownToPage,
  pageToMarkdown,
  parseMarkdownImport,
} from "./markdown";
export type { MarkdownDraft, MarkdownSourceBlock } from "./markdown";
export type {
  BlockDelete,
  BlockDiff,
  BlockSnapshot,
  BlockType,
  BlockUpsert,
  PageBlock,
  PlannedDelete,
  PlannedUpsert,
} from "./blocks";
export type {
  CellRequest,
  DatabaseCreate,
  DatabaseCreated,
  DatabaseDetail,
  DatabaseProperty,
  DatabaseQueryRow,
  EncodedCell,
  FormulaConfig,
  FormulaErrorCode,
  FilterGroup,
  FilterNode,
  LoadedRow,
  OptionDraft,
  Placement,
  PropertyCreate,
  PropertyPatch,
  PropertyType,
  RelationConfig,
  RelationLink,
  RollupConfig,
  RollupFn,
  PageDatabaseLink,
  PublicCell,
  RowCreate,
  PublicOption,
  ViewConfig,
  ViewFilter,
  ViewSort,
  ViewType,
} from "./databases";
export type {
  FileCreate,
  FileDisposition,
  FileGroup,
  FileMeta,
  FileTextCommand,
  FileTextState,
  FileUploadSlot,
  ObjectBody,
  ObjectStore,
  SearchHit,
  SearchQuery,
  StoredObject,
} from "./files";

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
  readonly code: string;

  constructor(message: string, code = "VALIDATION_ERROR") {
    super(message);
    this.name = "ValidationError";
    this.code = code;
  }
}

export {
  MAX_FORMULA_HOPS,
  MAX_FORMULA_NESTING,
  MAX_FORMULA_NODES,
  MAX_FORMULA_SOURCE,
  MAX_FORMULA_STRING,
  calendarDay,
  compileFormula,
  displayFormula,
  evaluateFormula,
  formulaHasCycle,
  formulaPropIds,
  projectComputedCells,
} from "./formula";
export type { FormulaCell, FormulaDatabase, FormulaRow } from "./formula";
export {
  DEFAULT_DAILY_CAP,
  DEFAULT_LADDER,
  buildReviewSeed,
  dueItems,
  libraryView,
  parseAnswer,
  parseLadder,
  parseLibraryPatch,
  parseReviewCreate,
  parseReviewSubject,
  parseUndo,
  scheduleForgot,
  scheduleOpen,
  scheduleRemember,
  summarize,
  takeQueue,
  todayTaipei,
} from "./review";
export {
  isUncategorized,
  nameOf,
  parseGoal,
  parseSubjectCreate,
  parseSubjectPatch,
  presentSubject,
  swatchFor,
} from "./subjects";
export type {
  GoalRecord,
  GoalValue,
  ManualSwatch,
  StoredSubject,
  SubjectColorKey,
  SubjectDeleteResult,
  SubjectList,
  SubjectName,
  SubjectPaint,
  SubjectPatch,
  SubjectPublic,
} from "./subjects";
export type {
  CauseKey,
  Ladder,
  ReviewAnswer,
  ReviewItem,
  ReviewItemCreate,
  ReviewItemId,
  ReviewKind,
  ReviewLibraryCreated,
  ReviewLibraryPatch,
  ReviewLibraryView,
  ReviewLog,
  ReviewLogId,
  ReviewQueue,
  ReviewResult,
  ReviewSeed,
  ReviewSessionId,
  ReviewStatus,
  ReviewSummary,
  SubjectId,
  TaipeiDate,
} from "./review";

export class ConflictError extends Error {
  readonly code = "CONFLICT";

  constructor(message: string) {
    super(message);
    this.name = "ConflictError";
  }
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

export function parseRowId(value: unknown): string {
  if (typeof value !== "string" || !ROW_ID_PATTERN.test(value)) {
    throw new ValidationError("Invalid id");
  }
  return value;
}

export function parsePageTitle(value: unknown): string {
  if (typeof value !== "string") {
    throw new ValidationError("Title must be a string");
  }
  if (codePointLength(value) > MAX_PAGE_TITLE_LENGTH) {
    throw new ValidationError("Title is too long");
  }
  return value;
}

export function parsePageIcon(value: unknown): string | null {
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

export type TemplateKind = "page" | "database";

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

export type InsertTemplate = {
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

function readRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError("Invalid page");
  }
  return value as Record<string, unknown>;
}

export function parsePageCreate(value: unknown): PageCreate {
  const body = readRecord(value);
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
  const body = readRecord(value);
  if (!("templateId" in body) || !("afterBlockId" in body)) {
    throw new ValidationError("Invalid insert");
  }
  return {
    templateId: parseRowId(body.templateId),
    afterBlockId: body.afterBlockId === null ? null : parseRowId(body.afterBlockId),
  };
}

export function parseTemplateCreate(value: unknown): TemplateCreate {
  const body = readRecord(value);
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
  const body = readRecord(value);
  if (body.source !== "auto" && body.source !== "manual") {
    throw new ValidationError("Invalid snapshot");
  }
  return body.source;
}

export function parsePagePatch(value: unknown): PagePatch {
  const body = readRecord(value);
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
  const body = readRecord(value);
  if (!("parentId" in body)) {
    throw new ValidationError("parentId is required");
  }
  const parentId = body.parentId === null ? null : parseRowId(body.parentId);
  const beforeId = !("beforeId" in body) || body.beforeId === null ? null : parseRowId(body.beforeId);
  return { parentId, beforeId };
}

export function parseFavoritePlace(value: unknown): { beforeId: string | null } {
  const body = readRecord(value);
  const beforeId = !("beforeId" in body) || body.beforeId === null ? null : parseRowId(body.beforeId);
  return { beforeId };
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

export function parseChangesSince(value: string | null): number {
  if (value === null || !/^(0|[1-9][0-9]*)$/.test(value)) {
    throw new ValidationError("since must be a non-negative integer");
  }
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) {
    throw new ValidationError("since must be a non-negative integer");
  }
  return parsed;
}

export function parseWorkspaceExport(value: unknown): boolean {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError("Export request must be an object");
  }
  const body = value as { includeFiles?: unknown };
  if (!("includeFiles" in body)) {
    return true;
  }
  if (typeof body.includeFiles !== "boolean") {
    throw new ValidationError("includeFiles must be a boolean");
  }
  return body.includeFiles;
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
  unfiltered?: boolean;
};

export type CursorPage<T> = {
  items: T[];
  nextCursor: string | null;
};

export type ChangeKind = "block" | "file" | "page";

export type ChangeRow = {
  kind: ChangeKind;
  id: string;
  updatedAt: string;
  deleted: boolean;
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

export type WorkspaceExportPart =
  | { name: string; text: string }
  | { name: string; r2Key: string };

export type UserData = {
  moduleState(moduleId: ModuleId): Promise<ModuleStatus>;
  enable(moduleId: ModuleId, version: number): Promise<ModuleStatus>;
  disable(moduleId: ModuleId): Promise<ModuleStatus>;
  preference(): Promise<AccentPreference>;
  setAccent(accent: AccentHex | null): Promise<AccentPreference>;
  records(moduleId: ModuleId): ModuleRecords;
  listPages(query?: ListQuery): Promise<CursorPage<PageRow>>;
  listPageTree(query?: ListQuery): Promise<CursorPage<LivePage>>;
  listFavoritePages(query?: ListQuery): Promise<CursorPage<LivePage>>;
  listTrash(query?: ListQuery): Promise<CursorPage<TrashPage>>;
  listTrashBlocks(): Promise<TrashBlock[]>;
  restoreTrashBlock(id: string): Promise<TrashBlock | null>;
  purgeTrashBlock(id: string): Promise<boolean>;
  getPage(id: string): Promise<LivePage | null>;
  pageMarkdown(pageId: string): Promise<{ markdown: string; filename: string } | null>;
  importMarkdown(markdown: string, parentId: string | null, createKey: string | null): Promise<LivePage | null>;
  duplicatePage(pageId: string): Promise<LivePage | null>;
  createPage(input: PageCreate, createKey?: string | null): Promise<LivePage | null>;
  createTemplate(input: TemplateCreate, createKey?: string | null): Promise<TemplateCreated | null>;
  savePageAsTemplate(pageId: string, createKey: string | null): Promise<TemplateCreated | null>;
  insertTemplate(pageId: string, templateId: string, afterBlockId: string | null, createKey: string): Promise<{ blockIds: string[] } | null>;
  listTemplates(filter: { kind: "page" } | { databaseId: string }, query?: ListQuery): Promise<CursorPage<TemplateSummary>>;
  listBacklinks(pageId: string, query?: ListQuery): Promise<CursorPage<Backlink> | null>;
  listSnapshots(pageId: string, query?: ListQuery): Promise<CursorPage<SnapshotHead> | null>;
  createSnapshot(pageId: string, source: SnapshotSource): Promise<SnapshotSaved | null>;
  getSnapshot(pageId: string, snapshotId: string, query?: ListQuery): Promise<SnapshotDetail | null>;
  restoreSnapshot(pageId: string, snapshotId: string): Promise<boolean>;
  updatePage(id: string, patch: PagePatch): Promise<LivePage | null>;
  movePage(id: string, move: PageMove): Promise<LivePage | null>;
  favoritePage(id: string, beforeId: string | null): Promise<LivePage | null>;
  unfavoritePage(id: string): Promise<LivePage | null>;
  trashPage(id: string): Promise<boolean>;
  restorePage(id: string): Promise<LivePage | null>;
  purgePage(id: string): Promise<boolean>;
  purgeExpired(): Promise<void>;
  listBlocks(pageId: string, query?: ListQuery): Promise<CursorPage<BlockRow>>;
  listPageBlocks(pageId: string, query?: ListQuery): Promise<CursorPage<PageBlock> | null>;
  applyBlockDiff(pageId: string, diff: BlockDiff): Promise<PageBlock[] | null>;
  listDatabases(query?: ListQuery): Promise<CursorPage<DatabaseRow>>;
  listVisibleDatabases(query?: ListQuery): Promise<CursorPage<{ id: string; pageId: string; title: string }>>;
  listDatabaseViews(databaseId: string, query?: ListQuery): Promise<CursorPage<DatabaseViewRow>>;
  createDatabase(input: DatabaseCreate): Promise<DatabaseCreated | null>;
  getDatabase(id: string): Promise<DatabaseDetail | null>;
  pageDatabaseLink(pageId: string): Promise<PageDatabaseLink | null>;
  replaceDatabaseView(id: string, body: unknown): Promise<ViewConfig | null>;
  createDatabaseProperty(databaseId: string, input: PropertyCreate): Promise<DatabaseProperty | null>;
  updateDatabaseProperty(databaseId: string, propertyId: string, patch: PropertyPatch): Promise<DatabaseProperty | null>;
  deleteDatabaseProperty(databaseId: string, propertyId: string): Promise<boolean>;
  createDatabaseRow(databaseId: string, title: string, createKey: string | null, templateId: string | null): Promise<LivePage | null>;
  trashDatabaseRow(databaseId: string, pageId: string): Promise<boolean>;
  setDatabaseCell(databaseId: string, pageId: string, input: CellRequest): Promise<DatabaseQueryRow | null>;
  queryDatabase(databaseId: string, query?: ListQuery): Promise<CursorPage<DatabaseQueryRow> | null>;
  databaseCsv(databaseId: string): Promise<{ csv: string; note: string } | null>;
  exportWorkspace(includeFiles: boolean): Promise<WorkspaceExportPart[]>;
  listChanges(since: number, query?: ListQuery): Promise<CursorPage<ChangeRow>>;
  importDatabaseCsv(databaseId: string, csv: string, createKey: string): Promise<{ rowIds: string[] } | null>;
  reserveFile(input: FileCreate): Promise<FileUploadSlot | null>;
  fileSlot(id: string): Promise<FileSlot | null>;
  markFileReady(id: string, contentType: string): Promise<FileMeta | null>;
  getFile(id: string): Promise<FileMeta | null>;
  listFiles(query?: ListQuery): Promise<CursorPage<FileMeta>>;
  removeFile(id: string): Promise<boolean>;
  getFileTextState(id: string): Promise<FileTextState | null>;
  saveFileText(id: string, command: FileTextCommand): Promise<Exclude<FileTextState, "none" | "pending"> | "missing" | "not-pdf">;
  expirePendingFile(id: string): Promise<boolean>;
  search(query: SearchQuery): Promise<SearchHit[]>;
  workspaceFiles(): Promise<WorkspaceFile[]>;
  ensureReviewLibrary(): Promise<ReviewLibraryCreated>;
  getReviewLibrary(): Promise<ReviewLibraryView | null>;
  patchReviewLibrary(patch: ReviewLibraryPatch): Promise<ReviewLibraryView | null>;
  createReviewItem(input: ReviewItemCreate): Promise<ReviewItem | null>;
  listReviewItems(uncategorized?: boolean): Promise<ReviewItem[]>;
  getReviewItem(id: string): Promise<ReviewItem | null>;
  patchReviewSubject(id: string, subjectId: SubjectId | null): Promise<ReviewItem | null>;
  trashReviewItem(id: string): Promise<ReviewItem | null>;
  restoreReviewItem(id: string): Promise<ReviewItem | null>;
  purgeReviewItem(id: string): Promise<boolean>;
  rejoinReviewItem(id: string): Promise<ReviewItem | null>;
  openReviewSession(): Promise<ReviewSessionId>;
  answerReviewItem(id: string, answer: ReviewAnswer): Promise<{ item: ReviewItem; log: ReviewLog } | null>;
  listReviewLogs(): Promise<ReviewLog[]>;
  undoReview(sessionId: ReviewSessionId, logId: ReviewLogId): Promise<ReviewItem>;
  reviewSummary(): Promise<ReviewSummary | null>;
  reviewQueue(): Promise<ReviewQueue | null>;
  reviewDue(): Promise<ReviewItem[] | null>;
  listSubjects(): Promise<SubjectList>;
  getSubject(id: string): Promise<StoredSubject | null>;
  createSubject(input: SubjectName): Promise<StoredSubject>;
  patchSubject(id: string, patch: SubjectPatch): Promise<StoredSubject | null>;
  deleteSubject(id: string, moveToNone: boolean): Promise<SubjectDeleteResult | null>;
  getGoal(): Promise<GoalRecord | null>;
  putGoal(goal: GoalValue): Promise<GoalRecord | null>;
};

export type FileSlot = {
  state: "ready" | "pending" | "expired";
  byteCount: number;
  contentType: string;
  expiresAt: number | null;
  file: FileMeta;
};

export type WorkspaceFile = {
  id: string;
  byteCount: number;
  status: string;
  objectPresent: boolean;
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
