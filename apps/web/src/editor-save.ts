import { desktopBridge } from "./desktop";
type Participant = {
  pending(): boolean;
  flush(): Promise<boolean>;
};

const participants = new Set<Participant>();

export function registerEditor(editor: Participant) {
  participants.add(editor);
  return () => { participants.delete(editor); };
}

export function hasPendingEdits() {
  return [...participants].some((editor) => editor.pending());
}

// A second editor (e.g. a side preview) can change while the first is saving.
export async function flushEditors(): Promise<boolean> {
  try {
    do {
      const results = await Promise.all([...participants].map((editor) => editor.flush()));
      if (!results.every(Boolean)) return false;
    } while (hasPendingEdits());
    return true;
  } catch {
    return false;
  }
}

export async function requireSaved() {
  if (!(await flushEditors())) throw new Error("请先处理未保存的更改");
}

// Keep the original event turn for clean editors, including reentrant menu actions.
export function afterSaved<T>(action: () => Promise<T>): Promise<T> {
  return hasPendingEdits() ? requireSaved().then(action) : action();
}

export interface Draft<T> {
  key: string;
  schema: 1;
  revision: number;
  persistedAt: number;
  base: string;
  value: T;
}

let storage: Promise<IDBDatabase> | undefined;
function database() {
  return storage ??= new Promise<IDBDatabase>((resolve, reject) => {
    const request = indexedDB.open("workbench-editor", 1);
    request.onupgradeneeded = () => request.result.createObjectStore("drafts", { keyPath: "key" });
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

async function transaction<T>(mode: IDBTransactionMode, action: (store: IDBObjectStore) => IDBRequest<T>) {
  const db = await database();
  return new Promise<T>((resolve, reject) => {
    const tx = db.transaction("drafts", mode, { durability: "strict" });
    const request = action(tx.objectStore("drafts"));
    tx.oncomplete = () => resolve(request.result);
    tx.onabort = () => reject(tx.error);
  });
}

export async function draftPrefix(page: string, field: "body" | "title") {
  const bridge = desktopBridge();
  const state = bridge ? await bridge.getStartupState() : null;
  if ((bridge && !state) || state?.mode === "recovery") throw new Error("工作区不可用");
  return JSON.stringify([state?.workspaceId, state?.dataDir, page, field]) + "/";
}

// Reload can abort an outstanding IndexedDB delete after undo has already
// restored the saved document. Keep just the cancelled revision in this tab.
function undoneThrough(key: string): number {
  try {
    return Number(sessionStorage.getItem("undo:" + key)) || 0;
  } catch {
    return 0;
  }
}

function forgetUndo(key: string, revision: number) {
  if (undoneThrough(key) === revision) sessionStorage.removeItem("undo:" + key);
}

export async function undoDraft(key: string, revision: number) {
  try {
    sessionStorage.setItem("undo:" + key, String(revision));
  } catch {
    // A restricted browser may allow IndexedDB but disable session storage.
  }
  await removeDraft(key);
  forgetUndo(key, revision);
}

export async function readDrafts<T>(prefix: string): Promise<Draft<T>[]> {
  const range = IDBKeyRange.bound(prefix, prefix + "\uffff");
  const rows: Draft<T>[] = await transaction("readonly", (store) => store.getAll(range));
  return rows.filter((row) => {
    if (row.schema !== 1) return false;
    const undone = undoneThrough(row.key);
    if (!undone || row.revision > undone) return true;
    void removeDraft(row.key, row).then(() => forgetUndo(row.key, undone)).catch(() => undefined);
    return false;
  }).sort((a, b) => b.persistedAt - a.persistedAt);
}

// Each editing session owns a unique key. A late acknowledgement cannot erase a different tab's draft.
export async function writeDraft<T>(row: Draft<T>) {
  await transaction("readwrite", (store) => store.put(row));
}

export async function removeDraft(key: string, expected?: Draft<unknown>) {
  await transaction("readwrite", (store) => {
    if (!expected) return store.delete(key);
    // Another tab can still be updating the draft shown in the recovery prompt.
    const read = store.get(key);
    read.onsuccess = () => {
      const row = read.result as Draft<unknown> | undefined;
      if (row?.revision === expected.revision && row.persistedAt === expected.persistedAt) store.delete(key);
    };
    return read;
  });
}

export function downloadDraft(page: string, value: unknown) {
  const url = URL.createObjectURL(new Blob([JSON.stringify(value, null, 2)], { type: "application/json" }));
  const link = document.createElement("a");
  link.href = url;
  link.download = `草稿-${page}.json`;
  link.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
