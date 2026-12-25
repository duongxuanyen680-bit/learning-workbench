import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, open, rename, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import type { DatabaseQueryRow, LivePage, UserData } from "@workbench/domain";

export interface MirrorWriter {
  schedule(): void;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export type MirrorDataSource = Pick<
  UserData,
  "listPageTree" | "pageMarkdown" | "listVisibleDatabases" | "databaseCsv" | "queryDatabase"
>;

export interface MirrorWriterOptions {
  dataDir: string;
  data: MirrorDataSource;
  debounceMs?: number;
}

export interface MirrorIndexPage {
  id: string;
  title: string;
  path: string;
}

export interface MirrorIndexDatabase {
  id: string;
  title: string;
  csv: string;
  rows: MirrorIndexPage[];
}

export interface MirrorIndex {
  pages: MirrorIndexPage[];
  databases: MirrorIndexDatabase[];
}

const PAGE_SIZE = 50;
const TEMP_PREFIX = ".tmp-";
const README_TEXT = [
  "# 工作台只读镜像（mirror/）",
  "",
  "此目录由本地工作台自动生成并维护，仅供外部工具只读检索，**请勿直接修改或回写此目录**（下一次保存会自动覆盖）。",
  "",
  "## 目录结构",
  "",
  "- `index.json`：页面、数据库及数据库行标题与相对路径映射，外部工具可按标题查找对应文件。",
  "- `pages/<pageId>.md`：普通笔记页面的 Markdown 正文（UTF-8，无 BOM）。",
  "- `databases/<databaseId>.csv`：数据库的表格快照（UTF-8，无 BOM）。",
  "- `databases/<databaseId>/rows/<rowId>.md`：数据库每一行对应页面的 Markdown 正文（UTF-8，无 BOM）。",
  "",
].join("\n");

interface MirrorFile {
  dir: string;
  name: string;
  text: string;
}

interface MirrorSnapshot {
  pages: MirrorFile[];
  databaseCsvs: MirrorFile[];
  databaseRows: Map<string, MirrorFile[]>;
  index: MirrorIndex;
}

async function listAllPages(data: MirrorDataSource): Promise<LivePage[]> {
  const items: LivePage[] = [];
  let cursor: string | null = null;
  do {
    const page = await data.listPageTree({ cursor, pageSize: PAGE_SIZE });
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return items;
}

async function listAllDatabases(data: MirrorDataSource): Promise<{ id: string; pageId: string; title: string }[]> {
  const items: { id: string; pageId: string; title: string }[] = [];
  let cursor: string | null = null;
  do {
    const page = await data.listVisibleDatabases({ cursor, pageSize: PAGE_SIZE });
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return items;
}

async function listAllDatabaseRows(data: MirrorDataSource, databaseId: string): Promise<DatabaseQueryRow[]> {
  const items: DatabaseQueryRow[] = [];
  let cursor: string | null = null;
  do {
    const page = await data.queryDatabase(databaseId, { unfiltered: true, pageSize: PAGE_SIZE, cursor });
    if (page === null) {
      return items;
    }
    items.push(...page.items);
    cursor = page.nextCursor;
  } while (cursor !== null);
  return items;
}

/** 分页遍历本地 SQLite：不受 exportWorkspace 的 200 条云端上限限制，同时导出数据库行正文与索引。 */
async function collectMirrorSnapshot(data: MirrorDataSource, root: string): Promise<MirrorSnapshot> {
  const pagesDir = join(root, "pages");
  const databasesDir = join(root, "databases");
  const pages: MirrorFile[] = [];
  const databaseCsvs: MirrorFile[] = [];
  const databaseRows = new Map<string, MirrorFile[]>();
  const index: MirrorIndex = { pages: [], databases: [] };

  for (const page of await listAllPages(data)) {
    const rendered = await data.pageMarkdown(page.id);
    if (rendered === null) continue;
    const name = page.id + ".md";
    pages.push({ dir: pagesDir, name, text: rendered.markdown });
    index.pages.push({ id: page.id, title: page.title, path: "pages/" + name });
  }

  for (const db of await listAllDatabases(data)) {
    const exported = await data.databaseCsv(db.id);
    if (exported === null) continue;
    const csvName = db.id + ".csv";
    databaseCsvs.push({ dir: databasesDir, name: csvName, text: exported.csv });

    const rowsDir = join(databasesDir, db.id, "rows");
    const rowFiles: MirrorFile[] = [];
    const indexRows: MirrorIndexPage[] = [];
    for (const row of await listAllDatabaseRows(data, db.id)) {
      const rendered = await data.pageMarkdown(row.id);
      if (rendered === null) continue;
      const rowName = row.id + ".md";
      rowFiles.push({ dir: rowsDir, name: rowName, text: rendered.markdown });
      indexRows.push({
        id: row.id,
        title: row.title,
        path: "databases/" + db.id + "/rows/" + rowName,
      });
    }
    if (rowFiles.length > 0) {
      databaseRows.set(db.id, rowFiles);
    }
    index.databases.push({
      id: db.id,
      title: db.title,
      csv: "databases/" + csvName,
      rows: indexRows,
    });
  }

  return { pages, databaseCsvs, databaseRows, index };
}

async function writeAtomic(dir: string, name: string, text: string): Promise<void> {
  const temp = join(dir, TEMP_PREFIX + randomUUID());
  try {
    const handle = await open(temp, "wx");
    try {
      await handle.writeFile(new TextEncoder().encode(text));
    } finally {
      await handle.close();
    }
    await rename(temp, join(dir, name));
  } catch (error) {
    await rm(temp, { force: true }).catch(() => undefined);
    throw error;
  }
}

async function isRegularFile(filePath: string): Promise<boolean> {
  try {
    return (await stat(filePath)).isFile();
  } catch {
    return false;
  }
}

async function removeStaleFiles(dir: string, keep: ReadonlySet<string>, extensions: readonly string[]): Promise<void> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const staleTemp = name.startsWith(TEMP_PREFIX);
    const staleEntry = extensions.some((ext) => name.endsWith(ext)) && !keep.has(name);
    if (!staleTemp && !staleEntry) continue;
    const full = join(dir, name);
    if (await isRegularFile(full)) {
      await rm(full, { force: true });
    }
  }
}

async function removeStaleDatabaseDirs(
  databasesDir: string,
  keepRowsByDb: ReadonlyMap<string, ReadonlySet<string>>,
): Promise<void> {
  let names: string[];
  try {
    names = readdirSync(databasesDir);
  } catch {
    return;
  }
  for (const name of names) {
    if (name.endsWith(".csv") || name.startsWith(TEMP_PREFIX)) continue;
    const dbDir = join(databasesDir, name);
    if (await isRegularFile(dbDir)) continue;
    const keepRows = keepRowsByDb.get(name);
    if (keepRows === undefined || keepRows.size === 0) {
      await rm(dbDir, { recursive: true, force: true });
      continue;
    }
    await removeStaleFiles(join(dbDir, "rows"), keepRows, [".md"]);
  }
}

async function exportMirror(data: MirrorDataSource, root: string): Promise<void> {
  const snapshot = await collectMirrorSnapshot(data, root);
  const pagesDir = join(root, "pages");
  const databasesDir = join(root, "databases");
  await mkdir(pagesDir, { recursive: true });
  await mkdir(databasesDir, { recursive: true });

  const keepPages = new Set<string>();
  for (const file of snapshot.pages) {
    await writeAtomic(file.dir, file.name, file.text);
    keepPages.add(file.name);
  }

  const keepDatabases = new Set<string>();
  for (const file of snapshot.databaseCsvs) {
    await writeAtomic(file.dir, file.name, file.text);
    keepDatabases.add(file.name);
  }

  const keepRowsByDb = new Map<string, Set<string>>();
  for (const [dbId, rowFiles] of snapshot.databaseRows) {
    const rowsDir = join(databasesDir, dbId, "rows");
    await mkdir(rowsDir, { recursive: true });
    const keepRows = new Set<string>();
    for (const file of rowFiles) {
      await writeAtomic(file.dir, file.name, file.text);
      keepRows.add(file.name);
    }
    keepRowsByDb.set(dbId, keepRows);
  }

  await writeAtomic(root, "README.md", README_TEXT);
  await writeAtomic(root, "index.json", JSON.stringify(snapshot.index, null, 2) + "\n");

  await removeStaleFiles(pagesDir, keepPages, [".md"]);
  await removeStaleFiles(databasesDir, keepDatabases, [".csv"]);
  await removeStaleDatabaseDirs(databasesDir, keepRowsByDb);
  await removeStaleFiles(root, new Set(["README.md", "index.json"]), []);
}

/**
 * 防抖只读镜像：schedule() 合并 debounceMs 内的写入；导出串行单飞，导出期间的新请求在本轮结束后补跑一轮。
 * close() 拒绝新的调度，取消定时器，把尚未导出的变更冲刷一次，并等正在进行的导出结束。
 */
export function createMirrorWriter(options: MirrorWriterOptions): MirrorWriter {
  const root = join(options.dataDir, "mirror");
  const debounceMs = options.debounceMs ?? 400;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let running: Promise<void> | null = null;
  let dirty = true;
  let closed = false;

  const cancelTimer = (): void => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const runPass = async (): Promise<void> => {
    try {
      await exportMirror(options.data, root);
    } catch (error) {
      console.error("[mirror] 导出失败，等待下一次写入重试", error);
    }
  };

  const start = (): Promise<void> => {
    if (running !== null) {
      return running;
    }
    running = (async () => {
      do {
        dirty = false;
        await runPass();
      } while (dirty && !closed);
      if (dirty && closed) {
        dirty = false;
        await runPass();
      }
    })().finally(() => {
      running = null;
      if (dirty && !closed) {
        void start();
      }
    });
    return running;
  };

  void start();

  const request = (): void => {
    cancelTimer();
    if (running !== null) {
      dirty = true;
      return;
    }
    void start();
  };

  const settle = async (): Promise<void> => {
    while (running !== null) {
      await running;
    }
  };

  return {
    schedule() {
      if (closed) {
        return;
      }
      cancelTimer();
      timer = setTimeout(() => {
        timer = null;
        if (!closed) {
          request();
        }
      }, debounceMs);
    },
    async flush() {
      if (!closed && (timer !== null || dirty)) {
        request();
      }
      await settle();
    },
    async close() {
      if (closed) {
        await settle();
        return;
      }
      const pending = timer !== null;
      closed = true;
      cancelTimer();
      if (pending) {
        dirty = true;
      }
      if (running === null && dirty) {
        void start();
      }
      await settle();
    },
  };
}
