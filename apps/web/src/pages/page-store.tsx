// 页面列表的唯一状态，以及改动它的全部操作。
import type { LivePage } from "@workbench/domain";
import { indexPages, placePage, isUnder, type PageIndex } from "./page-tree";
import {
  loadAllPages,
  loadAllFavorites,
  favoritePage,
  createPage,
  updatePage,
  movePage,
  trashPage,
  type PageTemplate,
} from "../api/pages";
import { createContext, useContext, useState, useRef, useCallback, useEffect, useMemo, type ReactNode } from "react";
import { requireSaved } from "./editor-save";

type PageUndo = { undo: () => Promise<void>; redo: () => Promise<void> };

type PageStore = {
  status: "loading" | "ready" | "error";
  problem: string | null;
  pages: LivePage[];
  favorites: LivePage[];
  index: PageIndex;
  refresh: () => Promise<void>;
  create: (parentId: string | null, focusTitle?: boolean, from?: PageTemplate) => Promise<LivePage>;
  rename: (id: string, title: string) => Promise<void>;
  move: (id: string, parentId: string | null, beforeId: string | null) => Promise<"ok" | "cycle">;
  setFavorite: (id: string, favorite: boolean) => Promise<void>;
  rememberFavorite: (id: string, favorite: boolean) => Promise<void>;
  pushUndo: (entry: PageUndo) => void;
  /** 先登记撤销再执行。执行期间按了撤销，就在执行完后立刻退回。失败时抛出，已经撤销的不抛。 */
  undoable: (run: () => Promise<void>, undo: () => Promise<void>) => Promise<void>;
  trash: (id: string) => Promise<void>;
  takeTitleFocus: (id: string) => boolean;
};

const PageContext = createContext<PageStore | null>(null);

export function usePages(): PageStore {
  const store = useContext(PageContext);
  if (!store) {
    throw new Error("pages");
  }
  return store;
}

export function PageProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<"loading" | "ready" | "error">("loading");
  const [problem, setProblem] = useState<string | null>(null);
  const [pages, setPages] = useState<LivePage[]>([]);
  const [favorites, setFavorites] = useState<LivePage[]>([]);
  const refreshSeq = useRef(0);
  const pendingTitle = useRef<string | null>(null);
  const undoStack = useRef<PageUndo[]>([]);
  const redoStack = useRef<PageUndo[]>([]);
  const applying = useRef(false);
  const pushUndo = useCallback((entry: PageUndo) => {
    if (applying.current) {
      return;
    }
    undoStack.current.push(entry);
    redoStack.current = [];
  }, []);
  const undoable = useCallback(async (run: () => Promise<void>, undo: () => Promise<void>) => {
    let phase: "pending" | "done" | "failed" = "pending";
    let cancelled = false;
    const entry: PageUndo = {
      undo: async () => {
        if (phase === "pending") {
          cancelled = true;
        } else if (phase === "done") {
          await undo();
        }
      },
      redo: run,
    };
    pushUndo(entry);
    try {
      await run();
      phase = "done";
    } catch (error) {
      phase = "failed";
      if (cancelled) {
        return;
      }
      undoStack.current = undoStack.current.filter((item) => item !== entry);
      throw error;
    }
    if (cancelled) {
      await undo().catch(() => undefined);
    }
  }, [pushUndo]);

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, .bn-editor, [role=menu], [role=dialog]")) {
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key === "z" && !event.shiftKey) {
        const entry = undoStack.current.pop();
        if (!entry) {
          return;
        }
        event.preventDefault();
        applying.current = true;
        void entry.undo().then(
          () => {
            redoStack.current.push(entry);
          },
          () => {
            undoStack.current.push(entry);
          },
        ).finally(() => {
          applying.current = false;
        });
        return;
      }
      if ((key === "z" && event.shiftKey) || key === "y") {
        const entry = redoStack.current.pop();
        if (!entry) {
          return;
        }
        event.preventDefault();
        applying.current = true;
        void entry.redo().then(
          () => {
            undoStack.current.push(entry);
          },
          () => {
            redoStack.current.push(entry);
          },
        ).finally(() => {
          applying.current = false;
        });
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  const refresh = useMemo(() => {
    return async () => {
      const seq = ++refreshSeq.current;
      try {
        const [nextPages, nextFavorites] = await Promise.all([loadAllPages(), loadAllFavorites()]);
        if (seq !== refreshSeq.current) {
          return;
        }
        setPages(nextPages);
        setFavorites(nextFavorites);
        setProblem(null);
        setStatus("ready");
      } catch (error) {
        if (seq !== refreshSeq.current) {
          return;
        }
        setProblem("没能读取页面");
        setStatus((current) => (current === "loading" ? "error" : current));
        throw error;
      }
    };
  }, []);

  useEffect(() => {
    let alive = true;
    refresh().catch(() => {
      if (alive) {
        setStatus("error");
      }
    });
    return () => {
      alive = false;
    };
  }, [refresh]);

  const index = useMemo(() => indexPages(pages), [pages]);

  const store = useMemo<PageStore>(() => {
    async function writeFavorite(id: string, favorite: boolean) {
      await favoritePage(id, favorite);
      try {
        await refresh();
      } catch {
        setPages((current) => current.map((page) => (page.id === id ? { ...page, isFavorite: favorite } : page)));
        setFavorites((current) => {
          if (favorite) {
            const page = pages.find((item) => item.id === id);
            return page && !current.some((item) => item.id === id) ? [...current, { ...page, isFavorite: true }] : current;
          }
          return current.filter((page) => page.id !== id);
        });
      }
    }
    return {
      status,
      problem,
      pages,
      favorites,
      index,
      refresh,
      async create(parentId, focusTitle, from) {
        const created = await createPage(parentId, from);
        if (focusTitle) {
          pendingTitle.current = created.id;
        }
        try {
          await refresh();
        } catch {
          setPages((current) => (current.some((page) => page.id === created.id) ? current : [...current, created]));
        }
        return created;
      },
      async rename(id, title) {
        const renamed = await updatePage(id, { title });
        try {
          await refresh();
        } catch {
          setPages((current) => current.map((page) => (page.id === id ? renamed : page)));
          setFavorites((current) => current.map((page) => (page.id === id ? renamed : page)));
        }
      },
      async move(id, parentId, beforeId) {
        // 松手就落位，保存在后台走。没存上时重新读一遍，回到服务器上的顺序。
        refreshSeq.current += 1;
        setPages((current) => placePage(current, id, parentId, beforeId));
        let result: "ok" | "cycle";
        try {
          result = await movePage(id, parentId, beforeId);
        } catch (error) {
          setPages(pages);
          await refresh().catch(() => undefined);
          throw error;
        }
        if (result === "cycle") {
          setPages(pages);
          await refresh().catch(() => undefined);
        }
        if (result === "ok") {
          try {
            await refresh();
          } catch {
            // The move is already saved. A later read replaces the stale list.
          }
        }
        return result;
      },
      async setFavorite(id, favorite) {
        await writeFavorite(id, favorite);
      },
      async rememberFavorite(id, favorite) {
        await writeFavorite(id, favorite);
        pushUndo({
          undo: async () => {
            await writeFavorite(id, !favorite);
          },
          redo: async () => {
            await writeFavorite(id, favorite);
          },
        });
      },
      pushUndo,
      undoable,
      async trash(id) {
        await requireSaved();
        await trashPage(id);
        try {
          await refresh();
        } catch {
          const gone = new Set<string>([id]);
          for (const page of pages) {
            if (page.parentId !== null && (gone.has(page.parentId) || isUnder(index, id, page.id))) {
              gone.add(page.id);
            }
          }
          setPages((current) => current.filter((page) => !gone.has(page.id)));
          setFavorites((current) => current.filter((page) => !gone.has(page.id)));
        }
      },
      takeTitleFocus(id) {
        if (pendingTitle.current !== id) {
          return false;
        }
        pendingTitle.current = null;
        return true;
      },
    };
  }, [status, problem, pages, favorites, index, refresh, pushUndo, undoable]);

  return <PageContext.Provider value={store}>{children}</PageContext.Provider>;
}
