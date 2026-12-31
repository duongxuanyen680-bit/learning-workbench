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
import { flushEditors, hasPendingEdits } from "./editor-save";

type PageUndo = { undo: () => Promise<void>; redo: () => Promise<void> };

type PageStore = {
  status: "loading" | "ready" | "error";
  problem: string | null;
  pages: LivePage[];
  favorites: LivePage[];
  index: PageIndex;
  /** 此刻最新的页面数据，不用等重画。 */
  latest: () => PageIndex;
  refresh: () => Promise<void>;
  create: (parentId: string | null, focusTitle?: boolean, from?: PageTemplate) => Promise<LivePage>;
  update: (id: string, change: { title?: string; icon?: string | null }) => Promise<void>;
  move: (id: string, parentId: string | null, beforeId: string | null) => Promise<"ok" | "cycle">;
  setFavorite: (id: string, favorite: boolean) => Promise<void>;
  pushUndo: (entry: PageUndo) => void;
  /**
   * 登记撤销，然后排队执行。执行完之前按了撤销，就在执行完后立刻退回。失败时抛出，已经撤销的不抛。
   * run 返回退回的办法。原值要在 run 里取：按下的时候，前面排队的改动还没落定。
   * run 里不能等编辑器保存：标题保存也在这条队列里，会互相等。
   */
  undoable: (run: () => Promise<() => Promise<void>>) => Promise<void>;
  /** 有内容还没存完时抛出，不移动。 */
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
  const [pages, showPages] = useState<LivePage[]>([]);
  const latestPages = useRef(pages);
  const setPages = useCallback((change: (current: LivePage[]) => LivePage[]) => {
    latestPages.current = change(latestPages.current);
    showPages(latestPages.current);
  }, []);
  const [favorites, setFavorites] = useState<LivePage[]>([]);
  const refreshSeq = useRef(0);
  const pendingTitle = useRef<string | null>(null);
  const undoStack = useRef<PageUndo[]>([]);
  const redoStack = useRef<PageUndo[]>([]);
  const pushUndo = useCallback((entry: PageUndo) => {
    undoStack.current.push(entry);
    redoStack.current = [];
  }, []);
  // 改动、撤销和重做都在这里排队，先按的先存，后面的改动不会被前面的盖掉。
  const queue = useRef(Promise.resolve());
  const enqueue = useCallback((run: () => Promise<void>) => {
    const running = queue.current.then(run);
    queue.current = running.catch(() => undefined);
    return running;
  }, []);
  const undoable = useCallback(async (run: () => Promise<() => Promise<void>>) => {
    // 第一次可能没存上，重做才存上。只有改动生效时才有东西要退回。
    let revert: (() => Promise<void>) | null = null;
    const entry: PageUndo = {
      async undo() {
        await revert?.();
        revert = null;
      },
      async redo() {
        revert = await run();
      },
    };
    pushUndo(entry);
    try {
      await enqueue(entry.redo);
    } catch (error) {
      if (undoStack.current.includes(entry)) {
        undoStack.current = undoStack.current.filter((item) => item !== entry);
        throw error;
      }
    }
  }, [enqueue, pushUndo]);

  useEffect(() => {
    // 按键一到就换栈，保存排队做。上一步还没存完时，下一次按键也算数。
    function step(direction: "undo" | "redo"): boolean {
      const [from, to] = direction === "undo" ? [undoStack, redoStack] : [redoStack, undoStack];
      const entry = from.current.pop();
      if (!entry) {
        return false;
      }
      to.current.push(entry);
      enqueue(entry[direction]).catch(() => {
        if (to.current.includes(entry)) {
          to.current = to.current.filter((item) => item !== entry);
          from.current.push(entry);
        }
      });
      return true;
    }
    function onKey(event: KeyboardEvent) {
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, .bn-editor, [role=menu], [role=dialog]")) {
        return;
      }
      if (!event.metaKey && !event.ctrlKey) {
        return;
      }
      const key = event.key.toLowerCase();
      if (key !== "z" && key !== "y") {
        return;
      }
      const direction = key === "y" || event.shiftKey ? "redo" : "undo";
      if (hasPendingEdits()) {
        // 先存完再换栈：刚写的标题也算一次改动，而移到垃圾箱要等内容存完才能做。
        event.preventDefault();
        void flushEditors().then(() => step(direction));
      } else if (step(direction)) {
        event.preventDefault();
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [enqueue]);

  const refresh = useMemo(() => {
    return async () => {
      const seq = ++refreshSeq.current;
      try {
        const [nextPages, nextFavorites] = await Promise.all([loadAllPages(), loadAllFavorites()]);
        if (seq !== refreshSeq.current) {
          return;
        }
        setPages(() => nextPages);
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
  }, [setPages]);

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
    return {
      status,
      problem,
      pages,
      favorites,
      index,
      latest: () => indexPages(latestPages.current),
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
      async update(id, change) {
        const updated = await updatePage(id, change);
        // 先改手里的列表：重读可能失败，也可能被更新的一次重读顶掉，而下一步操作马上要用这个值。
        setPages((current) => current.map((page) => (page.id === id ? updated : page)));
        setFavorites((current) => current.map((page) => (page.id === id ? updated : page)));
        await refresh().catch(() => undefined);
      },
      async move(id, parentId, beforeId) {
        // 松手就落位，保存在后台走。没存上时重新读一遍，回到服务器上的顺序。
        refreshSeq.current += 1;
        const before = latestPages.current;
        setPages((current) => placePage(current, id, parentId, beforeId));
        let result: "ok" | "cycle";
        try {
          result = await movePage(id, parentId, beforeId);
        } catch (error) {
          setPages(() => before);
          await refresh().catch(() => undefined);
          throw error;
        }
        if (result === "cycle") {
          setPages(() => before);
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
        await favoritePage(id, favorite);
        setPages((current) => current.map((page) => (page.id === id ? { ...page, isFavorite: favorite } : page)));
        const page = latestPages.current.find((item) => item.id === id);
        setFavorites((current) => {
          const others = current.filter((item) => item.id !== id);
          return favorite && page ? [...others, page] : others;
        });
        await refresh().catch(() => undefined);
      },
      pushUndo,
      undoable,
      async trash(id) {
        if (hasPendingEdits()) throw new Error("请先处理未保存的更改");
        await trashPage(id);
        try {
          await refresh();
        } catch {
          const gone = new Set<string>([id]);
          const before = indexPages(latestPages.current);
          for (const page of latestPages.current) {
            if (page.parentId !== null && (gone.has(page.parentId) || isUnder(before, id, page.id))) {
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
  }, [status, problem, pages, favorites, index, refresh, setPages, pushUndo, undoable]);

  return <PageContext.Provider value={store}>{children}</PageContext.Provider>;
}
