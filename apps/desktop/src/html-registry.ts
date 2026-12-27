import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";

export const HTML_REGISTRY_FILE = "html-registry.json";

export type HtmlEntryKind = "file" | "directory";
export type HtmlAuthMode = "file-only" | "companion-assets" | "directory";

export interface HtmlEntry {
  id: string;
  kind: HtmlEntryKind;
  path: string;
  title: string;
  group: string;
  favorite: boolean;
  authMode: HtmlAuthMode;
  allowedFiles: string[];
  assetsDir: string | null;
  allowDataAssets: boolean;
  allowForms: boolean;
  legacyAuthPending: boolean;
}

export interface HtmlAuthorizationPatch {
  mode?: "file-only" | "companion-assets";
  allowedFiles?: string[];
  assetsDir?: string | null;
  allowDataAssets?: boolean;
  allowForms?: boolean;
  confirmLegacy?: boolean;
}

export interface HtmlRelocateInput {
  path: string;
  trustConfirmed: boolean;
}

type EntryChangeResult<Code extends string> =
  | { ok: true; entry: HtmlEntryView }
  | { ok: false; code: "NOT_FOUND" | "INVALID_PATH" | Code; message: string };

export interface HtmlEntryView extends HtmlEntry {
  files: string[];
  missing: boolean;
}

export interface HtmlRegistryReadResult {
  entries: HtmlEntry[];
  error: string | null;
}

export interface ValidatedEntryPath {
  kind: HtmlEntryKind;
  path: string;
  defaultTitle: string;
}

const ENTRY_ID_RE = /^[a-z0-9-]+$/;

export function htmlRegistryPath(dataDir: string): string {
  return resolve(dataDir, HTML_REGISTRY_FILE);
}

export function isHtmlFileName(name: string): boolean {
  const ext = extname(name).toLowerCase();
  return ext === ".html" || ext === ".htm";
}

export function whitelistRootOf(entry: HtmlEntry): string {
  return entry.path;
}

export function isFilesystemRoot(dirPath: string): boolean {
  const absolute = resolve(dirPath);
  return dirname(absolute) === absolute;
}

export function normalizeComparePath(p: string): string {
  const path = p.replace(/^\\\\\?\\UNC\\/i, "\\\\").replace(/^\\\\\?\\/, "");
  return process.platform === "win32" ? path.toLowerCase() : path;
}

export function escapesRoot(root: string, target: string): boolean {
  const rel = relative(normalizeComparePath(root), normalizeComparePath(target));
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function isAbsolutePath(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && isAbsolute(value);
}

export async function validateEntryPath(
  candidate: unknown,
  expectedKind?: HtmlEntryKind,
): Promise<ValidatedEntryPath | null> {
  if (!isAbsolutePath(candidate)) {
    return null;
  }
  let real: string;
  let info;
  try {
    real = await realpath(resolve(candidate));
    info = await stat(real);
  } catch {
    return null;
  }
  if (info.isFile()) {
    if (expectedKind === "directory" || !isHtmlFileName(real)) {
      return null;
    }
    const ext = extname(real);
    const stem = basename(real, ext);
    return { kind: "file", path: real, defaultTitle: stem || basename(real) };
  }
  if (info.isDirectory()) {
    if (expectedKind === "file" || isFilesystemRoot(real)) {
      return null;
    }
    return { kind: "directory", path: real, defaultTitle: basename(real) || real };
  }
  return null;
}

function defaultAuthorization(kind: HtmlEntryKind, legacy = false) {
  const authMode: HtmlAuthMode = kind === "directory" ? "directory" : "file-only";
  return {
    authMode,
    allowedFiles: [] as string[],
    assetsDir: null,
    allowDataAssets: false,
    allowForms: false,
    legacyAuthPending: legacy && kind === "file",
  };
}

function parseEntry(raw: unknown, version: 1 | 2): HtmlEntry | null {
  if (typeof raw !== "object" || raw === null) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  const id = typeof obj.id === "string" ? obj.id.trim().toLowerCase() : "";
  const kind = obj.kind;
  const entryPath = obj.path;
  const title = obj.title;
  const group = obj.group;
  const favorite = obj.favorite;
  if (
    !ENTRY_ID_RE.test(id) ||
    (kind !== "file" && kind !== "directory") ||
    !isAbsolutePath(entryPath) ||
    (kind === "directory" && isFilesystemRoot(entryPath)) ||
    typeof title !== "string" ||
    title.trim() === "" ||
    typeof group !== "string" ||
    typeof favorite !== "boolean"
  ) {
    return null;
  }
  const entry: HtmlEntry = {
    id,
    kind,
    path: resolve(entryPath),
    title: title.trim(),
    group: group.trim(),
    favorite,
    ...defaultAuthorization(kind, version === 1),
  };
  if (version === 1) return entry;

  const { authMode, allowedFiles, assetsDir, allowDataAssets, allowForms, legacyAuthPending } = obj;
  if (
    !Array.isArray(allowedFiles) || !allowedFiles.every(isAbsolutePath) ||
    (assetsDir !== null && (!isAbsolutePath(assetsDir) || isFilesystemRoot(assetsDir))) ||
    typeof allowDataAssets !== "boolean" || typeof allowForms !== "boolean" ||
    typeof legacyAuthPending !== "boolean"
  ) return null;

  const hasGrants = allowedFiles.length > 0 || assetsDir !== null;
  const expectedMode = kind === "directory" ? "directory" : hasGrants ? "companion-assets" : "file-only";
  if (authMode !== expectedMode ||
      (kind === "directory" && (hasGrants || legacyAuthPending)) ||
      (legacyAuthPending && (hasGrants || allowDataAssets || allowForms))) return null;
  return { ...entry, authMode: expectedMode, allowedFiles, assetsDir, allowDataAssets, allowForms, legacyAuthPending };
}

export async function readHtmlRegistry(dataDir: string): Promise<HtmlRegistryReadResult> {
  const filePath = htmlRegistryPath(dataDir);
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { entries: [], error: null };
    }
    return { entries: [], error: "没能读取 HTML 展台清单，已按空列表打开" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { entries: [], error: "HTML 展台清单格式损坏，已按空列表打开" };
  }

  if (typeof parsed !== "object" || parsed === null) {
    return { entries: [], error: "HTML 展台清单结构无效，已按空列表打开" };
  }
  const root = parsed as Record<string, unknown>;
  if ((root.version !== 1 && root.version !== 2) || !Array.isArray(root.entries)) {
    return { entries: [], error: "HTML 展台清单版本不受支持，已按空列表打开" };
  }

  const seen = new Set<string>();
  const entries: HtmlEntry[] = [];
  for (const item of root.entries) {
    const entry = parseEntry(item, root.version);
    if (entry === null || seen.has(entry.id)) {
      return { entries: [], error: "HTML 展台清单包含无效条目，已按空列表打开" };
    }
    seen.add(entry.id);
    entries.push(entry);
  }
  return { entries, error: null };
}

export async function writeHtmlRegistry(dataDir: string, entries: readonly HtmlEntry[]): Promise<void> {
  await mkdir(dataDir, { recursive: true });
  const target = htmlRegistryPath(dataDir);
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  const payload = { version: 2 as const, entries };
  try {
    await writeFile(temp, `${JSON.stringify(payload, null, 2)}\n`, { encoding: "utf8", flush: true });
    await rename(temp, target);
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function scanDirectoryHtmlFiles(
  realRoot: string,
  dir: string,
  visitedDirs: Set<string>,
  collected: string[],
): Promise<void> {
  let items;
  try {
    items = await readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const item of items) {
    if (item.name.startsWith(".")) {
      continue;
    }
    const candidate = resolve(dir, item.name);
    let realTarget: string;
    let info;
    try {
      realTarget = await realpath(candidate);
      if (escapesRoot(realRoot, realTarget)) {
        continue;
      }
      info = await stat(realTarget);
    } catch {
      continue;
    }
    if (info.isDirectory()) {
      if (visitedDirs.has(realTarget)) {
        continue;
      }
      visitedDirs.add(realTarget);
      await scanDirectoryHtmlFiles(realRoot, realTarget, visitedDirs, collected);
    } else if (info.isFile() && isHtmlFileName(item.name)) {
      const rel = relative(realRoot, realTarget).split(sep).join("/");
      collected.push(rel);
    }
  }
}

export async function describeHtmlEntry(entry: HtmlEntry): Promise<HtmlEntryView> {
  if (entry.kind === "file") {
    try {
      const info = await stat(entry.path);
      if (!info.isFile()) {
        return { ...entry, files: [], missing: true };
      }
      return { ...entry, files: [basename(entry.path)], missing: false };
    } catch {
      return { ...entry, files: [], missing: true };
    }
  }

  let realRoot: string;
  try {
    realRoot = await realpath(entry.path);
    const info = await stat(realRoot);
    if (!info.isDirectory() || isFilesystemRoot(realRoot) ||
        normalizeComparePath(realRoot) !== normalizeComparePath(entry.path)) {
      return { ...entry, files: [], missing: true };
    }
  } catch {
    return { ...entry, files: [], missing: true };
  }

  const collected: string[] = [];
  await scanDirectoryHtmlFiles(realRoot, realRoot, new Set([realRoot]), collected);
  collected.sort((a, b) => a.localeCompare(b));
  return { ...entry, files: collected, missing: false };
}

export function isHtmlAuthorizationPatch(value: unknown): value is HtmlAuthorizationPatch {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  const fields = Object.entries(value);
  return fields.length > 0 && fields.every(([key, item]) => {
    switch (key) {
      case "mode": return item === "file-only" || item === "companion-assets";
      case "allowedFiles": return Array.isArray(item) && item.every((path) => typeof path === "string");
      case "assetsDir": return item === null || typeof item === "string";
      case "allowDataAssets":
      case "allowForms":
      case "confirmLegacy": return typeof item === "boolean";
      default: return false;
    }
  });
}

async function validateCompanionFiles(paths: string[]): Promise<string[] | null> {
  const files = new Map<string, string>();
  try {
    for (const path of paths) {
      if (!isAbsolutePath(path)) return null;
      const real = await realpath(path);
      if (!(await stat(real)).isFile()) return null;
      files.set(normalizeComparePath(real), real);
    }
  } catch {
    return null;
  }
  return [...files.values()];
}

export class HtmlRegistryStore {
  private dataDir = "";
  private entries: HtmlEntry[] = [];
  private loadError: string | null = null;
  private byId = new Map<string, HtmlEntry>();
  private writeChain: Promise<unknown> = Promise.resolve();

  private setEntries(entries: HtmlEntry[], error: string | null): void {
    this.entries = entries;
    this.loadError = error;
    this.byId = new Map(entries.map((entry) => [entry.id, entry]));
  }

  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const next = this.writeChain.then(task, task);
    this.writeChain = next.catch(() => undefined);
    return next;
  }

  async load(dataDir: string): Promise<void> {
    await this.enqueue(async () => {
      this.dataDir = resolve(dataDir);
      const result = await readHtmlRegistry(this.dataDir);
      this.setEntries(result.entries, result.error);
    });
  }

  get(id: string): HtmlEntry | null {
    return this.byId.get(id.toLowerCase()) ?? null;
  }

  has(id: string): boolean {
    return this.byId.has(id.toLowerCase());
  }

  async listViews(): Promise<{ entries: HtmlEntryView[]; error: string | null }> {
    const views = await Promise.all(this.entries.map((entry) => describeHtmlEntry(entry)));
    return { entries: views, error: this.loadError };
  }

  async add(input: {
    path: string;
    kind?: HtmlEntryKind;
    title?: string;
    group?: string;
    favorite?: boolean;
  }): Promise<HtmlEntryView | null> {
    const validated = await validateEntryPath(input.path, input.kind);
    if (validated === null) {
      return null;
    }
    const title = typeof input.title === "string" && input.title.trim() !== ""
      ? input.title.trim()
      : validated.defaultTitle;
    const group = typeof input.group === "string" ? input.group.trim() : "";
    const favorite = input.favorite === true;
    const entry: HtmlEntry = {
      id: randomUUID().toLowerCase(),
      kind: validated.kind,
      path: validated.path,
      title,
      group,
      favorite,
      ...defaultAuthorization(validated.kind),
    };
    await this.enqueue(async () => {
      const next = [...this.entries, entry];
      await writeHtmlRegistry(this.dataDir, next);
      this.setEntries(next, null);
    });
    return describeHtmlEntry(entry);
  }

  async update(
    id: string,
    patch: { title?: string; group?: string; favorite?: boolean },
  ): Promise<HtmlEntryView | null> {
    const updated = await this.enqueue(async () => {
      const current = this.get(id);
      if (!current) return null;
      return this.replace({
        ...current,
        title: patch.title !== undefined ? patch.title.trim() : current.title,
        group: patch.group !== undefined ? patch.group.trim() : current.group,
        favorite: patch.favorite !== undefined ? patch.favorite : current.favorite,
      });
    });
    return updated === null ? null : describeHtmlEntry(updated);
  }

  private async replace(entry: HtmlEntry): Promise<HtmlEntry> {
    const next = this.entries.map((item) => item.id === entry.id ? entry : item);
    await writeHtmlRegistry(this.dataDir, next);
    this.setEntries(next, null);
    return entry;
  }

  async updateAuthorization(id: string, patch: HtmlAuthorizationPatch): Promise<EntryChangeResult<"INVALID_INPUT">> {
    return this.enqueue<EntryChangeResult<"INVALID_INPUT">>(async () => {
      const current = this.get(id);
      if (!current) return { ok: false, code: "NOT_FOUND", message: "未找到该展台项目" };
      const files = patch?.allowedFiles;
      if (current.kind === "file" && Array.isArray(files) && !files.every(isAbsolutePath)) {
        return { ok: false, code: "INVALID_PATH", message: "伴随文件路径无效" };
      }
      if (!isHtmlAuthorizationPatch(patch)) {
        return { ok: false, code: "INVALID_INPUT", message: "无效的授权设置" };
      }
      const next = {
        ...current,
        allowDataAssets: patch.allowDataAssets ?? current.allowDataAssets,
        allowForms: patch.allowForms ?? current.allowForms,
      };
      if (current.kind === "directory") {
        if (patch.mode !== undefined || patch.allowedFiles !== undefined || patch.assetsDir !== undefined) {
          return { ok: false, code: "INVALID_INPUT", message: "目录条目不支持单文件授权设置" };
        }
      } else {
        if (patch.mode === "file-only") {
          if (patch.allowedFiles?.length || patch.assetsDir != null) {
            return { ok: false, code: "INVALID_INPUT", message: "仅授权当前文件时不能添加伴随资源" };
          }
          next.allowedFiles = [];
          next.assetsDir = null;
        }
        if (files !== undefined) {
          const validated = await validateCompanionFiles(files);
          if (!validated) return { ok: false, code: "INVALID_PATH", message: "伴随文件路径无效" };
          next.allowedFiles = validated;
        }
        if (patch.assetsDir === null) {
          next.assetsDir = null;
        } else if (patch.assetsDir !== undefined) {
          const dir = await validateEntryPath(patch.assetsDir, "directory");
          if (!dir) return { ok: false, code: "INVALID_PATH", message: "资源目录路径无效" };
          next.assetsDir = dir.path;
        }
        next.authMode = next.allowedFiles.length > 0 || next.assetsDir !== null ? "companion-assets" : "file-only";
      }
      if (patch.confirmLegacy || Object.keys(patch).some((key) => key !== "confirmLegacy")) {
        next.legacyAuthPending = false;
      }
      await this.replace(next);
      return { ok: true, entry: await describeHtmlEntry(next) };
    });
  }

  async relocate(id: string, input: HtmlRelocateInput): Promise<EntryChangeResult<"CONFIRM_REQUIRED">> {
    return this.enqueue<EntryChangeResult<"CONFIRM_REQUIRED">>(async () => {
      const current = this.get(id);
      if (!current) return { ok: false, code: "NOT_FOUND", message: "未找到该展台项目" };
      if (input.trustConfirmed !== true) {
        return { ok: false, code: "CONFIRM_REQUIRED", message: "请确认新路径内容可信后再重定位" };
      }
      const validated = await validateEntryPath(input.path, current.kind);
      if (!validated) return { ok: false, code: "INVALID_PATH", message: "新路径无效或与原条目类型不符" };
      const next = await this.replace({
        ...current,
        ...defaultAuthorization(current.kind),
        path: validated.path,
        allowForms: current.allowForms,
      });
      return { ok: true, entry: await describeHtmlEntry(next) };
    });
  }

  async remove(id: string): Promise<boolean> {
    let removed = false;
    await this.enqueue(async () => {
      const key = id.toLowerCase();
      const next = this.entries.filter((entry) => entry.id !== key);
      if (next.length === this.entries.length) {
        return;
      }
      await writeHtmlRegistry(this.dataDir, next);
      this.setEntries(next, null);
      removed = true;
    });
    return removed;
  }
}
