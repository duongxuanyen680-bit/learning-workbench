import { REFUSALS, ValidationError } from "./errors";
import { parseRowId } from "./ids";
import { codePointLength, hasControlCharacter, isRecord, readRecord } from "./values";

declare const TextDecoder: {
  new (label?: string, options?: { fatal?: boolean }): { decode(input?: Uint8Array): string };
};

type ByteStream = {
  getReader(): {
    read(): Promise<{ done: boolean; value?: Uint8Array }>;
    cancel(reason?: unknown): Promise<void>;
  };
  cancel(reason?: unknown): Promise<void>;
};

export const MAX_FILE_BYTES = 104857600;
export const MAX_USER_FILE_BYTES = 5368709120;
export const MAX_FILE_NAME_LENGTH = 200;
export const PENDING_FILE_MS = 15 * 60 * 1000;
const MAX_SEARCH_QUERY = 80;
export const MAX_SEARCH_RESULTS = 20;
const MAX_LIKE_CODE_POINTS = 16;

const ZIP = [0x50, 0x4b, 0x03, 0x04];

type FileDisposition = "inline" | "attachment";
export type FileBlockType = "imageBlock" | "pdfBlock" | "fileBlock";

/** 一种可以上传的文件。extensions 的第一个是默认后缀，blockType 是它在页面里默认显示成的内容块。 */
type FileRule = {
  contentType: string;
  extensions: readonly string[];
  disposition: FileDisposition;
  blockType: FileBlockType;
  text: boolean;
  sniff: (head: Uint8Array) => boolean;
};

function starts(head: Uint8Array, bytes: readonly number[]): boolean {
  if (head.length < bytes.length) {
    return false;
  }
  for (let index = 0; index < bytes.length; index += 1) {
    if (head[index] !== bytes[index]) {
      return false;
    }
  }
  return true;
}

function asciiAt(head: Uint8Array, offset: number, text: string): boolean {
  if (head.length < offset + text.length) {
    return false;
  }
  for (let index = 0; index < text.length; index += 1) {
    if (head[offset + index] !== text.charCodeAt(index)) {
      return false;
    }
  }
  return true;
}

function zip(head: Uint8Array): boolean {
  return starts(head, ZIP);
}

function webp(head: Uint8Array): boolean {
  return asciiAt(head, 0, "RIFF") && asciiAt(head, 8, "WEBP");
}

const FILE_RULES: readonly FileRule[] = [
  { contentType: "application/pdf", extensions: ["pdf"], disposition: "inline", blockType: "pdfBlock", text: false, sniff: (head) => asciiAt(head, 0, "%PDF") },
  { contentType: "image/png", extensions: ["png"], disposition: "inline", blockType: "imageBlock", text: false, sniff: (head) => starts(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { contentType: "image/jpeg", extensions: ["jpg", "jpeg"], disposition: "inline", blockType: "imageBlock", text: false, sniff: (head) => starts(head, [0xff, 0xd8, 0xff]) },
  { contentType: "image/gif", extensions: ["gif"], disposition: "inline", blockType: "imageBlock", text: false, sniff: (head) => asciiAt(head, 0, "GIF87a") || asciiAt(head, 0, "GIF89a") },
  { contentType: "image/webp", extensions: ["webp"], disposition: "inline", blockType: "imageBlock", text: false, sniff: webp },
  { contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", extensions: ["docx"], disposition: "attachment", blockType: "fileBlock", text: false, sniff: zip },
  { contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", extensions: ["pptx"], disposition: "attachment", blockType: "fileBlock", text: false, sniff: zip },
  { contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", extensions: ["xlsx"], disposition: "attachment", blockType: "fileBlock", text: false, sniff: zip },
  { contentType: "text/plain", extensions: ["txt"], disposition: "attachment", blockType: "fileBlock", text: true, sniff: () => false },
  { contentType: "text/markdown", extensions: ["md", "markdown"], disposition: "attachment", blockType: "fileBlock", text: true, sniff: () => false },
];

const RULE_BY_TYPE = new Map(FILE_RULES.map((rule) => [rule.contentType, rule]));

export type ObjectBody = ByteStream | ArrayBuffer | Uint8Array;

export type StoredObject = {
  body: ByteStream;
  byteCount: number;
};

export type ObjectStore = {
  put(key: string, body: ObjectBody): Promise<void>;
  get(key: string): Promise<StoredObject | null>;
  delete(key: string): Promise<void>;
};

export type FileCreate = {
  name: string;
  contentType: string;
  byteCount: number;
  pageId: string | null;
};

export type FileMeta = {
  id: string;
  name: string;
  contentType: string;
  byteCount: number;
  pageId: string | null;
  status: "pending" | "ready";
  createdAt: string;
  updatedAt: string;
};

export type FileUploadSlot = {
  id: string;
  byteCount: number;
  expiresAt: number;
};

export type SearchQuery = {
  needle: string;
  mode: "like" | "match";
  pattern: string;
};

export type SearchHit = {
  kind: "page" | "block" | "file";
  id: string;
  pageId: string | null;
  title: string;
  snippet: string;
};

export function fileObjectKey(userId: string, fileId: string): string {
  return `${userId}/${fileId}`;
}

function parseFileName(value: unknown): string {
  if (typeof value !== "string") {
    throw new ValidationError("File name is invalid");
  }
  let name = "";
  for (const char of value) {
    if (!hasControlCharacter(char)) {
      name += char;
    }
  }
  const length = codePointLength(name);
  if (length < 1 || length > MAX_FILE_NAME_LENGTH) {
    throw new ValidationError("File name is invalid");
  }
  return name;
}

function declaredFileType(value: unknown): string {
  if (typeof value !== "string" || !RULE_BY_TYPE.has(value)) {
    throw new ValidationError(REFUSALS.fileType);
  }
  return value;
}

export function isTextFileType(contentType: string): boolean {
  return RULE_BY_TYPE.get(contentType)?.text === true;
}

function binaryHead(head: Uint8Array): boolean {
  for (const rule of FILE_RULES) {
    if (!rule.text && rule.sniff(head)) {
      return true;
    }
  }
  if (asciiAt(head, 0, "ID3")) {
    return true;
  }
  if (head.length >= 2 && head[0] === 0xff && (head[1] & 0xe0) === 0xe0) {
    return true;
  }
  if (asciiAt(head, 4, "ftyp")) {
    return true;
  }
  return false;
}

function markupHead(head: Uint8Array): boolean {
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(head);
  } catch {
    return false;
  }
  const start = text.replace(/^\uFEFF/, "").trimStart().toLowerCase();
  return (
    start.startsWith("<svg")
    || start.startsWith("<html")
    || start.startsWith("<!doctype")
    || start.startsWith("<script")
    || start.startsWith("<?xml")
  );
}

export function matchStoredType(declared: string, head: Uint8Array, textOk: boolean): string | null {
  const rule = RULE_BY_TYPE.get(declared);
  if (!rule) {
    return null;
  }
  if (rule.text) {
    if (!textOk || binaryHead(head) || markupHead(head)) {
      return null;
    }
    return rule.contentType;
  }
  if (!rule.sniff(head)) {
    return null;
  }
  return rule.contentType;
}

export function fileDisposition(contentType: string): FileDisposition {
  return RULE_BY_TYPE.get(contentType)?.disposition ?? "attachment";
}

export function fileReferenceAllowed(blockType: string, contentType: string): boolean {
  const own = RULE_BY_TYPE.get(contentType)?.blockType;
  return own !== undefined && (blockType === own || blockType === "fileBlock");
}

export function fileBlockTypeOf(contentType: string): FileBlockType {
  return RULE_BY_TYPE.get(contentType)?.blockType ?? "fileBlock";
}

export function fileExtensions(contentType: string): readonly string[] {
  return RULE_BY_TYPE.get(contentType)?.extensions ?? [];
}

/** 能放进这种内容块的文件类型。 */
export function contentTypesFor(blockType: FileBlockType): string[] {
  return FILE_RULES.map((rule) => rule.contentType).filter((contentType) => fileReferenceAllowed(blockType, contentType));
}

/** 先看文件名后缀，再看系统给出的类型，都不支持时返回 null。 */
export function uploadContentType(fileName: string, declared: string): string | null {
  const extension = /[^/\\]\.([^./\\]+)$/.exec(fileName)?.[1]?.toLowerCase();
  const rule = FILE_RULES.find((item) => extension !== undefined && item.extensions.includes(extension)) ?? RULE_BY_TYPE.get(declared);
  return rule?.contentType ?? null;
}

export function isFileBlockType(type: string): type is FileBlockType {
  return type === "imageBlock" || type === "fileBlock" || type === "pdfBlock";
}

export function fileBlockProps(props: Record<string, unknown>, content: unknown): {
  fileId: string;
  name: string;
  contentType: string;
} {
  if (content !== null) {
    throw new ValidationError("File reference is not allowed");
  }
  const keys = Object.keys(props);
  if (keys.length !== 3 || typeof props.fileId !== "string" || typeof props.name !== "string" || typeof props.contentType !== "string") {
    throw new ValidationError("File reference is not allowed");
  }
  return {
    fileId: parseRowId(props.fileId),
    name: props.name,
    contentType: props.contentType,
  };
}

function parseFileByteCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new ValidationError(REFUSALS.fileSize);
  }
  if (value > MAX_FILE_BYTES) {
    throw new ValidationError(REFUSALS.fileTooLarge);
  }
  if (value < 1) {
    throw new ValidationError(REFUSALS.fileSize);
  }
  return value;
}

export function parseFileCreate(value: unknown): FileCreate {
  const body = readRecord(value, "Invalid file");
  if (!("name" in body) || !("contentType" in body) || !("byteCount" in body)) {
    throw new ValidationError("Invalid file");
  }
  const name = parseFileName(body.name);
  const contentType = declaredFileType(body.contentType);
  const byteCount = parseFileByteCount(body.byteCount);
  const pageId = !("pageId" in body) || body.pageId === null ? null : parseRowId(body.pageId);
  return { name, contentType, byteCount, pageId };
}

export function extractBlockText(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  const parts: string[] = [];
  const visit = (value: unknown): void => {
    if (Array.isArray(value)) {
      for (const item of value) {
        visit(item);
      }
      return;
    }
    if (!value || typeof value !== "object") {
      return;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.text === "string") {
      parts.push(record.text);
    }
    for (const [key, item] of Object.entries(record)) {
      if (key === "text") {
        continue;
      }
      if (item && typeof item === "object") {
        visit(item);
      }
    }
  };
  visit(content);
  return parts.join("\n");
}

function likePattern(needle: string): string {
  const escaped = needle.replaceAll("\\", "\\\\").replaceAll("%", "\\%").replaceAll("_", "\\_");
  return `%${escaped}%`;
}

export function parseSearchQuery(value: string | null): SearchQuery {
  if (value === null || value === "") {
    throw new ValidationError("Search query is empty");
  }
  const chars = Array.from(value);
  if (chars.length > MAX_SEARCH_QUERY) {
    throw new ValidationError("Search query is too long");
  }
  if (chars.length <= 2) {
    if (chars.length > MAX_LIKE_CODE_POINTS) {
      throw new ValidationError("Search query is too long");
    }
    return { needle: value, mode: "like", pattern: likePattern(value) };
  }
  return { needle: value, mode: "match", pattern: `"${value.replaceAll('"', '""')}"` };
}

export function searchSnippet(text: string, needle: string): string {
  const chars = Array.from(text);
  const query = Array.from(needle);
  let start = 0;
  let found = -1;
  for (let index = 0; index + query.length <= chars.length; index += 1) {
    let same = true;
    for (let offset = 0; offset < query.length; offset += 1) {
      if (chars[index + offset] !== query[offset]) {
        same = false;
        break;
      }
    }
    if (same) {
      found = index;
      break;
    }
  }
  if (found >= 0) {
    start = Math.max(0, found - 20);
  }
  const end = found >= 0 ? Math.min(chars.length, found + query.length + 40) : Math.min(chars.length, 80);
  return chars.slice(start, end).join("");
}

export function indexText(text: string): string {
  return text;
}

export const MAX_FILE_TEXT_BYTES = 1_000_000;
const MAX_FILE_TEXT_CODE_POINTS = 100_000;

export type FileTextState = "pending" | "done" | "scanned" | "failed" | "none";

export type FileTextCommand =
  | { kind: "failed" }
  | { kind: "scanned" }
  | { kind: "text"; text: string };

function mediaType(contentType: string | null): string {
  if (contentType === null) {
    return "";
  }
  return contentType.split(";")[0]?.trim().toLowerCase() ?? "";
}

function decodeUtf8(bytes: Uint8Array): string {
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw new ValidationError("Text body is invalid");
  }
}

function failedCommand(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 1 && value.failed === true;
}

export function parseFileTextPost(contentType: string | null, bytes: Uint8Array): FileTextCommand {
  const media = mediaType(contentType);
  if (media === "application/json") {
    let parsed: unknown;
    try {
      parsed = JSON.parse(decodeUtf8(bytes));
    } catch (error) {
      if (error instanceof ValidationError) {
        throw error;
      }
      throw new ValidationError("Text body is invalid");
    }
    if (!failedCommand(parsed)) {
      throw new ValidationError("Text body is invalid");
    }
    return { kind: "failed" };
  }
  if (media !== "" && media !== "text/plain") {
    throw new ValidationError("Text body is invalid");
  }
  const decoded = decodeUtf8(bytes);
  const chars = Array.from(decoded);
  const text = chars.length > MAX_FILE_TEXT_CODE_POINTS ? chars.slice(0, MAX_FILE_TEXT_CODE_POINTS).join("") : decoded;
  if (text.trim() === "") {
    return { kind: "scanned" };
  }
  return { kind: "text", text };
}
