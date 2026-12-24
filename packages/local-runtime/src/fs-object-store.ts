import { randomUUID } from "node:crypto";
import { mkdir, open, readFile, realpath, rename, rm, stat } from "node:fs/promises";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import type { ObjectBody, ObjectStore, StoredObject } from "@workbench/domain";

function invalidKey(key: string): Error {
  return new Error(`Invalid object key: ${JSON.stringify(key)}`);
}

// 百分号编码只多解一层；出现 ".." 段、分隔符或 NUL 的键一律拒绝，不区分是否编码。
function decodeOnce(key: string): string {
  if (!key.includes("%")) {
    return key;
  }
  try {
    return decodeURIComponent(key);
  } catch {
    throw invalidKey(key);
  }
}

function escapes(root: string, target: string): boolean {
  const rel = relative(root, target);
  return rel === "" || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel);
}

function resolveInside(root: string, key: string): string {
  if (typeof key !== "string" || key.length === 0) {
    throw invalidKey(key);
  }
  for (const candidate of new Set([key, decodeOnce(key)])) {
    if (candidate.includes("\0") || candidate.includes("\\") || isAbsolute(candidate) || /^[a-zA-Z]:/.test(candidate)) {
      throw invalidKey(key);
    }
    if (candidate.split("/").some((segment) => segment === "" || segment === "." || segment === "..")) {
      throw invalidKey(key);
    }
  }
  const target = resolve(root, key);
  if (escapes(root, target)) {
    throw invalidKey(key);
  }
  return target;
}

async function realRoot(root: string): Promise<string> {
  try {
    return await realpath(root);
  } catch {
    return root;
  }
}

// 符号链接可能把已存在的路径带出根目录；对最近的已存在祖先做 realpath 再比对。
async function assertNoSymlinkEscape(root: string, target: string, key: string): Promise<void> {
  let probe = target;
  for (;;) {
    try {
      const real = await realpath(probe);
      const base = await realRoot(root);
      if (real !== base && escapes(base, real)) {
        throw invalidKey(key);
      }
      return;
    } catch (error) {
      if (!isNotFound(error)) {
        throw error;
      }
      if (probe === root) {
        return;
      }
      const parent = dirname(probe);
      if (parent === probe) {
        return;
      }
      probe = parent;
    }
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && (error.code === "ENOENT" || error.code === "ENOTDIR");
}

async function locate(root: string, key: string): Promise<string> {
  const target = resolveInside(root, key);
  await assertNoSymlinkEscape(root, target, key);
  return target;
}

async function writeAll(path: string, body: ObjectBody): Promise<void> {
  const handle = await open(path, "wx");
  try {
    if (body instanceof Uint8Array) {
      await handle.writeFile(body);
    } else if (body instanceof ArrayBuffer) {
      await handle.writeFile(new Uint8Array(body));
    } else {
      const reader = body.getReader();
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) {
            break;
          }
          if (next.value && next.value.byteLength > 0) {
            await handle.writeFile(next.value);
          }
        }
      } finally {
        await reader.cancel().catch(() => undefined);
      }
    }
    await handle.sync();
  } finally {
    await handle.close();
  }
}

function streamOf(bytes: Uint8Array): StoredObject["body"] {
  return new Blob([bytes]).stream();
}

export function createFsObjectStore(blobsDir: string): ObjectStore {
  const root = resolve(blobsDir);
  return {
    async put(key, body) {
      const target = await locate(root, key);
      await mkdir(dirname(target), { recursive: true });
      const temp = resolve(dirname(target), `.tmp-${randomUUID()}`);
      try {
        await writeAll(temp, body);
        await rename(temp, target);
      } catch (error) {
        await rm(temp, { force: true });
        throw error;
      }
    },
    async get(key) {
      const target = await locate(root, key);
      let bytes: Uint8Array;
      try {
        const info = await stat(target);
        if (!info.isFile()) {
          return null;
        }
        bytes = await readFile(target);
      } catch (error) {
        if (isNotFound(error)) {
          return null;
        }
        throw error;
      }
      return { body: streamOf(bytes), byteCount: bytes.byteLength };
    },
    async delete(key) {
      const target = await locate(root, key);
      await rm(target, { force: true });
    },
  };
}
