import type { HtmlAuthorizationPatch, HtmlBlockedSummary, HtmlEntryKind, HtmlStandEntry } from "@workbench/desktop-contract";
import { useEffect, useRef, useState } from "react";
import {
  authorizeStandEntry, clearStandBlocked, loadStandBlocked, loadStandEntries, registerStandEntry, relocateStandEntry,
  removeStandEntry, updateStandEntry,
} from "../api/html-stand";
import { failureText } from "../api/http";
import { desktopBridge } from "../platform/desktop";

/** 选中的文件不在条目里时，用条目的第一个文件。 */
function openFileOf(entry: HtmlStandEntry | null, file: string | null): string | null {
  if (!entry || entry.missing) {
    return null;
  }
  return file !== null && entry.files.includes(file) ? file : (entry.files[0] ?? null);
}

export function authBadgeLabel(entry: HtmlStandEntry): string {
  if (entry.kind === "directory") return "目录";
  if (entry.legacyAuthPending) return "待确认授权";
  return entry.authMode === "companion-assets" ? "已授权附加资源" : "仅单文件";
}

export type Stand = ReturnType<typeof useHtmlStand>;

/**
 * 展台的清单、当前条目和文件、拦截记录，以及对当前条目的全部操作。
 * 操作失败时把原因写进 error。返回布尔值的操作用它表示是否做成。
 */
export function useHtmlStand() {
  const bridge = desktopBridge();
  const [entries, setEntries] = useState<HtmlStandEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [frameVersion, setFrameVersion] = useState(0);
  const [blockedById, setBlockedById] = useState<Record<string, HtmlBlockedSummary>>({});
  const blockedTimer = useRef<number | undefined>(undefined);
  const selected = entries.find((entry) => entry.id === selectedId) ?? null;

  function mergeBlocked(entryId: string, summary: HtmlBlockedSummary | undefined): void {
    if (summary) {
      setBlockedById((prev) => ({ ...prev, [entryId]: summary }));
    }
  }

  async function readBlocked(entryId: string, read: (id: string) => Promise<HtmlBlockedSummary>): Promise<void> {
    try {
      mergeBlocked(entryId, await read(entryId));
    } catch {
      // 拦截记录只作提示，读取失败时保留上一次的。
    }
  }

  async function reload(preferredId: string | null): Promise<void> {
    setLoading(true);
    try {
      const data = await loadStandEntries();
      setEntries(data.entries);
      for (const entry of data.entries) {
        mergeBlocked(entry.id, entry.blocked);
      }
      setError(data.error);
      setSelectedId((data.entries.find((entry) => entry.id === preferredId) ?? data.entries[0])?.id ?? null);
    } catch (failure) {
      setError(failureText(failure, "没能读取展台清单"));
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void reload(null);
    return () => window.clearTimeout(blockedTimer.current);
  }, []);

  useEffect(() => {
    if (!selected || selected.missing) {
      return;
    }
    const { id } = selected;
    const timer = window.setInterval(() => void readBlocked(id, loadStandBlocked), 1500);
    return () => window.clearInterval(timer);
  }, [selected?.id, selected?.missing]);

  async function attempt(failed: string, run: () => Promise<void>): Promise<boolean> {
    setError(null);
    try {
      await run();
      return true;
    } catch (failure) {
      setError(failureText(failure, failed));
      return false;
    }
  }

  /** 改当前条目，并用服务返回的结果替换清单里的那一条。 */
  async function change(failed: string, run: (id: string) => Promise<HtmlStandEntry>): Promise<boolean> {
    if (!selected) {
      return false;
    }
    const { id } = selected;
    return attempt(failed, async () => {
      const entry = await run(id);
      setEntries((prev) => prev.map((item) => (item.id === entry.id ? entry : item)));
      mergeBlocked(entry.id, entry.blocked);
    });
  }

  function refreshFrame(): void {
    setFrameVersion((version) => version + 1);
  }

  async function pick(kind: HtmlEntryKind): Promise<string | null> {
    if (!bridge) {
      return null;
    }
    setError(null);
    const picked = kind === "file" ? await bridge.pickHtmlFile() : await bridge.pickHtmlDirectory();
    return picked.status === "picked" ? picked.path : null;
  }

  async function authorize(patch: HtmlAuthorizationPatch): Promise<void> {
    if (await change("更新授权失败", (id) => authorizeStandEntry(id, patch))) {
      refreshFrame();
    }
  }

  return {
    entries,
    loading,
    error,
    selected,
    file: openFileOf(selected, selectedFile),
    blocked: selected ? (blockedById[selected.id] ?? selected.blocked ?? null) : null,
    /** 变化时阅读区重新打开网页。 */
    frameVersion,
    retry: () => reload(null),
    select(entry: HtmlStandEntry): void {
      setSelectedId(entry.id);
      setSelectedFile(null);
      void readBlocked(entry.id, loadStandBlocked);
    },
    openFile: setSelectedFile,
    async register(kind: HtmlEntryKind): Promise<void> {
      const picked = await pick(kind);
      if (picked === null) {
        return;
      }
      await attempt("登记失败", async () => {
        const entry = await registerStandEntry(picked, kind);
        await reload(entry.id);
        setSelectedFile(null);
      });
    },
    update: (patch: { group?: string; favorite?: boolean }) => change("更新失败", (id) => updateStandEntry(id, patch)),
    authorize,
    async grantFiles(): Promise<void> {
      if (!bridge || selected?.kind !== "file") {
        return;
      }
      const picked = await bridge.pickHtmlAssetFiles();
      if (picked.status !== "picked" || picked.paths.length === 0) {
        return;
      }
      const paths = [...selected.allowedFiles, ...picked.paths].map((item) => item.trim()).filter((item) => item !== "");
      await authorize({ mode: "companion-assets", allowedFiles: [...new Set(paths)] });
    },
    async grantFolder(): Promise<void> {
      if (!bridge || selected?.kind !== "file") {
        return;
      }
      const picked = await bridge.pickHtmlDirectory();
      if (picked.status === "picked") {
        await authorize({ mode: "companion-assets", assetsDir: picked.path });
      }
    },
    pickNewPath: async () => (selected ? pick(selected.kind) : null),
    /** 调用前要让使用者确认新路径。 */
    async relocate(newPath: string): Promise<boolean> {
      const moved = await change("重定位失败", (id) => relocateStandEntry(id, newPath));
      if (moved) {
        refreshFrame();
      }
      return moved;
    },
    async reopen(): Promise<void> {
      if (selected) {
        await readBlocked(selected.id, clearStandBlocked);
      }
      refreshFrame();
    },
    async remove(): Promise<boolean> {
      if (!selected) {
        return false;
      }
      const { id } = selected;
      const removed = await attempt("移除失败", () => removeStandEntry(id));
      if (removed) {
        void reload(null);
      }
      return removed;
    },
    async reveal(): Promise<void> {
      if (!bridge || !selected) {
        return;
      }
      setError(null);
      const result = await bridge.revealHtmlEntry(selected.id);
      if (result.status !== "revealed") {
        setError("未找到要定位的源文件");
      }
    },
    async refreshBlocked(): Promise<void> {
      if (selected) {
        await readBlocked(selected.id, loadStandBlocked);
      }
    },
    /** 网页打开后，它的脚本还会再发请求，所以稍后再读一次拦截记录。 */
    frameLoaded(entryId: string): void {
      void readBlocked(entryId, loadStandBlocked);
      window.clearTimeout(blockedTimer.current);
      blockedTimer.current = window.setTimeout(() => void readBlocked(entryId, loadStandBlocked), 450);
    },
  };
}

/** 收藏的排前面，其余保持清单顺序。group 为空时不按分组筛选。 */
export function matchingEntries(entries: readonly HtmlStandEntry[], group: string, search: string): HtmlStandEntry[] {
  const needle = search.trim().toLowerCase();
  return entries
    .filter((entry) => group === "" || entry.group === group)
    .filter((entry) => needle === "" || [entry.title, entry.group, entry.path, ...entry.files].some((text) => text.toLowerCase().includes(needle)))
    .sort((a, b) => Number(b.favorite) - Number(a.favorite));
}
