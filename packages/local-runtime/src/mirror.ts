import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { mkdir, open, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import type { UserData } from "@workbench/domain";

export interface MirrorWriter {
  schedule(): void;
  flush(): Promise<void>;
  close(): Promise<void>;
}

export interface MirrorWriterOptions {
  dataDir: string;
  data: UserData;
  debounceMs?: number;
}

const PAGE_PART = /^pages\/([A-Za-z0-9_-]{1,80})\.md$/;
const DATABASE_PART = /^databases\/([A-Za-z0-9_-]{1,80})\.csv$/;
const TEMP_PREFIX = ".tmp-";

interface MirrorFile {
  dir: string;
  name: string;
  text: string;
}

/** 整库导出与 exportWorkspace 同源：页面与数据库的集合、正文都由 DAL 决定。超过整库导出上限时退回抛错，由调用方记录。 */
async function collectMirrorFiles(data: UserData, root: string): Promise<MirrorFile[]> {
  const parts = await data.exportWorkspace(false);
  const files: MirrorFile[] = [];
  for (const part of parts) {
    if (!("text" in part)) {
      continue;
    }
    const page = PAGE_PART.exec(part.name);
    if (page) {
      files.push({ dir: join(root, "pages"), name: page[1] + ".md", text: part.text });
      continue;
    }
    const database = DATABASE_PART.exec(part.name);
    if (database) {
      files.push({ dir: join(root, "databases"), name: database[1] + ".csv", text: part.text });
    }
  }
  return files;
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

async function removeStale(dir: string, keep: ReadonlySet<string>): Promise<void> {
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const staleTemp = name.startsWith(TEMP_PREFIX);
    const staleEntry = (name.endsWith(".md") || name.endsWith(".csv")) && !keep.has(name);
    if (staleTemp || staleEntry) {
      await rm(join(dir, name), { force: true });
    }
  }
}

async function exportMirror(data: UserData, root: string): Promise<void> {
  const files = await collectMirrorFiles(data, root);
  const pagesDir = join(root, "pages");
  const databasesDir = join(root, "databases");
  await mkdir(pagesDir, { recursive: true });
  await mkdir(databasesDir, { recursive: true });
  const keepPages = new Set<string>();
  const keepDatabases = new Set<string>();
  for (const file of files) {
    await writeAtomic(file.dir, file.name, file.text);
    (file.dir === pagesDir ? keepPages : keepDatabases).add(file.name);
  }
  await removeStale(pagesDir, keepPages);
  await removeStale(databasesDir, keepDatabases);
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
