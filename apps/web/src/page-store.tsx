import { type LivePage } from "@workbench/domain";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  createPage,
  favoritePage,
  loadAllFavorites,
  loadAllPages,
  movePage,
  renamePage,
  trashPage,
} from "./api";
import { indexPages, isUnder, type PageIndex } from "./page-tree";

export const CYCLE = "不能把页面移到它自己或子页面下面";

export type PageUndo = { undo: () => Promise<void>; redo: () => Promise<void> };

export type PageStore = {
  status: "loading" | "ready" | "error";
  problem: string | null;
  pages: LivePage[];
  favorites: LivePage[];
  index: PageIndex;
  refresh: () => Promise<void>;
  create: (parentId: string | null, focusTitle?: boolean, templateId?: string, idempotencyKey?: string) => Promise<LivePage>;
  rename: (id: string, title: string) => Promise<void>;
  move: (id: string, parentId: string | null, beforeId: string | null) => Promise<"ok" | "cycle">;
  setFavorite: (id: string, favorite: boolean) => Promise<void>;
  rememberFavorite: (id: string, favorite: boolean) => Promise<void>;
  pushUndo: (entry: PageUndo) => void;
  dropUndo: (entry: PageUndo) => void;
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
  const dropUndo = useCallback((entry: PageUndo) => {
    const stack = undoStack.current;
    const at = stack.lastIndexOf(entry);
    if (at >= 0) {
      stack.splice(at, 1);
    }
  }, []);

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
      async create(parentId, focusTitle, templateId, idempotencyKey) {
        const created = await createPage(parentId, templateId, idempotencyKey);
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
        const renamed = await renamePage(id, title);
        try {
          await refresh();
        } catch {
          setPages((current) => current.map((page) => (page.id === id ? renamed : page)));
          setFavorites((current) => current.map((page) => (page.id === id ? renamed : page)));
        }
      },
      async move(id, parentId, beforeId) {
        const result = await movePage(id, parentId, beforeId);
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
      dropUndo,
      async trash(id) {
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
  }, [status, problem, pages, favorites, index, refresh, pushUndo, dropUndo]);

  return <PageContext.Provider value={store}>{children}</PageContext.Provider>;
}


export function PageGlyph() {
  return (
    <svg className="icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path d="M7 3.5h7l5 5V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
      <path d="M14 3.5V9h5" />
    </svg>
  );
}

export function Chevron() {
  return (
    <svg className="icon" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

