import { ValidationError } from "./errors";
import { readRecord } from "./values";
import type { ModuleId } from "./ids";
import type { ModuleStatus, ModuleRecords } from "./modules";
import type { AccentPreference, AccentHex } from "./accent";
import type { ListQuery, CursorPage } from "./listing";
import type {
  PageRow,
  LivePage,
  TrashPage,
  TrashBlock,
  PageCreate,
  TemplateCreate,
  TemplateCreated,
  TemplateSummary,
  Backlink,
  SnapshotHead,
  SnapshotSource,
  SnapshotSaved,
  SnapshotDetail,
  PagePatch,
  PageMove,
} from "./pages";
import type { PageBlock, BlockDiff } from "./blocks";
import type {
  DatabaseCreate,
  DatabaseCreated,
  DatabaseDetail,
  PageDatabaseLink,
  ViewConfig,
  PropertyCreate,
  DatabaseProperty,
  PropertyPatch,
  CellRequest,
  DatabaseQueryRow,
} from "./databases";
import type { FileCreate, FileUploadSlot, FileMeta, FileTextState, FileTextCommand, SearchQuery, SearchHit } from "./files";
import type {
  ReviewLibraryCreated,
  ReviewLibraryView,
  ReviewLibraryPatch,
  ReviewItemCreate,
  ReviewItem,
  SubjectId,
  ReviewSessionId,
  ReviewAnswer,
  ReviewLog,
  ReviewLogId,
  ReviewSummary,
  ReviewQueue,
} from "./review";
import type {
  SubjectList,
  StoredSubject,
  SubjectName,
  SubjectPatch,
  SubjectDeleteResult,
  GoalRecord,
  GoalValue,
} from "./subjects";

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
  const body = readRecord(value, "Export request must be an object");
  if (!("includeFiles" in body)) {
    return true;
  }
  if (typeof body.includeFiles !== "boolean") {
    throw new ValidationError("includeFiles must be a boolean");
  }
  return body.includeFiles;
}

export type ChangeKind = "block" | "file" | "page";

export type ChangeRow = {
  kind: ChangeKind;
  id: string;
  updatedAt: string;
  deleted: boolean;
};

type BlockRow = {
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
