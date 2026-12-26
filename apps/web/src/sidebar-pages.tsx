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
import { type LivePage } from "@workbench/domain";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { PageMark } from "./block-menu";
import { libraryPageId, pageHref } from "./nav";
import { CYCLE, Chevron, PageGlyph, usePages, type PageStore } from "./page-store";
import { INDENT, isUnder, pageLabel, planMove, visibleRows, type PageIndex } from "./page-tree";

const treeKeyboardCoordinates: KeyboardCoordinateGetter = (event, args) => {
  if (event.code === "ArrowRight" || event.code === "ArrowLeft") {
    event.preventDefault();
    const step = event.code === "ArrowRight" ? INDENT : -INDENT;
    return { x: args.currentCoordinates.x + step, y: args.currentCoordinates.y };
  }
  return sortableKeyboardCoordinates(event, args);
};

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


export function SidebarPages({ hash }: { hash: string }) {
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
    const overId = event.over ? String(event.over.id) : activeId;
    const plan = planMove(index, rows, activeId, overId, offset);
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

  return (
    <>
      {status === "loading" ? <p className="side-note" role="status">正在读取</p> : null}
      {problem ? <p className="side-note" role="alert">{problem}</p> : null}
      {notice ? <p className="side-note" role="alert">{notice}</p> : null}
      {status === "ready" && rows.length > 0 ? (
        <DndContext
          sensors={sensors}
          collisionDetection={closestCenter}
          accessibility={{ announcements: dragAnnouncements, screenReaderInstructions: dragInstructions }}
          onDragStart={() => {
            depthOffset.current = 0;
            setNotice(null);
          }}
          onDragEnd={onDragEnd}
          onDragCancel={() => {
            depthOffset.current = 0;
          }}
        >
          <SortableContext items={rows.map((row) => row.id)} strategy={verticalListSortingStrategy}>
            <div role="tree" aria-label="页面树" onKeyDown={onTreeKeyDown}>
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
                  menuRef={menuRef}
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
      ) : null}
      <section aria-label="收藏">
        <p className="side-label">收藏</p>
        {favorites.length === 0 ? <p className="side-note">还没有收藏</p> : null}
        {favorites.map((page) => (
          <a key={page.id} href={pageHref(page.id)} aria-label={pageLabel(page.title)} aria-current={page.id === currentId ? "page" : undefined}>
            <PageGlyph />
            <span className="side-title" data-label={pageLabel(page.title)} />
          </a>
        ))}
      </section>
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
  menuRef: RefObject<HTMLDivElement | null>;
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
  const sortable = useSortable({ id: props.id, animateLayoutChanges: () => false });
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
    <div>
      <div
        id={`tree-item-${page.id}`}
        role="treeitem"
        aria-label={label}
        aria-level={props.depth + 1}
        aria-expanded={kids.length > 0 ? expanded : undefined}
        aria-current={page.id === props.currentId ? "page" : undefined}
        tabIndex={props.activeItem === page.id ? 0 : -1}
        data-page-id={page.id}
        data-current={page.id === props.currentId ? "true" : undefined}
        className={props.menuId === page.id ? "tree-row menu-open" : "tree-row"}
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

