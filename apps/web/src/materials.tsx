import { desktopBridge } from "./desktop";
import { useFlip, useLeave, useThumb } from "./motion";
import { downloadDraft, draftPrefix, flushEditors, readDrafts, registerEditor, removeDraft, requireSaved, writeDraft, type Draft } from "./editor-save";
import { EmptyState } from "./empty-state";
import {
  DndContext,
  KeyboardSensor,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
  type KeyboardCoordinateGetter,
} from "@dnd-kit/core";
import {
  SortableContext,
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { REFUSALS, TRASH_RETENTION_MS, type LivePage, type PageDatabaseLink, type TrashBlock, type TrashPage, type TemplateSummary } from "@workbench/domain";
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type KeyboardEvent as ReactKeyboardEvent,
  type ReactNode,
  type Ref,
  type RefObject,
} from "react";
import { loadPageBlocks } from "./api/blocks";
import { createDatabase, loadPageDatabaseLink } from "./api/databases";
import { ApiError } from "./api/http";
import {
  createPage,
  duplicatePage as copyPage,
  favoritePage,
  importPageMarkdown,
  loadAllFavorites,
  loadAllPages,
  loadPage,
  movePage,
  trashPage,
  updatePage, type PageTemplate,
} from "./api/pages";
import { exportWorkspace } from "./api/settings";
import { createTemplate, listTemplates } from "./api/templates";
import { loadAllTrash, purgePage, purgeTrashBlock, restorePage, restoreTrashBlock } from "./api/trash";
import { downloadBlob } from "./download";
import { claimIntent, failIntent, finishIntent } from "./intents";
import { PageBlockMenu, PageMark, PagePicker, TemplateInsertMenu } from "./block-menu";
import { DatabaseTable } from "./database-table";
import { PageEditor } from "./editor";
import { HistoryButton } from "./history";
import { libraryPageId } from "./nav";
import { dropId } from "./prompt-keyboard-sensor";
import {
  INDENT,
  ancestorPages,
  deletedClock,
  editedLabel,
  indexPages,
  isUnder,
  pageLabel,
  placePage,
  planMove,
  remainingDays,
  visibleRows,
  type PageIndex,
} from "./page-tree";
import { Dialog, DialogCancel, Modal } from "./dialog";

const CYCLE = "不能把页面移到它自己或子页面下面";

const treeKeyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
  if (event.code === "ArrowRight" || event.code === "ArrowLeft") {
    event.preventDefault();
    const step = event.code === "ArrowRight" ? INDENT : -INDENT;
    return { x: args.currentCoordinates.x + step, y: args.currentCoordinates.y };
  }
  return sortableKeyboardCoordinates(event, args);
};

const SORT_TRANSITION = { duration: 260, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" };
// 边栏自己滚动，默认的触发范围会占掉它上下各五分之一，轻轻一拖列表就跑。
const TREE_SCROLL = { threshold: { x: 0, y: 0.08 }, acceleration: 6 };
const pointerSensor = { activationConstraint: { distance: 6 } };
const keyboardSensor = {
  coordinateGetter: treeKeyboardCoordinates,
  keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space"] },
};

const dragAnnouncements = {
  onDragStart() {
    return "已拿起页面";
  },
  onDragOver() {
    return "已移到新位置";
  },
  onDragEnd() {
    return "已放下页面";
  },
  onDragCancel() {
    return "已取消拖动";
  },
};

const dragInstructions = { draggable: "按空格拿起，方向键移动，再按空格放下，按 Esc 取消。" };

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
      dropUndo,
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
  }, [status, problem, pages, favorites, index, refresh, pushUndo, dropUndo]);

  return <PageContext.Provider value={store}>{children}</PageContext.Provider>;
}

function PageGlyph() {
  return (
    <svg className="icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path d="M7 3.5h7l5 5V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z" />
      <path d="M14 3.5V9h5" />
    </svg>
  );
}

function Chevron() {
  return (
    <svg className="icon" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <path d="M9 6l6 6-6 6" />
    </svg>
  );
}

function PlusIcon() {
  return (
    <svg className="icon" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <path d="M12 6v12M6 12h12" />
    </svg>
  );
}

function DotsIcon() {
  return (
    <svg className="grip" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <circle cx="6" cy="12" r="1.3" />
      <circle cx="12" cy="12" r="1.3" />
      <circle cx="18" cy="12" r="1.3" />
    </svg>
  );
}

function GripIcon() {
  return (
    <svg className="grip" viewBox="0 0 24 24" width="14" height="14" aria-hidden="true">
      <circle cx="9" cy="8" r="1.2" />
      <circle cx="15" cy="8" r="1.2" />
      <circle cx="9" cy="12" r="1.2" />
      <circle cx="15" cy="12" r="1.2" />
      <circle cx="9" cy="16" r="1.2" />
      <circle cx="15" cy="16" r="1.2" />
    </svg>
  );
}

function pageHref(id: string): string {
  return `#/library/${encodeURIComponent(id)}`;
}

export function SidebarPages({ hash, showTree = true, renderGroup }: {
  hash: string;
  showTree?: boolean;
  renderGroup?: (id: "tree" | "favorites", children: ReactNode, count: number) => ReactNode;
}) {
  const store = usePages();
  const { index, favorites, status, problem } = store;
  const [collapsed, setCollapsed] = useState<Set<string>>(() => new Set());
  const [menuId, setMenuId] = useState<string | null>(null);
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const [activeItem, setActiveItem] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const depthOffset = useRef(0);
  const skipBlur = useRef(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const treeRef = useRef<HTMLDivElement>(null);
  const holdTree = useFlip(treeRef);
  const treeMenu = useLeave(menuRef, "menu");
  const currentId = libraryPageId(hash);
  const rows = useMemo(() => visibleRows(index, collapsed), [index, collapsed]);
  const sensors = useSensors(useSensor(PointerSensor, pointerSensor), useSensor(KeyboardSensor, keyboardSensor));

  useEffect(() => {
    if (!menuId) {
      return;
    }
    const menu = menuRef.current;
    menu?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
    const onPointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node) || menu?.contains(target)) {
        return;
      }
      if (target instanceof Element && target.closest("[aria-haspopup='menu']")) {
        return;
      }
      setMenuId(null);
    };
    window.addEventListener("pointerdown", onPointer);
    return () => window.removeEventListener("pointerdown", onPointer);
  }, [menuId]);

  useEffect(() => {
    if (!renamingId) {
      return;
    }
    const input = document.getElementById(`rename-${renamingId}`);
    if (input instanceof HTMLInputElement) {
      input.focus();
      input.select();
    }
  }, [renamingId]);

  function focusRow(id: string) {
    setActiveItem(id);
    requestAnimationFrame(() => {
      document.getElementById(`tree-item-${id}`)?.focus();
    });
  }

  function toggle(id: string) {
    setCollapsed((current) => {
      const next = new Set(current);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  }

  async function onCreateChild(parentId: string) {
    if (busy) {
      setNotice("正在新建，稍等一下");
      return;
    }
    setBusy(true);
    setNotice(null);
    try {
      const created = await store.create(parentId);
      setCollapsed((current) => {
        if (!current.has(parentId)) {
          return current;
        }
        const next = new Set(current);
        next.delete(parentId);
        return next;
      });
      setMenuId(null);
      setRenamingId(created.id);
      setActiveItem(created.id);
    } catch {
      setNotice("没能新建页面");
    } finally {
      setBusy(false);
    }
  }

  async function commitRename(id: string, title: string) {
    const current = index.byId.get(id);
    setRenamingId(null);
    if (!current || current.title === title) {
      focusRow(id);
      return;
    }
    try {
      await store.rename(id, title);
      focusRow(id);
    } catch {
      setNotice("没能保存标题");
    }
  }

  async function onTrash(id: string) {
    const openId = libraryPageId(window.location.hash);
    const opened = openId === id || (openId !== null && isUnder(index, id, openId));
    setMenuId(null);
    setNotice(null);
    try {
      await store.trash(id);
      if (opened) {
        window.location.hash = "#/library";
      }
    } catch {
      setNotice("没能移到垃圾箱");
    }
  }

  async function onFavorite(page: LivePage) {
    setMenuId(null);
    setNotice(null);
    try {
      await store.rememberFavorite(page.id, !page.isFavorite);
    } catch {
      setNotice("没能保存收藏");
    }
  }

  function onTreeKeyDown(event: ReactKeyboardEvent<HTMLDivElement>) {
    const target = event.target;
    if (!(target instanceof HTMLElement)) {
      return;
    }
    if (target.closest("input, textarea, [role=menu]")) {
      return;
    }
    const row = target.closest<HTMLElement>("[role=treeitem]");
    if (!row || target !== row) {
      return;
    }
    const id = row.dataset.pageId;
    if (!id) {
      return;
    }
    const at = rows.findIndex((item) => item.id === id);
    if (event.key === "ArrowDown" && rows[at + 1]) {
      event.preventDefault();
      focusRow(rows[at + 1].id);
    } else if (event.key === "ArrowUp" && rows[at - 1]) {
      event.preventDefault();
      focusRow(rows[at - 1].id);
    } else if (event.key === "ArrowRight") {
      const kids = index.childrenOf.get(id) ?? [];
      if (kids.length === 0) {
        return;
      }
      event.preventDefault();
      if (collapsed.has(id)) {
        toggle(id);
        return;
      }
      focusRow(kids[0]);
    } else if (event.key === "ArrowLeft") {
      const kids = index.childrenOf.get(id) ?? [];
      event.preventDefault();
      if (kids.length > 0 && !collapsed.has(id)) {
        toggle(id);
        return;
      }
      const parentId = index.byId.get(id)?.parentId;
      if (parentId) {
        focusRow(parentId);
      }
    } else if (event.key === "Enter" || event.key === " ") {
      event.preventDefault();
      window.location.hash = pageHref(id);
    }
  }

  function onDragEnd(event: DragEndEvent) {
    const offset = event.activatorEvent instanceof KeyboardEvent ? depthOffset.current : Math.round(event.delta.x / INDENT);
    depthOffset.current = 0;
    const activeId = String(event.active.id);
    const overId = dropId(event);
    const plan = planMove(index, rows, activeId, overId, offset);
    holdTree();
    if (!plan.ok) {
      setNotice(plan.reason === "cycle" ? CYCLE : "没能移动页面");
      return;
    }
    if (!plan.changed) {
      return;
    }
    setNotice(null);
    void store.move(activeId, plan.parentId, plan.beforeId).then(
      (result) => {
        if (result === "cycle") {
          setNotice(CYCLE);
        }
      },
      () => setNotice("没能移动页面"),
    );
  }

  const firstId = rows[0]?.id ?? null;

  const tree = showTree && status === "ready" && rows.length > 0 ? (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      autoScroll={TREE_SCROLL}
      accessibility={{ announcements: dragAnnouncements, screenReaderInstructions: dragInstructions }}
      onDragStart={() => {
        depthOffset.current = 0;
        setNotice(null);
      }}
      onDragEnd={onDragEnd}
      onDragCancel={() => {
        depthOffset.current = 0;
        holdTree();
      }}
    >
      <SortableContext items={rows.map((row) => row.id)} strategy={verticalListSortingStrategy}>
        <div ref={treeRef} role="tree" aria-label="页面树" onKeyDown={onTreeKeyDown}>
          {index.roots.map((id) => (
            <TreeBranch
              key={id}
              id={id}
              depth={0}
              index={index}
              collapsed={collapsed}
              toggle={toggle}
              menuId={menuId}
              setMenuId={setMenuId}
              menuRef={treeMenu}
              renamingId={renamingId}
              setRenamingId={setRenamingId}
              activeItem={activeItem ?? firstId}
              currentId={currentId}
              skipBlur={skipBlur}
              onCreateChild={onCreateChild}
              commitRename={commitRename}
              onTrash={onTrash}
              onFavorite={onFavorite}
              onDepthKey={(code) => {
                if (code === "ArrowRight") {
                  depthOffset.current += 1;
                } else if (code === "ArrowLeft") {
                  depthOffset.current -= 1;
                }
              }}
            />
          ))}
        </div>
      </SortableContext>
    </DndContext>
  ) : null;
  const favoriteLinks = favorites.map((page) => (
    <a key={page.id} href={pageHref(page.id)} aria-label={pageLabel(page.title)} aria-current={page.id === currentId ? "page" : undefined}>
      <PageGlyph />
      <span className="side-title" data-label={pageLabel(page.title)} />
    </a>
  ));
  return (
    <>
      {status === "loading" ? <p className="side-note loading" role="status">正在读取</p> : null}
      {problem ? <p className="side-note" role="alert">{problem}</p> : null}
      {notice ? <p className="side-note" role="alert">{notice}</p> : null}
      {tree && renderGroup ? renderGroup("tree", tree, rows.length) : tree}
      {renderGroup ? renderGroup("favorites", favoriteLinks, favorites.length) : (
        <section aria-label="收藏">
          <p className="side-label">收藏</p>
          {favorites.length === 0 ? <p className="side-note">还没有收藏</p> : null}
          {favoriteLinks}
        </section>
      )}
    </>
  );
}

function TreeBranch(props: {
  id: string;
  depth: number;
  index: PageIndex;
  collapsed: ReadonlySet<string>;
  toggle: (id: string) => void;
  menuId: string | null;
  setMenuId: (id: string | null) => void;
  menuRef: Ref<HTMLDivElement>;
  renamingId: string | null;
  setRenamingId: (id: string | null) => void;
  activeItem: string | null;
  currentId: string | null;
  skipBlur: RefObject<boolean>;
  onCreateChild: (parentId: string) => void;
  commitRename: (id: string, title: string) => void;
  onTrash: (id: string) => void;
  onFavorite: (page: LivePage) => void;
  onDepthKey: (code: string) => void;
}) {
  const page = props.index.byId.get(props.id);
  const sortable = useSortable({ id: props.id, animateLayoutChanges: () => false, transition: SORT_TRANSITION });
  if (!page) {
    return null;
  }
  const kids = props.index.childrenOf.get(page.id) ?? [];
  const expanded = kids.length > 0 && !props.collapsed.has(page.id);
  const label = pageLabel(page.title);
  const style = {
    transform: CSS.Transform.toString(sortable.transform),
    transition: sortable.transition,
    paddingLeft: props.depth * INDENT,
  };
  return (
    <div className="tree-branch">
      <div
        id={`tree-item-${page.id}`}
        role="treeitem"
        aria-label={label}
        aria-level={props.depth + 1}
        aria-expanded={kids.length > 0 ? expanded : undefined}
        aria-current={page.id === props.currentId ? "page" : undefined}
        tabIndex={props.activeItem === page.id ? 0 : -1}
        data-page-id={page.id}
        data-flip={page.id}
        data-current={page.id === props.currentId ? "true" : undefined}
        className={`tree-row${props.menuId === page.id ? " menu-open" : ""}${sortable.isDragging ? " is-lifted" : ""}`}
        ref={sortable.setNodeRef}
        style={style}
      >
        {kids.length > 0 ? (
          <button
            type="button"
            className={expanded ? "icon-btn twist open" : "icon-btn twist"}
            aria-label={expanded ? `折叠${label}` : `展开${label}`}
            onClick={() => props.toggle(page.id)}
          >
            <Chevron />
          </button>
        ) : (
          <span className="twist-spacer" aria-hidden="true" />
        )}
        {props.renamingId === page.id ? (
          <input
            id={`rename-${page.id}`}
            className="tree-rename"
            aria-label="页面标题"
            defaultValue={page.title}
            placeholder={pageLabel("")}
            onKeyDown={(event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                event.currentTarget.blur();
              } else if (event.key === "Escape") {
                event.preventDefault();
                props.skipBlur.current = true;
                props.setRenamingId(null);
              }
            }}
            onBlur={(event) => {
              if (props.skipBlur.current) {
                props.skipBlur.current = false;
                return;
              }
              props.commitRename(page.id, event.currentTarget.value);
            }}
          />
        ) : (
          <a className="tree-link" href={pageHref(page.id)} aria-label={label}>
            <PageGlyph />
            <span className="side-title" data-label={label} />
          </a>
        )}
        <span className="tree-actions">
          <button
            type="button"
            className="icon-btn drag-handle"
            aria-label={`拖动${label}`}
            ref={sortable.setActivatorNodeRef}
            {...sortable.attributes}
            {...sortable.listeners}
            onKeyDown={(event) => {
              sortable.listeners?.onKeyDown?.(event);
              if (event.nativeEvent.code === "ArrowRight" || event.nativeEvent.code === "ArrowLeft") {
                props.onDepthKey(event.nativeEvent.code);
              }
            }}
          >
            <GripIcon />
          </button>
          <button type="button" className="icon-btn" aria-label={`在${label}下新建子页面`} onClick={() => props.onCreateChild(page.id)}>
            <PlusIcon />
          </button>
          <button
            type="button"
            className="icon-btn"
            id={`menu-btn-${page.id}`}
            aria-label={`${label}的菜单`}
            aria-expanded={props.menuId === page.id}
            aria-haspopup="menu"
            onClick={() => props.setMenuId(props.menuId === page.id ? null : page.id)}
          >
            <DotsIcon />
          </button>
        </span>
      </div>
      {props.menuId === page.id ? (
        <div
          ref={props.menuRef}
          id={`menu-${page.id}`}
          role="menu"
          aria-label={`${label}的菜单`}
          className="tree-menu"
          onKeyDown={(event) => {
            event.stopPropagation();
            const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]"));
            const at = items.indexOf(document.activeElement as HTMLButtonElement);
            if (event.key === "ArrowDown") {
              event.preventDefault();
              items[(at + 1) % items.length]?.focus();
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              items[(at - 1 + items.length) % items.length]?.focus();
            } else if (event.key === "Escape") {
              event.preventDefault();
              props.setMenuId(null);
              document.getElementById(`menu-btn-${page.id}`)?.focus();
            }
          }}
        >
          <button
            type="button"
            role="menuitem"
            onClick={() => {
              props.setMenuId(null);
              props.setRenamingId(page.id);
            }}
          >
            重命名
          </button>
          <button type="button" role="menuitem" onClick={() => props.onFavorite(page)}>
            {page.isFavorite ? "取消收藏" : "收藏"}
          </button>
          <button type="button" role="menuitem" onClick={() => props.onTrash(page.id)}>
            移到垃圾箱
          </button>
        </div>
      ) : null}
      {expanded ? (
        <div role="group">
          {kids.map((child) => (
            <TreeBranch key={child} {...props} id={child} depth={props.depth + 1} />
          ))}
        </div>
      ) : null}
    </div>
  );
}

/** 首页：最近改过的页面。一页都没有时显示调用方给的空状态。 */
export function RecentPages({ empty }: { empty: ReactNode }) {
  const store = usePages();
  const now = Date.now();
  if (store.status === "loading") {
    return <p role="status" className="loading">正在读取</p>;
  }
  if (store.pages.length === 0) {
    return empty;
  }
  const recent = [...store.pages].sort((left, right) => (left.updatedAt < right.updatedAt ? 1 : left.updatedAt > right.updatedAt ? -1 : 0)).slice(0, 6);
  return (
    <section className="recent" aria-labelledby="recent-title">
      <h2 id="recent-title">最近编辑</h2>
      <div className="board">
        {recent.map((page) => {
          const path = ancestorPages(store.index, page.id).map((item) => pageLabel(item.title)).join(" / ");
          return (
            <a key={page.id} className="card recent-card" href={pageHref(page.id)}>
              <PageMark name={page.icon} />
              <span className="recent-name">{pageLabel(page.title)}</span>
              <span className="recent-meta">{path === "" ? editedLabel(page.updatedAt, now) : `${path}，${editedLabel(page.updatedAt, now)}`}</span>
            </a>
          );
        })}
      </div>
    </section>
  );
}

function templateMenuLabel(title: string): string {
  return title === "" ? "无标题模板" : title;
}

function MarkdownImportDialog({ onClose }: { onClose: () => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [created, setCreated] = useState<LivePage | null>(null);
  const [source, setSource] = useState("");

  async function submit() {
    if (created) {
      return;
    }
    if (busy) {
      setFailed("正在导入，稍等一下");
      return;
    }
    const intentId = "import-markdown";
    const key = claimIntent(intentId);
    if (key === null) {
      setFailed("上一次还在处理，稍后再试");
      return;
    }
    setBusy(true);
    setFailed(null);
    try {
      const picked = fileRef.current?.files?.[0];
      const text = picked ? await picked.text() : paste;
      const page = await importPageMarkdown(text, null, key);
      finishIntent(intentId);
      setSource(text);
      setCreated(page);
    } catch (error) {
      failIntent(intentId, error);
      setFailed("没能导入");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="导入 Markdown" onClose={onClose}>
      {created ? (
        <>
          <p role="status">已建成新页面</p>
          <p className="note">{source}</p>
          <p>
            <a href={pageHref(created.id)}>打开页面</a>
          </p>
        </>
      ) : (
        <>
          <label className="db-field">
            Markdown 文件
            <input ref={fileRef} type="file" accept=".md,text/markdown,text/plain" />
          </label>
          <label className="db-field">
            粘贴 Markdown
            <textarea value={paste} onChange={(event) => setPaste(event.currentTarget.value)} />
          </label>
          {failed ? <p role="alert">{failed}</p> : null}
          <div className="dialog-actions">
            <button type="button" className="ghost hit" disabled={busy} onClick={() => void submit()}>
              导入
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

function LibraryList() {
  const store = usePages();
  const [filter, setFilter] = useState<"all" | "favorites">("all");
  const [folded, setFolded] = useState<Set<string> | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  const [templateOpen, setTemplateOpen] = useState(false);
  const [templateAlert, setTemplateAlert] = useState<string | null>(null);
  const [templates, setTemplates] = useState<TemplateSummary[] | null>(null);
  const [templateFailed, setTemplateFailed] = useState(false);
  const [importOpen, setImportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportProblem, setExportProblem] = useState<"too-large" | "failed" | null>(null);
  const templateRef = useRef<HTMLDivElement>(null);
  const templateMenu = useLeave<HTMLDivElement>(undefined, "menu");
  const pillsRef = useRef<HTMLDivElement>(null);
  useThumb(pillsRef, "[aria-pressed=true]");
  const rowsRef = useRef<HTMLTableSectionElement>(null);
  // 第一次读完会把有子页的行收起来，这一步和切换筛选都不是用户在挪行，不播位移。
  useFlip(rowsRef, folded === null ? "loading" : filter);
  const arrowRef = useRef<HTMLButtonElement>(null);
  const returnArrowFocus = useRef(false);
  const now = Date.now();

  useLayoutEffect(() => {
    if (folded !== null || store.status !== "ready") {
      return;
    }
    const next = new Set<string>();
    for (const page of store.pages) {
      if ((store.index.childrenOf.get(page.id) ?? []).length > 0) {
        next.add(page.id);
      }
    }
    setFolded(next);
  }, [folded, store.status, store.pages, store.index]);

  const foldedSet = folded ?? new Set<string>();
  const tableRows = filter === "favorites" ? store.favorites.map((page) => ({ page, depth: 0 })) : tableVisible(store.index, foldedSet);

  useEffect(() => {
    if (!templateOpen) {
      return;
    }
    let alive = true;
    setTemplateFailed(false);
    listTemplates({ kind: "page" }).then(
      (items) => {
        if (alive) {
          setTemplates(items);
        }
      },
      () => {
        if (alive) {
          setTemplateFailed(true);
        }
      },
    );
    function onPointer(event: PointerEvent) {
      if (!templateRef.current?.contains(event.target as Node)) {
        setTemplateOpen(false);
      }
    }
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") {
        return;
      }
      returnArrowFocus.current = true;
      setTemplateOpen(false);
    }
    document.addEventListener("pointerdown", onPointer);
    document.addEventListener("keydown", onKey);
    return () => {
      alive = false;
      document.removeEventListener("pointerdown", onPointer);
      document.removeEventListener("keydown", onKey);
    };
  }, [templateOpen]);

  useEffect(() => {
    if (!templateOpen) {
      if (returnArrowFocus.current) {
        returnArrowFocus.current = false;
        arrowRef.current?.focus();
      }
      return;
    }
    const menu = templateRef.current;
    const active = document.activeElement;
    if (active instanceof HTMLElement && menu?.contains(active) && active.getAttribute("role") === "menuitem") {
      return;
    }
    menu?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
  }, [templateOpen, templates]);

  async function onCreate() {
    if (busy) {
      return;
    }
    setBusy(true);
    setFailed(false);
    try {
      const created = await store.create(null, true);
      window.location.hash = pageHref(created.id);
    } catch {
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }

  async function applyTemplate(templateId: string) {
    const intentId = `apply:${templateId}`;
    if (busy) {
      setTemplateAlert("正在新建，稍等一下");
      return;
    }
    const key = claimIntent(intentId);
    if (key === null) {
      setTemplateAlert("上一次还在处理，稍后再试");
      return;
    }
    setBusy(true);
    setTemplateAlert(null);
    try {
      const created = await store.create(null, true, { templateId, idempotencyKey: key });
      finishIntent(intentId);
      setTemplateOpen(false);
      window.location.hash = pageHref(created.id);
    } catch (error) {
      failIntent(intentId, error);
      setTemplateAlert("没建成");
    } finally {
      setBusy(false);
    }
  }

  async function blankTemplate() {
    const intentId = "blank-template";
    if (busy) {
      setTemplateAlert("正在新建，稍等一下");
      return;
    }
    const key = claimIntent(intentId);
    if (key === null) {
      setTemplateAlert("上一次还在处理，稍后再试");
      return;
    }
    setBusy(true);
    setTemplateAlert(null);
    try {
      const created = await createTemplate({ kind: "page", title: "", databaseId: null }, key);
      finishIntent(intentId);
      setTemplateOpen(false);
      window.location.hash = pageHref(created.pageId);
    } catch (error) {
      failIntent(intentId, error);
      setTemplateAlert("没能新建模板");
    } finally {
      setBusy(false);
    }
  }

  async function onExport(includeFiles: boolean) {
    if (exporting) {
      return;
    }
    setExporting(true);
    if (includeFiles) {
      setExportProblem(null);
    }
    try {
      const archive = await exportWorkspace(includeFiles);
      if (archive !== "too-large") downloadBlob("workbench.zip", archive);
      setExportProblem(archive === "too-large" ? "too-large" : null);
    } catch {
      setExportProblem("failed");
    } finally {
      setExporting(false);
    }
  }

  function onTemplateKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]"));
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(at + 1) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(at - 1 + items.length) % items.length]?.focus();
    }
  }

  return (
    <div className="sheet library-sheet">
      <div className="library-head">
        <h1>{desktopBridge() ? "我的笔记" : "资料"}</h1>
        <div className="library-create" ref={templateRef}>
          <button type="button" className="primary" disabled={busy} onClick={() => void onCreate()}>
            新建页面
          </button>
          <button
            ref={arrowRef}
            type="button"
            className="template-arrow"
            aria-label="从模板新建"
            aria-haspopup="menu"
            aria-expanded={templateOpen}
            disabled={busy}
            onClick={() => {
              setTemplateAlert(null);
              setTemplateOpen((value) => !value);
            }}
          >
            <span className="twist open">
              <Chevron />
            </span>
          </button>
          {templateOpen ? (
            <div ref={templateMenu} className="template-menu" role="menu" aria-label="从模板新建" onKeyDown={onTemplateKey}>
              <p className="menu-caption">从模板新建</p>
              {templates === null && !templateFailed ? <p className="note loading" role="status">正在读取</p> : null}
              {templateFailed ? <p role="alert">没能读取模板</p> : null}
              {templates !== null && templates.length === 0 ? <p className="note">还没有模板</p> : null}
              {templateAlert ? <p role="alert">{templateAlert}</p> : null}
              {templates?.map((item) => (
                <button key={item.id} type="button" role="menuitem" disabled={busy} onClick={() => void applyTemplate(item.id)}>
                  {templateMenuLabel(item.title)}
                </button>
              ))}
              <button type="button" role="menuitem" disabled={busy} onClick={() => void blankTemplate()}>
                新建空白模板
              </button>
            </div>
          ) : null}
        </div>
      </div>
      <button type="button" className="ghost hit" onClick={() => setImportOpen(true)}>
        导入 Markdown
      </button>
      <button type="button" className="ghost hit" disabled={exporting} onClick={() => void onExport(true)}>
        导出工作区
      </button>
      {exporting ? <p role="status">正在打包</p> : null}
      {exportProblem === "too-large" ? (
        <>
          <p role="alert">工作区太大，没能打包</p>
          <button type="button" className="ghost hit db-secondary" disabled={exporting} onClick={() => void onExport(false)}>
            只导出文字
          </button>
        </>
      ) : null}
      {exportProblem === "failed" ? <p role="alert">没能导出工作区</p> : null}
      {importOpen ? <MarkdownImportDialog onClose={() => setImportOpen(false)} /> : null}
      <div ref={pillsRef} className="pills seg" role="group" aria-label="筛选">
        <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
          全部
        </button>
        <button type="button" aria-pressed={filter === "favorites"} onClick={() => setFilter("favorites")}>
          收藏
        </button>
      </div>
      {store.status === "loading" ? <p role="status" className="loading">正在读取</p> : null}
      {store.problem ? <p role="alert">{store.problem}</p> : null}
      {failed ? <p role="alert">没能新建页面</p> : null}
      {store.status === "ready" && tableRows.length === 0 ? (
        filter === "favorites" ? (
          <EmptyState icon="library" title="还没有收藏" detail="收藏常用笔记后，可以从这里快速打开。">
            <button className="ghost hit" type="button" onClick={() => setFilter("all")}>查看全部笔记</button>
          </EmptyState>
        ) : <EmptyState icon="library" title="还没有页面" detail="新建一页笔记，或导入已有的 Markdown 文件。" />
      ) : null}
      {store.status === "ready" && tableRows.length > 0 ? (
        <table className="pages">
          <thead>
            <tr>
              <th scope="col">页面名称</th>
              <th scope="col">上次编辑时间</th>
            </tr>
          </thead>
          <tbody ref={rowsRef}>
            {tableRows.map(({ page, depth }) => {
              const kids = store.index.childrenOf.get(page.id) ?? [];
              const open = kids.length > 0 && !foldedSet.has(page.id);
              const label = pageLabel(page.title);
              return (
                <tr
                  key={page.id}
                  data-flip={page.id}
                  onClick={(event) => {
                    const target = event.target;
                    if (target instanceof Element && target.closest("a, button")) {
                      return;
                    }
                    window.location.hash = pageHref(page.id);
                  }}
                >
                  <td>
                    <div className="name-cell" style={{ paddingLeft: depth * INDENT }}>
                    {filter === "all" && kids.length > 0 ? (
                      <button
                        type="button"
                        className={open ? "icon-btn twist open" : "icon-btn twist"}
                        aria-label={open ? `折叠${label}` : `展开${label}`}
                        onClick={() => {
                          setFolded((current) => {
                            const next = new Set(current ?? []);
                            if (next.has(page.id)) {
                              next.delete(page.id);
                            } else {
                              next.add(page.id);
                            }
                            return next;
                          });
                        }}
                      >
                        <Chevron />
                      </button>
                    ) : (
                      <span className="twist-spacer" aria-hidden="true" />
                    )}
                    <a href={pageHref(page.id)}>
                      <PageGlyph />
                      {label}
                    </a>
                    </div>
                  </td>
                  <td className="when">{editedLabel(page.updatedAt, now)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}

function tableVisible(index: PageIndex, folded: ReadonlySet<string>): { page: LivePage; depth: number }[] {
  const rows: { page: LivePage; depth: number }[] = [];
  const walk = (ids: readonly string[], depth: number) => {
    for (const id of ids) {
      const page = index.byId.get(id);
      if (!page) {
        continue;
      }
      rows.push({ page, depth });
      if (!folded.has(id)) {
        walk(index.childrenOf.get(id) ?? [], depth + 1);
      }
    }
  };
  walk(index.roots, 0);
  return rows;
}

function PageSurface({
  page,
  pages,
  onTemplate,
}: {
  page: LivePage;
  pages: LivePage[];
  onTemplate?: (blockId: string) => void;
}) {
  const [link, setLink] = useState<PageDatabaseLink | null | undefined>(undefined);
  const [blockCount, setBlockCount] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setLink(undefined);
    setBlockCount(null);
    setFailed(false);
    setProblem(null);
    Promise.all([loadPageDatabaseLink(page.id), loadPageBlocks(page.id)]).then(
      ([nextLink, blocks]) => {
        if (!alive) {
          return;
        }
        setLink(nextLink);
        setBlockCount(blocks.length);
      },
      () => {
        if (alive) {
          setFailed(true);
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [page.id, attempt]);

  async function convert() {
    if (busy) {
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      await requireSaved();
      const created = await createDatabase(page.id, "page");
      setLink({ role: "host", id: created.id, pageId: created.pageId, placement: "page" });
    } catch (error) {
      setProblem(error instanceof ApiError && error.message === REFUSALS.pageNotEmpty ? "这一页已经有内容，不能变成数据库" : "没能变成数据库");
    } finally {
      setBusy(false);
    }
  }

  if (failed) {
    return (
      <p role="alert">
        没能读取这一页。
        <button type="button" className="ghost" onClick={() => setAttempt((value) => value + 1)}>
          重试
        </button>
      </p>
    );
  }
  if (link === undefined || blockCount === null) {
    return <p role="status" className="loading">正在读取</p>;
  }
  if (link?.role === "host") {
    return <DatabaseTable databaseId={link.id} variant="page" />;
  }
  if (link?.role === "row") {
    return (
      <>
        <p className="note">
          <a href={pageHref(link.hostPageId)}>返回表格</a>
        </p>
        <PageEditor pageId={page.id} pages={pages} onTemplate={onTemplate} />
      </>
    );
  }
  if (link?.role === "inline") {
    return <PageEditor pageId={page.id} pages={pages} onTemplate={onTemplate} />;
  }
  return (
    <>
      {problem ? <p role="alert">{problem}</p> : null}
      {blockCount === 0 ? (
        <p className="note">
          <button type="button" className="ghost" disabled={busy} onClick={() => void convert()}>
            变成数据库
          </button>
        </p>
      ) : null}
      <PageEditor pageId={page.id} pages={pages} onTemplate={onTemplate} />
    </>
  );
}

function PageDetail({ id }: { id: string }) {
  const store = usePages();
  const listed = store.index.byId.get(id);
  const [lookup, setLookup] = useState<{ id: string; page: LivePage | null } | null>(null);
  const page = listed ?? (lookup?.id === id ? lookup.page : null);
  const [draft, setDraft] = useState(page?.title ?? "");
  const [failed, setFailed] = useState(false);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [moving, setMoving] = useState<LivePage | null>(null);
  const [menuError, setMenuError] = useState<string | null>(null);
  const [epoch, setEpoch] = useState(0);
  const [templateNote, setTemplateNote] = useState(false);
  const previewPanel = useLeave<HTMLElement>(undefined, "panel");
  const [slashAt, setSlashAt] = useState<string | null>(null);
  const [insertStatus, setInsertStatus] = useState<{ role: "status" | "alert"; text: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pageRef = useRef(page);
  const titleWrites = useRef<Promise<boolean> | null>(null);
  const pendingTitle = useRef<string | null>(null);
  const titleSerial = useRef(0);
  const titleKey = useRef("");
  const [titleDurable, setTitleDurable] = useState(false);
  const [titleRecovery, setTitleRecovery] = useState<Draft<string> | null>(null);
  const [titleDirty, setTitleDirty] = useState(false);
  pageRef.current = page;
  useEffect(() => {
    if (!insertStatus) {
      return;
    }
    const timer = window.setTimeout(() => setInsertStatus(null), 8000);
    return () => window.clearTimeout(timer);
  }, [insertStatus]);

  const ancestors = page ? ancestorPages(store.index, page.id) : [];
  const pages = useMemo(() => [...store.index.byId.values()], [store.index]);

  function pushUndo(entry: PageUndo) {
    store.pushUndo(entry);
  }

  function dropUndo(entry: PageUndo) {
    store.dropUndo(entry);
  }

  useEffect(() => {
    if (store.status !== "ready" || store.index.byId.has(id)) {
      return;
    }
    let alive = true;
    loadPage(id).then(
      (next) => {
        if (alive) {
          setLookup({ id, page: next });
        }
      },
      () => {
        if (alive) {
          setLookup({ id, page: null });
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [id, store.status, store.index]);

  useEffect(() => {
    if (pendingTitle.current === null) {
      setDraft(page?.title ?? "");
      setFailed(false);
    }
  }, [page?.id, page?.title]);

  useEffect(() => {
    let alive = true;
    void draftPrefix(id, "title").then(async (prefix) => {
      if (!alive) return;
      titleKey.current = prefix + crypto.randomUUID();
      if (pendingTitle.current !== null) checkpointTitle(pendingTitle.current);
      const records = await readDrafts<string>(prefix);
      if (!alive) return;
      for (const row of records) {
        if (row.key === titleKey.current) continue;
        if (row.value !== pageRef.current?.title) {
          setTitleRecovery(row);
          break;
        }
        void removeDraft(row.key, row).catch(() => undefined);
      }
    }).catch(() => undefined);
    return () => { alive = false; };
  }, [id]);

  useEffect(() => registerEditor({
    pending: () => pendingTitle.current !== null,
    flush: enqueueTitle,
  }), [store, listed]);

  useEffect(() => {
    if (store.status !== "ready" || store.index.byId.has(id)) {
      setTemplateNote(false);
      return;
    }
    let alive = true;
    listTemplates({ kind: "page" }).then(
      (items) => {
        if (alive) {
          setTemplateNote(items.some((item) => item.id === id));
        }
      },
      () => {
        if (alive) {
          setTemplateNote(false);
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [id, store.status, store.index]);

  useEffect(() => {
    if (page && store.takeTitleFocus(page.id)) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [page, store]);

  function checkpointTitle(next: string) {
    if (!titleKey.current) return;
    const revision = titleSerial.current;
    setTitleDurable(false);
    void writeDraft({
      key: titleKey.current, schema: 1, revision, persistedAt: Date.now(),
      base: pageRef.current?.title ?? "", value: next,
    }).then(() => {
      if (revision === titleSerial.current) setTitleDurable(true);
    }, () => undefined);
  }

  function editTitle(next: string) {
    ++titleSerial.current;
    pendingTitle.current = next;
    setDraft(next);
    setTitleDirty(true);
    checkpointTitle(next);
  }

  function enqueueTitle(): Promise<boolean> {
    if (titleWrites.current) return titleWrites.current;
    if (pendingTitle.current === null) return Promise.resolve(true);
    titleWrites.current = commit().finally(() => { titleWrites.current = null; });
    return titleWrites.current;
  }

  async function commit(): Promise<boolean> {
    const current = pageRef.current;
    if (!current) return false;
    let previous = current.title;
    while (pendingTitle.current !== null) {
      const next = pendingTitle.current;
      const serial = titleSerial.current;
      try {
        if (next !== previous) {
          await store.rename(current.id, next);
          if (!listed) setLookup({ id: current.id, page: { ...current, title: next } });
          const oldTitle = previous;
          pushUndo({
            undo: () => store.rename(current.id, oldTitle),
            redo: () => store.rename(current.id, next),
          });
          previous = next;
        }
        if (serial !== titleSerial.current) continue;
        if (titleKey.current) await removeDraft(titleKey.current).catch(() => undefined);
        if (serial !== titleSerial.current) continue;
        pendingTitle.current = null;
        setTitleDirty(false);
        setFailed(false);
      } catch {
        setFailed(true);
        return false;
      }
    }
    return true;
  }

  async function changePreview(next: string | null) {
    if (await flushEditors()) setPreviewId(next);
  }

  async function changeIcon(target: LivePage, icon: string | null) {
    const previous = target.icon;
    setMenuError(null);
    try {
      await updatePage(target.id, { icon });
      await store.refresh();
      pushUndo({
        undo: async () => {
          await updatePage(target.id, { icon: previous });
          await store.refresh();
        },
        redo: async () => {
          await updatePage(target.id, { icon });
          await store.refresh();
        },
      });
    } catch {
      setMenuError("没能保存图标");
    }
  }

  async function duplicatePage(source: LivePage) {
    setMenuError(null);
    if (!(await flushEditors())) return;
    try {
      const created = await copyPage(source.id);
      pushUndo({
        undo: async () => {
          await trashPage(created.id);
          await store.refresh();
        },
        redo: async () => {
          await restorePage(created.id);
          await store.refresh();
        },
      });
      await store.refresh();
    } catch {
      setMenuError("没能创建副本");
    }
  }

  async function trashOne(target: LivePage) {
    setMenuError(null);
    let phase: "pending" | "done" | "failed" = "pending";
    let cancel = false;
    const entry: PageUndo = {
      undo: async () => {
        if (phase === "pending") {
          cancel = true;
          return;
        }
        if (phase === "failed") {
          return;
        }
        await restorePage(target.id);
        await store.refresh();
      },
      redo: async () => {
        await store.trash(target.id);
      },
    };
    pushUndo(entry);
    try {
      await store.trash(target.id);
      phase = "done";
      if (previewId === target.id) {
        setPreviewId(null);
      }
      if (cancel) {
        await restorePage(target.id);
        await store.refresh();
      }
    } catch {
      phase = "failed";
      if (!cancel) {
        dropUndo(entry);
        setMenuError("没能移到垃圾箱");
      }
    }
  }

  async function moveOne(target: LivePage, parentId: string) {
    const previous = target.parentId;
    setMenuError(null);
    let phase: "pending" | "done" | "failed" = "pending";
    let cancel = false;
    const entry: PageUndo = {
      undo: async () => {
        if (phase === "pending") {
          cancel = true;
          return;
        }
        if (phase === "failed") {
          return;
        }
        await store.move(target.id, previous, null);
      },
      redo: async () => {
        await store.move(target.id, parentId, null);
      },
    };
    pushUndo(entry);
    try {
      const result = await store.move(target.id, parentId, null);
      if (result === "cycle") {
        phase = "failed";
        if (!cancel) {
          dropUndo(entry);
        }
        setMenuError(CYCLE);
        return;
      }
      phase = "done";
      if (cancel) {
        await store.move(target.id, previous, null);
      }
    } catch {
      phase = "failed";
      if (!cancel) {
        dropUndo(entry);
        setMenuError("没能移动页面");
      }
    }
  }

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
      const current = pageRef.current;
      if (!current) {
        return;
      }
      if (key === "d" && !event.shiftKey) {
        event.preventDefault();
        void duplicatePage(current);
        return;
      }
      if (key === "p" && event.shiftKey) {
        event.preventDefault();
        setMoving(current);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewId, store]);

  if (store.status === "loading" || (store.status === "ready" && !listed && lookup?.id !== id)) {
    return <p role="status" className="loading">正在读取</p>;
  }
  if (!page) {
    return (
      <div className="sheet">
        <h1>没有这一页</h1>
        <p className="note">
          <a href="#/library">回资料</a>
        </p>
      </div>
    );
  }

  return (
    <div className="sheet library-sheet">
      <nav className="crumb" aria-label="面包屑">
        {desktopBridge() && window.history.state?.fromSkills ? (
          <button type="button" className="ghost hit" onClick={() => window.history.back()}>返回题库</button>
        ) : null}
        <a href="#/library">{desktopBridge() ? "我的笔记" : "资料"}</a>
        {ancestors.map((item) => (
          <span key={item.id}>
            <span aria-hidden="true">/</span>
            <a href={pageHref(item.id)}>{pageLabel(item.title)}</a>
          </span>
        ))}
        <span>
          <span aria-hidden="true">/</span>
          <span aria-current="page">{pageLabel(draft)}</span>
        </span>
      </nav>
      {titleRecovery ? (
        <div className="draft-actions">
          <span>标题草稿（{new Date(titleRecovery.persistedAt).toLocaleString()}）{titleRecovery.value}</span>
          {page.title === titleRecovery.base && !titleDirty ? <button className="ghost" type="button" onClick={() => {
            titleKey.current = titleRecovery.key;
            editTitle(titleRecovery.value);
            setTitleRecovery(null);
            void enqueueTitle();
          }}>恢复标题</button> : null}
          <button type="button" className="ghost" onClick={() => downloadDraft(id, titleRecovery.value)}>另存标题</button>
          <button type="button" className="ghost" onClick={() => {
            void removeDraft(titleRecovery.key, titleRecovery).then(() => setTitleRecovery(null));
          }}>丢弃标题草稿</button>
        </div>
      ) : null}
      {titleDirty ? <p className="note">标题未保存</p> : null}
      {failed ? <p role="alert">没能保存标题
        <button type="button" className="ghost" onClick={() => void enqueueTitle()}>重试保存标题</button>
        <button type="button" className="ghost" onClick={() => downloadDraft(id, draft)}>另存标题</button>
        {titleDurable ? <button type="button" className="ghost" onClick={() => {
          if (titleWrites.current) return;
          pendingTitle.current = null;
          setTitleDirty(false);
          setFailed(false);
          setDraft(page.title);
          titleKey.current = titleKey.current.slice(0, titleKey.current.lastIndexOf("/") + 1) + crypto.randomUUID();
          setMenuError("标题草稿已保留，下次打开此页时可恢复。");
        }}>保留标题草稿并允许离开</button> : null}
      </p> : null}
      {menuError ? <p role="alert">{menuError}</p> : null}
      <div className="title-row">
        <PageMark name={page.icon} />
        <PageBlockMenu
          label={pageLabel(draft)}
          page={page}
          favorite={page.isFavorite}
          onRename={() => {
            inputRef.current?.focus();
            inputRef.current?.select();
          }}
          onFavorite={() => {
            void store.rememberFavorite(page.id, !page.isFavorite).catch(() => setMenuError("没能保存收藏"));
          }}
          onIcon={(icon) => {
            void changeIcon(page, icon);
          }}
          onTrash={() => {
            void trashOne(page);
          }}
          onDuplicate={() => {
            void duplicatePage(page);
          }}
          onMove={() => setMoving(page)}
          onPreview={() => void changePreview(page.id)}
          onInserted={() => setEpoch((value) => value + 1)}
        />
        {slashAt !== null ? (
          <TemplateInsertMenu
            pageId={page.id}
            afterBlockId={slashAt}
            onClose={() => setSlashAt(null)}
            onResult={(result) => {
              setInsertStatus(result);
              setSlashAt(null);
              if (result.role === "status") {
                setEpoch((value) => value + 1);
              }
            }}
          />
        ) : null}
        {insertStatus ? (
          <p className="page-menu-status" role={insertStatus.role}>
            {insertStatus.text}
          </p>
        ) : null}
        <input
          ref={inputRef}
          className="title-input"
          aria-label="页面标题"
          value={draft}
          placeholder={pageLabel("")}
          onChange={(event) => editTitle(event.currentTarget.value)}
          onBlur={() => {
            void enqueueTitle();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
        <HistoryButton
          pageId={page.id}
          beforeRestore={requireSaved}
          onRestored={async () => {
            await store.refresh();
            setEpoch((value) => value + 1);
          }}
        />
      </div>
      {templateNote ? <p className="note template-note">这是模板，资料列表里不会出现</p> : null}
      <PageChildren
        parent={page}
        index={store.index}
        onIcon={changeIcon}
        onTrash={trashOne}
        onDuplicate={duplicatePage}
        onMove={setMoving}
        onPreview={(next) => void changePreview(next)}
        onFavorite={(target) => {
          void store.rememberFavorite(target.id, !target.isFavorite).catch(() => setMenuError("没能保存收藏"));
        }}
        onRenameTitle={(target, title) => {
          const previous = target.title;
          void store.rename(target.id, title).then(() => {
            pushUndo({
              undo: async () => {
                await store.rename(target.id, previous);
              },
              redo: async () => {
                await store.rename(target.id, title);
              },
            });
          }).catch(() => setMenuError("没能保存标题"));
        }}
      />
      <PageSurface key={`${page.id}:${epoch}`} page={page} pages={pages} onTemplate={setSlashAt} />
      {previewId ? (
        <aside ref={previewPanel} className="side-preview" aria-label="侧边预览">
          <button type="button" className="ghost db-hit" onClick={() => void changePreview(null)}>
            关闭预览
          </button>
          {previewId === page.id ? (
            <p className="note">这一页已经打开</p>
          ) : (
            <PageEditor key={previewId} pageId={previewId} pages={pages} />
          )}
        </aside>
      ) : null}
      {moving ? (
        <PagePicker
          title="移动到"
          pages={pages
            .filter((item) => item.id !== moving.id && !isUnder(store.index, moving.id, item.id))
            .map((item) => ({ id: item.id, label: pageLabel(item.title) }))}
          onClose={() => setMoving(null)}
          onPick={(parentId) => {
            const target = moving;
            setMoving(null);
            void moveOne(target, parentId);
          }}
        />
      ) : null}
    </div>
  );
}

function PageChildRow({
  child,
  onIcon,
  onTrash,
  onDuplicate,
  onMove,
  onPreview,
  onFavorite,
  onRenameTitle,
}: {
  child: LivePage;
  onIcon: (page: LivePage, icon: string | null) => void;
  onTrash: (page: LivePage) => void;
  onDuplicate: (page: LivePage) => void;
  onMove: (page: LivePage) => void;
  onPreview: (id: string) => void;
  onFavorite: (page: LivePage) => void;
  onRenameTitle: (page: LivePage, title: string) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(child.title);
  const label = pageLabel(child.title);
  useEffect(() => {
    setTitle(child.title);
  }, [child.title]);
  return (
    <li className="page-child">
      <PageMark name={child.icon} />
      <PageBlockMenu
        label={label}
        page={child}
        favorite={child.isFavorite}
        onRename={() => setRenaming(true)}
        onFavorite={() => onFavorite(child)}
        onIcon={(icon) => onIcon(child, icon)}
        onTrash={() => onTrash(child)}
        onDuplicate={() => onDuplicate(child)}
        onMove={() => onMove(child)}
        onPreview={() => onPreview(child.id)}
      />
      {renaming ? (
        <input
          className="tree-rename"
          aria-label="页面标题"
          value={title}
          autoFocus
          onChange={(event) => setTitle(event.currentTarget.value)}
          onBlur={() => {
            setRenaming(false);
            if (title !== child.title) {
              onRenameTitle(child, title);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
        />
      ) : (
        <a href={pageHref(child.id)}>{label}</a>
      )}
    </li>
  );
}

function PageChildren({
  parent,
  index,
  onIcon,
  onTrash,
  onDuplicate,
  onMove,
  onPreview,
  onFavorite,
  onRenameTitle,
}: {
  parent: LivePage;
  index: PageIndex;
  onIcon: (page: LivePage, icon: string | null) => void;
  onTrash: (page: LivePage) => void;
  onDuplicate: (page: LivePage) => void;
  onMove: (page: LivePage) => void;
  onPreview: (id: string) => void;
  onFavorite: (page: LivePage) => void;
  onRenameTitle: (page: LivePage, title: string) => void;
}) {
  const ids = index.childrenOf.get(parent.id) ?? [];
  if (ids.length === 0) {
    return null;
  }
  return (
    <ul className="page-children">
      {ids.map((childId) => {
        const child = index.byId.get(childId);
        if (!child) {
          return null;
        }
        return (
          <PageChildRow
            key={child.id}
            child={child}
            onIcon={onIcon}
            onTrash={onTrash}
            onDuplicate={onDuplicate}
            onMove={onMove}
            onPreview={onPreview}
            onFavorite={onFavorite}
            onRenameTitle={onRenameTitle}
          />
        );
      })}
    </ul>
  );
}

export function LibraryPage({ hash }: { hash: string }) {
  const id = libraryPageId(hash);
  if (id) {
    return <PageDetail key={id} id={id} />;
  }
  return <LibraryList />;
}

type TrashEntry = {
  kind: "page" | "block";
  id: string;
  title: string;
  deletedAt: string;
  pageTitle: string;
};

function trashEntries(loaded: { pages: TrashPage[]; blocks: TrashBlock[] }): TrashEntry[] {
  const pages = loaded.pages.map((page) => ({ kind: "page" as const, id: page.id, title: page.title, deletedAt: page.deletedAt, pageTitle: "" }));
  const blocks = loaded.blocks.map((block) => ({
    kind: "block" as const,
    id: block.id,
    title: block.title,
    deletedAt: block.deletedAt,
    pageTitle: block.pageTitle,
  }));
  return [...pages, ...blocks].sort((left, right) => {
    if (left.deletedAt !== right.deletedAt) {
      return left.deletedAt < right.deletedAt ? 1 : -1;
    }
    return left.id < right.id ? -1 : 1;
  });
}

export function TrashPage() {
  const store = usePages();
  const [rows, setRows] = useState<TrashEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pending, setPending] = useState<TrashEntry | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const now = Date.now();

  async function reload() {
    const next = await loadAllTrash();
    setRows(trashEntries(next));
    setFailed(false);
  }

  useEffect(() => {
    let alive = true;
    loadAllTrash().then(
      (next) => {
        if (alive) {
          setRows(trashEntries(next));
        }
      },
      () => {
        if (alive) {
          setFailed(true);
        }
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  async function onRestore(id: string) {
    setBusyId(id);
    setActionError(null);
    try {
      await (rows?.find((item) => item.id === id)?.kind === "block" ? restoreTrashBlock(id) : restorePage(id));
      await store.refresh();
      await reload();
    } catch {
      setActionError("没能恢复页面");
    } finally {
      setBusyId(null);
    }
  }

  async function onPurge(id: string) {
    setBusyId(id);
    setActionError(null);
    setPending(null);
    try {
      await (pending?.kind === "block" ? purgeTrashBlock(id) : purgePage(id));
      await reload();
    } catch (error) {
      setActionError(error instanceof ApiError && error.status === 409 ? "仍有关联的内联库、历史版本或附件，已暂停彻底删除。" : "没能彻底删除");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="sheet library-sheet">
      <h1>垃圾箱</h1>
      <p className="note trash-note">超过 {TRASH_RETENTION_MS / (24 * 60 * 60 * 1000)} 天会自动彻底删除</p>
      {rows === null && !failed ? <p role="status" className="loading">正在读取</p> : null}
      {failed ? <p role="alert">没能读取垃圾箱</p> : null}
      {actionError ? <p role="alert">{actionError}</p> : null}
      {rows !== null && rows.length === 0 ? <p className="note">垃圾箱是空的</p> : null}
      {rows !== null && rows.length > 0 ? (
        <table className="pages">
          <thead>
            <tr>
              <th scope="col">页面</th>
              <th scope="col">删除时间</th>
              <th scope="col">剩余天数</th>
              <th scope="col" className="row-actions">操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((page) => {
              const label = pageLabel(page.title);
              return (
                <tr key={`${page.kind}:${page.id}`}>
                  <td>
                    {label}
                    {page.kind === "block" && page.pageTitle !== "" ? <span className="when"> {pageLabel(page.pageTitle)}</span> : null}
                  </td>
                  <td className="when">{deletedClock(page.deletedAt)}</td>
                  <td className="when">{remainingDays(page.deletedAt, now)} 天</td>
                  <td className="row-actions">
                    <button type="button" className="ghost" disabled={busyId === page.id} onClick={() => void onRestore(page.id)}>
                      恢复
                    </button>
                    <button type="button" className="ghost" disabled={busyId === page.id} onClick={() => setPending(page)}>
                      彻底删除
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
      {pending ? (
        <ConfirmPurge
          label={pageLabel(pending.title)}
          withPages={pending.kind === "page"}
          onCancel={() => setPending(null)}
          onConfirm={() => void onPurge(pending.id)}
        />
      ) : null}
    </div>
  );
}

function ConfirmPurge({
  label,
  withPages,
  onCancel,
  onConfirm,
}: {
  label: string;
  withPages: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <Dialog aria-labelledby="purge-title" onDismiss={onCancel}>
      <h2 id="purge-title">彻底删除</h2>
      <p>彻底删除「{label}」后不能恢复。{withPages ? "下面的页面会一起删掉。" : null}</p>
      <div className="dialog-actions">
        <DialogCancel />
        <button type="button" className="ghost danger" onClick={onConfirm}>
          彻底删除
        </button>
      </div>
    </Dialog>
  );
}
