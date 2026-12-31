import { localStore } from "../platform/local-store";

// 几个窗口同时点“新建”时共用一个幂等键，服务器只建一行。
// localStorage 在每个窗口里有一份缓存，拿到锁也可能读到旧值。IndexedDB 的读写事务跨窗口排队，读到的一定是最新的。

const openClaims = localStore("workbench-claims", "rows");

async function change<T>(databaseId: string, next: (current: unknown, store: IDBObjectStore) => T): Promise<T> {
  const db = await openClaims();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction("rows", "readwrite");
    const store = tx.objectStore("rows");
    const read = store.get(databaseId);
    let result: T;
    read.onsuccess = () => {
      result = next(read.result, store);
    };
    tx.oncomplete = () => resolve(result);
    tx.onabort = () => reject(tx.error);
  });
}

export async function claimRowCreateKey(databaseId: string): Promise<string> {
  try {
    return await change(databaseId, (current, store) => {
      if (typeof current === "string") {
        return current;
      }
      const created = crypto.randomUUID();
      store.put(created, databaseId);
      return created;
    });
  } catch {
    // 存储不可用时这次点击用一次性键，两个窗口不再共用。
    return crypto.randomUUID();
  }
}

/** 删不掉就留着这个键，下一次点击会重放已写上的行。 */
export async function releaseRowCreateKey(databaseId: string, key: string): Promise<void> {
  await change(databaseId, (current, store) => {
    if (current === key) {
      store.delete(databaseId);
    }
  });
}
