import type { ObjectStore } from "@workbench/domain";

// TODO(M0 步骤 3/4): 测试壳与生产入口改接 createFsObjectStore 后删除本文件。
export function objectStore(bucket: Env["FILES"]): ObjectStore {
  return {
    async put(key, body) {
      await bucket.put(key, body as ArrayBuffer | Uint8Array | ReadableStream);
    },
    async get(key) {
      const stored = await bucket.get(key);
      if (!stored) {
        return null;
      }
      return { body: stored.body as ReadableStream<Uint8Array>, byteCount: stored.size };
    },
    async delete(key) {
      await bucket.delete(key);
    },
  };
}
