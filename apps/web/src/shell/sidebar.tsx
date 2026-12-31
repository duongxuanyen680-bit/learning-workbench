import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { DndContext, PointerSensor, closestCenter, useSensor, useSensors } from "@dnd-kit/core";
import { SortableContext, arrayMove, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Dialog, DialogCancel } from "../ui/dialog";
import { Icon } from "../ui/icon";
import { useThumb } from "../ui/motion";
import { desktopLabel, pages, personalPages, studyPages } from "../platform/nav";
import { PromptKeyboardSensor, dropId } from "../ui/prompt-keyboard-sensor";

const storageKey = "workbench.sidebar.v1";
// 网页版没有自定义，只记住收没收起，展开后不留记录。
const webKey = "workbench.sidebar";
const sections = { study: "考研复习", personal: "个人空间", tree: "笔记目录", favorites: "收藏" };
const extras = ["tree", "favorites", "subjects", "trash"] as const;
type Section = keyof typeof sections;
type Link = typeof studyPages[number] | typeof personalPages[number];
type SidebarItem = Link | typeof extras[number];
type Layout = {
  collapsed: boolean;
  collapseTo: "icons" | "hidden";
  folded: Section[];
  hidden: SidebarItem[];
  study: Link[];
  personal: Link[];
};

const defaults: Layout = {
  collapsed: false,
  collapseTo: "icons",
  folded: [],
  hidden: [],
  study: [...studyPages],
  personal: [...personalPages],
};

/** 页面所在的分组名，不属于任何分组时是 null。 */
export function sectionTitle(id: string | undefined): string | null {
  if (studyPages.some((item) => item === id)) return sections.study;
  return personalPages.some((item) => item === id) ? sections.personal : null;
}

function itemLabel(id: SidebarItem) {
  if (id === "tree" || id === "favorites") return sections[id];
  const page = pages.find((item) => item.id === id);
  return page ? desktopLabel(page) : id;
}

function known<T extends string>(raw: unknown, allowed: readonly T[]): T[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((id): id is T => allowed.includes(id)))];
}

// 只认固定的入口标识，不保存笔记或目录内容。新版本新增的入口追加到本组末尾。
function ordered(raw: unknown, allowed: readonly Link[]) {
  const saved = known(raw, allowed);
  return [...saved, ...allowed.filter((id) => !saved.includes(id))];
}

function readLayout(): Layout {
  try {
    const raw = JSON.parse(localStorage.getItem(storageKey) ?? "null");
    if (!raw) return defaults;
    return {
      collapsed: raw.collapsed === true,
      collapseTo: raw.collapseTo === "hidden" ? "hidden" : "icons",
      folded: known(raw.folded, Object.keys(sections) as Section[]),
      hidden: known(raw.hidden, [...studyPages, ...personalPages, ...extras]),
      study: ordered(raw.study, studyPages),
      personal: ordered(raw.personal, personalPages),
    };
  } catch {
    return defaults;
  }
}

function readWebLayout(): Layout {
  let collapsed = false;
  try {
    collapsed = localStorage.getItem(webKey) === "folded";
  } catch {
    // 读不到就按展开处理。
  }
  return { ...defaults, collapsed, collapseTo: "hidden" };
}

function saveLayout(desktop: boolean, layout: Layout) {
  if (desktop) localStorage.setItem(storageKey, JSON.stringify(layout));
  else if (layout.collapsed) localStorage.setItem(webKey, "folded");
  else localStorage.removeItem(webKey);
}

function toggle<T>(items: T[], id: T) {
  return items.includes(id) ? items.filter((item) => item !== id) : [...items, id];
}

/** 桌面和网页共用的收起状态与快捷键。beforeToggle 在布局变化前记下正文位置，供弹簧过渡使用。 */
export type Sidebar = ReturnType<typeof useSidebar>;

export function useSidebar(desktop: boolean, narrow: boolean, beforeToggle: () => void) {
  const [layout, setLayout] = useState(() => desktop ? readLayout() : readWebLayout());
  const [editing, setEditing] = useState(false);
  const [temporary, setTemporary] = useState(false);
  const compact = !narrow && layout.collapsed;
  const rail = compact && layout.collapseTo === "icons";

  useEffect(() => {
    if (layout === defaults) return;
    try {
      saveLayout(desktop, layout);
      setTemporary(false);
    } catch {
      setTemporary(true);
    }
  }, [desktop, layout]);

  function toggleSidebar() {
    beforeToggle();
    setLayout((current) => ({ ...current, collapsed: !current.collapsed }));
  }

  useEffect(() => {
    if (narrow || editing) return;
    function shortcut(event: KeyboardEvent) {
      if (event.key !== "\\" || !(event.ctrlKey || event.metaKey) || event.shiftKey || event.altKey ||
        event.isComposing || event.repeat || event.defaultPrevented ||
        document.querySelector("dialog[open], .ky-skills.is-focused") ||
        (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable]"))) return;
      event.preventDefault();
      document.getElementById("sidebar-toggle")?.focus({ preventScroll: true });
      toggleSidebar();
    }
    window.addEventListener("keydown", shortcut);
    return () => window.removeEventListener("keydown", shortcut);
  }, [narrow, editing]);

  function group(id: Section, children: ReactNode, count?: number) {
    if ((id === "tree" || id === "favorites") && (rail || layout.hidden.includes(id) || !count)) return null;
    const folded = layout.folded.includes(id);
    if (rail && folded) return null;
    return (
      <section className="side-group" aria-label={sections[id]}>
        {!rail ? (
          <button type="button" className="side-disclosure" aria-expanded={!folded}
            aria-controls={"side-" + id} aria-label={(folded ? "展开" : "收起") + sections[id]}
            onClick={() => setLayout((current) => ({ ...current, folded: toggle(current.folded, id) }))}>
            {sections[id]}
            {count !== undefined ? <span>{count}</span> : null}
            <Icon id="right" size={14} />
          </button>
        ) : null}
        <div id={"side-" + id} className="side-links" hidden={folded}>{children}</div>
      </section>
    );
  }

  function links(id: "study" | "personal", render: (id: Link) => ReactNode) {
    const visible = layout[id].filter((item) => !layout.hidden.includes(item));
    return visible.length ? group(id, visible.map(render)) : null;
  }

  const dialog = editing ? (
    <SidebarDialog initial={layout} onCancel={() => setEditing(false)}
      onSave={(next) => { setLayout(next); setEditing(false); }} />
  ) : null;

  return {
    dialog, editing, compact, rail, hidden: compact && !rail, temporary,
    toggleSidebar, links, group, customize: () => setEditing(true),
    visible: (id: SidebarItem) => !layout.hidden.includes(id),
  };
}

type ItemProps = { id: SidebarItem; checked: boolean; onChange: () => void };

function Visibility({ id, checked, onChange }: ItemProps) {
  return (
    <label className="sidebar-option">
      <Icon id={id} />
      <span>{itemLabel(id)}</span>
      <input type="checkbox" checked={checked} onChange={onChange} />
    </label>
  );
}

function SortableLink(props: ItemProps) {
  const { setNodeRef, setActivatorNodeRef, attributes, listeners, transform, transition, isDragging } = useSortable({
    id: props.id, attributes: { roleDescription: "可排序的入口" },
  });
  return (
    <div className="sidebar-sort-row" ref={setNodeRef} data-moving={isDragging || undefined}
      style={{ transform: transform ? CSS.Translate.toString({ ...transform, x: 0 }) : undefined, transition }}>
      <button type="button" className="tool sidebar-handle" ref={setActivatorNodeRef}
        {...attributes} {...listeners} aria-label={"移动" + itemLabel(props.id)} title="拖动排序，或按空格后用上下方向键移动">
        <Icon id="grip" size={20} />
      </button>
      <Visibility {...props} />
    </div>
  );
}

function SortableGroup({ group, items, hidden, onChange, onSort }: {
  group: "study" | "personal";
  items: Link[];
  hidden: SidebarItem[];
  onChange: (id: SidebarItem) => void;
  onSort: (items: Link[]) => void;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(PromptKeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  return (
    <section aria-label={sections[group]}>
      <h3>{sections[group]}</h3>
      <DndContext sensors={sensors} collisionDetection={closestCenter}
        accessibility={{
          screenReaderInstructions: { draggable: "按空格拿起，上下方向键移动，再按空格放下。按 Esc 取消移动。" },
          announcements: {
            onDragStart: () => "已拿起入口",
            onDragOver: ({ over }) => over ? "第 " + (items.indexOf(over.id as Link) + 1) + " 位" : undefined,
            onDragEnd: () => "已放下入口",
            onDragCancel: () => "已取消移动",
          },
        }}
        onDragEnd={(event) => {
          const from = items.indexOf(event.active.id as Link);
          const to = items.indexOf(dropId(event) as Link);
          if (to >= 0 && from !== to) onSort(arrayMove(items, from, to));
        }}>
        <SortableContext items={items} strategy={verticalListSortingStrategy}>
          {items.map((id) => (
            <SortableLink key={id} id={id} checked={!hidden.includes(id)} onChange={() => onChange(id)} />
          ))}
        </SortableContext>
      </DndContext>
    </section>
  );
}

function SidebarDialog({ initial, onSave, onCancel }: {
  initial: Layout;
  onSave: (layout: Layout) => void;
  onCancel: () => void;
}) {
  const [draft, setDraft] = useState(initial);
  const title = useId();
  const mode = useRef<HTMLDivElement>(null);
  useThumb(mode, "[aria-pressed=true]");

  function changeVisibility(id: SidebarItem) {
    setDraft((current) => ({ ...current, hidden: toggle(current.hidden, id) }));
  }

  return (
    <Dialog className="sidebar-dialog" aria-labelledby={title} onDismiss={onCancel}>
      <header>
        <h2 id={title}>自定义侧栏</h2>
        <button className="tool" type="button" aria-label="关闭" onClick={onCancel}><Icon id="close" size={18} /></button>
      </header>
      <div className="sidebar-options">
        <div className="sidebar-mode">
          <h3>收起侧栏时</h3>
          <div ref={mode} role="group" className="segments seg" aria-label="收起方式">
            {(["icons", "hidden"] as const).map((way) => (
              <button key={way} type="button" aria-pressed={draft.collapseTo === way}
                onClick={() => setDraft({ ...draft, collapseTo: way })}>
                <Icon id={way === "icons" ? "rail" : "blank"} />
                {way === "icons" ? "仅留图标" : "完全隐藏"}
              </button>
            ))}
          </div>
        </div>
        <p className="note">勾选要显示的入口，拖动手柄调整组内顺序。隐藏后仍可用 Ctrl K 打开页面。</p>
        <div className="sidebar-columns">
          {(["study", "personal"] as const).map((group) => (
            <SortableGroup key={group} group={group} items={draft[group]} hidden={draft.hidden}
              onChange={changeVisibility} onSort={(items) => setDraft({ ...draft, [group]: items })} />
          ))}
        </div>
        <section>
          <h3>其他入口</h3>
          <div className="sidebar-columns">
            {extras.map((id) => (
              <Visibility key={id} id={id} checked={!draft.hidden.includes(id)} onChange={() => changeVisibility(id)} />
            ))}
          </div>
        </section>
      </div>
      <footer>
        <button type="button" className="ghost hit" onClick={() => setDraft({ ...defaults })}>恢复默认</button>
        <DialogCancel className="ghost hit" />
        <button type="button" className="primary hit" onClick={() => onSave(draft)}>保存</button>
      </footer>
    </Dialog>
  );
}
