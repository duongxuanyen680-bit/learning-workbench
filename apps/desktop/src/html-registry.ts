import { randomUUID } from "node:crypto";
import { mkdir, readdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, isAbsolute, relative, resolve, sep } from "node:path";

export const HTML_REGISTRY_FILE = "html-registry.json";

export type HtmlEntryKind = "file" | "directory";

export interface HtmlEntry {
  id: string;
  kind: HtmlEntryKind;
  path: string;
  title: string;
  group: string;
  favorite: boolean;
}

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
  return entry.kind === "file" ? dirname(entry.path) : entry.path;
}

function escapesRoot(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

export async function validateEntryPath(
  candidate: unknown,
  expectedKind?: HtmlEntryKind,
): Promise<ValidatedEntryPath | null> {
  if (typeof candidate !== "string" || candidate.trim() === "" || !isAbsolute(candidate)) {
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
    if (expectedKind === "file") {
      return null;
    }
    return { kind: "directory", path: real, defaultTitle: basename(real) || real };
  }
  return null;
}

function parseEntry(raw: unknown): HtmlEntry | null {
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
    typeof entryPath !== "string" ||
    entryPath.trim() === "" ||
    !isAbsolute(entryPath) ||
    typeof title !== "string" ||
    title.trim() === "" ||
    typeof group !== "string" ||
    typeof favorite !== "boolean"
  ) {
    return null;
  }
  return {
    id,
    kind,
    path: resolve(entryPath),
    title: title.trim(),
    group: group.trim(),
    favorite,
  };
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
  if (root.version !== 1 || !Array.isArray(root.entries)) {
    return { entries: [], error: "HTML 展台清单版本不受支持，已按空列表打开" };
  }

  const seen = new Set<string>();
  const entries: HtmlEntry[] = [];
  for (const item of root.entries) {
    const entry = parseEntry(item);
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
  const payload = { version: 1 as const, entries };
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
    if (!info.isDirectory()) {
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
    let updated: HtmlEntry | null = null;
    await this.enqueue(async () => {
      const key = id.toLowerCase();
      const index = this.entries.findIndex((entry) => entry.id === key);
      if (index === -1) {
        return;
      }
      const current = this.entries[index]!;
      const nextEntry: HtmlEntry = {
        ...current,
        title: patch.title !== undefined ? patch.title.trim() : current.title,
        group: patch.group !== undefined ? patch.group.trim() : current.group,
        favorite: patch.favorite !== undefined ? patch.favorite : current.favorite,
      };
      const next = [...this.entries];
      next[index] = nextEntry;
      await writeHtmlRegistry(this.dataDir, next);
      this.setEntries(next, null);
      updated = nextEntry;
    });
    return updated === null ? null : describeHtmlEntry(updated);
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
