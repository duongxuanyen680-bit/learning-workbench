import { ValidationError, parseRowId } from "./errors";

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
export const MAX_SEARCH_QUERY = 80;
export const MAX_SEARCH_RESULTS = 20;
export const MAX_LIKE_CODE_POINTS = 16;

const ZIP = [0x50, 0x4b, 0x03, 0x04];

export type FileDisposition = "inline" | "attachment";
export type FileGroup = "image" | "pdf" | "file";

type FileRule = {
  contentType: string;
  disposition: FileDisposition;
  group: FileGroup;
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
  { contentType: "application/pdf", disposition: "inline", group: "pdf", text: false, sniff: (head) => asciiAt(head, 0, "%PDF") },
  { contentType: "image/png", disposition: "inline", group: "image", text: false, sniff: (head) => starts(head, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) },
  { contentType: "image/jpeg", disposition: "inline", group: "image", text: false, sniff: (head) => starts(head, [0xff, 0xd8, 0xff]) },
  { contentType: "image/gif", disposition: "inline", group: "image", text: false, sniff: (head) => asciiAt(head, 0, "GIF87a") || asciiAt(head, 0, "GIF89a") },
  { contentType: "image/webp", disposition: "inline", group: "image", text: false, sniff: webp },
  { contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document", disposition: "attachment", group: "file", text: false, sniff: zip },
  { contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation", disposition: "attachment", group: "file", text: false, sniff: zip },
  { contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", disposition: "attachment", group: "file", text: false, sniff: zip },
  { contentType: "text/plain", disposition: "attachment", group: "file", text: true, sniff: () => false },
  { contentType: "text/markdown", disposition: "attachment", group: "file", text: true, sniff: () => false },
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

function codePoints(value: string): string[] {
  return Array.from(value);
}

function isControl(code: number): boolean {
  return (code >= 0 && code <= 31) || code === 127 || (code >= 128 && code <= 159);
}

export function parseFileName(value: unknown): string {
  if (typeof value !== "string") {
    throw new ValidationError("File name is invalid");
  }
  let name = "";
  for (const char of value) {
    const code = char.codePointAt(0) ?? 0;
    if (!isControl(code)) {
      name += char;
    }
  }
  const length = codePoints(name).length;
  if (length < 1 || length > MAX_FILE_NAME_LENGTH) {
    throw new ValidationError("File name is invalid");
  }
  return name;
}

export function declaredFileType(value: unknown): string {
  if (typeof value !== "string" || !RULE_BY_TYPE.has(value)) {
    throw new ValidationError("File type is not allowed");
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
  const group = RULE_BY_TYPE.get(contentType)?.group;
  if (!group) {
    return false;
  }
  if (blockType === "fileBlock") {
    return true;
  }
  if (blockType === "imageBlock") {
    return group === "image";
  }
  if (blockType === "pdfBlock") {
    return group === "pdf";
  }
  return false;
}

export function isFileBlockType(type: string): boolean {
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

function readRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError("Invalid file");
  }
  return value as Record<string, unknown>;
}

export function parseFileByteCount(value: unknown): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new ValidationError("byteCount must be an integer from 1 to 100MB");
  }
  if (value > MAX_FILE_BYTES) {
    throw new ValidationError("File is larger than 100MB");
  }
  if (value < 1) {
    throw new ValidationError("byteCount must be an integer from 1 to 100MB");
  }
  return value;
}

export function parseFileCreate(value: unknown): FileCreate {
  const body = readRecord(value);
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
  const chars = codePoints(value);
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
  const chars = codePoints(text);
  const query = codePoints(needle);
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
export const MAX_FILE_TEXT_CODE_POINTS = 100_000;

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
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return false;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  return keys.length === 1 && keys[0] === "failed" && record.failed === true;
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
