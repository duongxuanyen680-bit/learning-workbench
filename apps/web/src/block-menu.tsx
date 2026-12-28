import { useLeave, useSheet } from "./motion";
import { afterSaved } from "./editor-save";
import type { BlockNoteEditor } from "@blocknote/core";
import { SideMenuExtension } from "@blocknote/core/extensions";
import { useBlockNoteEditor, useExtension, useExtensionState } from "@blocknote/react";
import { sortKeyBetween, type LivePage } from "@workbench/domain";
import { closeHistory, undoDepth } from "prosemirror-history";
import { createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type RefObject } from "react";
import { createPortal } from "react-dom";
import {
  claimIntent,
  downloadName,
  downloadText,
  insertPageTemplate,
  listTemplates,
  loadPageBlocks,
  loadPageMarkdown,
  putBlockDiff,
  savePageAsTemplate,
  settleIntent,
  type TemplateSummary,
} from "./api";
import { deletedClock, pageLabel } from "./page-tree";

export const EditorPageContext = createContext<{ pageId: string; times: ReadonlyMap<string, string> }>({
  pageId: "",
  times: new Map(),
});

type Extra = {
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  at?: number;
};

export type EditorSessionApi = {
  undo: () => boolean;
  redo: () => boolean;
  push: (entry: Extra) => void;
  duplicate: (blockId: string) => void;
  move: (blockId: string) => void;
  copied: (message: string) => void;
};

const sessions = new WeakMap<object, EditorSessionApi>();

export function bindEditorSession(editor: object, api: EditorSessionApi): () => void {
  sessions.set(editor, api);
  return () => {
    if (sessions.get(editor) === api) {
      sessions.delete(editor);
    }
  };
}

export function sessionOf(editor: object): EditorSessionApi | undefined {
  return sessions.get(editor);
}

const CONVERT = [
  { type: "paragraph", label: "段落" },
  { type: "heading", level: 1, label: "标题 1" },
  { type: "heading", level: 2, label: "标题 2" },
  { type: "heading", level: 3, label: "标题 3" },
  { type: "bulletListItem", label: "无序列表" },
  { type: "numberedListItem", label: "有序列表" },
  { type: "checkListItem", label: "待办列表" },
  { type: "toggleListItem", label: "折叠列表" },
  { type: "quote", label: "引用" },
  { type: "callout", label: "提示" },
  { type: "codeBlock", label: "代码" },
  { type: "mathBlock", label: "公式" },
  { type: "divider", label: "分隔线" },
] as const;

const COLORS = [
  ["default", "默认"],
  ["gray", "灰色"],
  ["brown", "棕色"],
  ["red", "红色"],
  ["orange", "橙色"],
  ["yellow", "黄色"],
  ["green", "绿色"],
  ["blue", "蓝色"],
] as const;

const ICONS = [
  ["bookmark", "书签"],
  ["star", "星标"],
  ["note", "笔记"],
] as const;

export function iconLabel(name: string | null): string {
  if (name === null || name === "") {
    return "没有图标";
  }
  return ICONS.find(([id]) => id === name)?.[1] ?? "没有图标";
}

const PLAIN = new Set(["codeBlock", "mathBlock"]);
const NONE = new Set(["divider"]);
const NO_COLOR = new Set(["callout", "mathBlock"]);

type LooseBlock = {
  id: string;
  type: string;
  props: Record<string, unknown>;
  content?: unknown;
  children?: LooseBlock[];
};

type Upsert = {
  id: string;
  parentBlockId: string | null;
  sortKey: string;
  type: string;
  props: Record<string, unknown>;
  content: unknown;
  baseVersion: null;
};

function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  let text = "";
  for (const item of content) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const node = item as { text?: unknown; content?: unknown };
    if (typeof node.text === "string") {
      text += node.text;
    }
    if (node.content !== undefined) {
      text += textOf(node.content);
    }
  }
  return text;
}

export function measureText(value: string): { words: number; chars: number } {
  const chars = Array.from(value);
  return { words: chars.filter((ch) => !/\s/u.test(ch)).length, chars: chars.length };
}

function blockPlain(block: LooseBlock): string {
  return `${textOf(block.content)}${(block.children ?? []).map(blockPlain).join("")}`;
}

function contentFor(type: string, block: LooseBlock): unknown {
  if (NONE.has(type)) {
    return undefined;
  }
  if (PLAIN.has(type)) {
    return textOf(block.content);
  }
  if (Array.isArray(block.content)) {
    return block.content;
  }
  const text = textOf(block.content);
  return text === "" ? [] : [{ type: "text", text, styles: {} }];
}

function propsFor(type: string, level: number | undefined, block: LooseBlock): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  if (type === "heading") {
    props.level = level ?? 1;
  }
  if (type === "checkListItem") {
    props.checked = false;
  }
  if (!NO_COLOR.has(type) && !NONE.has(type)) {
    if (typeof block.props.textColor === "string") {
      props.textColor = block.props.textColor;
    }
    if (typeof block.props.backgroundColor === "string") {
      props.backgroundColor = block.props.backgroundColor;
    }
    if (typeof block.props.textAlignment === "string") {
      props.textAlignment = block.props.textAlignment;
    }
  }
  return props;
}

function libraryHash(pageId: string, blockId?: string): string {
  const page = encodeURIComponent(pageId);
  const extra = blockId ? `/${encodeURIComponent(blockId)}` : "";
  return `${location.origin}${location.pathname}${location.search}#/library/${page}${extra}`;
}

async function writeLink(url: string): Promise<void> {
  await navigator.clipboard.writeText(url);
}

function openLibraryTab(pageId: string): void {
  window.open(libraryHash(pageId), "_blank", "noopener");
}

function Icon({ d }: { d: string }) {
  return (
    <svg className="icon" viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

const GLYPH: Record<string, string> = {
  convert: "M7 7h10M14 4l3 3-3 3M17 17H7M10 14l-3 3 3 3",
  color: "M12 3.5a8.5 8.5 0 1 0 0 17 8.5 8.5 0 0 0 0-17Z M12 3.5v17",
  icon: "M12 3.5l2.2 4.6 5 .7-3.6 3.5.9 5.1L12 15.8 7.5 17.4l.9-5.1L4.8 8.8l5-.7L12 3.5Z",
  star: "M12 4l2 4.4 4.8.6-3.5 3.3.9 4.8L12 15.2 7.8 17.1l.9-4.8L5.2 9l4.8-.6L12 4Z",
  rename: "M4 20h4l10-10-4-4L4 16v4Z",
  tab: "M6 6h8l4 4v8a1 1 0 0 1-1 1H6a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1Z",
  preview: "M4 6h16v12H4V6Z M14 6v12",
  link: "M10 13a4 4 0 0 0 6 0l2-2a4 4 0 0 0-6-6l-1 1 M14 11a4 4 0 0 0-6 0l-2 2a4 4 0 0 0 6 6l1-1",
  copy: "M8 8h10v12H8V8Z M6 16H5a1 1 0 0 1-1-1V5a1 1 0 0 1 1-1h10a1 1 0 0 1 1 1v1",
  move: "M5 12h14M13 6l6 6-6 6",
  trash: "M5 7h14M9 7V5h6v2M8 7l1 13h6l1-13",
  check: "M5 12.5 9.2 17 19 7",
  bookmark: "M7 4h10a1 1 0 0 1 1 1v15l-6-3-6 3V5a1 1 0 0 1 1-1Z",
  note: "M7 3.5h7l5 5V20a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4.5a1 1 0 0 1 1-1Z M14 3.5V9h5",
};

export function PageMark({ name }: { name: string | null }) {
  if (!name || !(name in GLYPH)) {
    return null;
  }
  return (
    <svg className="icon" viewBox="0 0 24 24" width="20" height="20" data-icon={name} aria-hidden="true">
      <path d={GLYPH[name] ?? ""} />
    </svg>
  );
}

function Grip() {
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

function PageGrip() {
  return (
    <svg className="grip" viewBox="0 0 24 24" width="24" height="24" aria-hidden="true">
      <circle cx="8.5" cy="6.5" r="1.8" />
      <circle cx="15.5" cy="6.5" r="1.8" />
      <circle cx="8.5" cy="12" r="1.8" />
      <circle cx="15.5" cy="12" r="1.8" />
      <circle cx="8.5" cy="17.5" r="1.8" />
      <circle cx="15.5" cy="17.5" r="1.8" />
    </svg>
  );
}

type ChildItem = {
  id: string;
  label: string;
  run: () => void;
  group?: string;
  swatch?: { tone: "text" | "background"; color: string };
  checked?: boolean;
};

type Item = {
  id: string;
  label: string;
  hint?: string;
  icon: string;
  disabled?: boolean;
  children?: ChildItem[];
  run?: () => void;
};

function placeTree(block: LooseBlock, afterKey: string | null): Upsert[] {
  const rows: Upsert[] = [];
  function walk(nodes: LooseBlock[], parentId: string | null, firstKey: string | null) {
    let prev: string | null = null;
    nodes.forEach((node, index) => {
      const key = index === 0 && firstKey ? firstKey : sortKeyBetween(prev, null);
      prev = key;
      const id = crypto.randomUUID();
      rows.push({
        id,
        parentBlockId: parentId,
        sortKey: key,
        type: node.type,
        props: { ...node.props },
        content: node.content === undefined ? null : node.content,
        baseVersion: null,
      });
      walk(node.children ?? [], id, null);
    });
  }
  const rootKey = sortKeyBetween(afterKey, null);
  walk([block], null, rootKey);
  return rows;
}

export async function moveBlockTo(editor: BlockNoteEditor<any, any, any>, blockId: string, targetPageId: string): Promise<void> {
  const block = editor.getBlock(blockId) as LooseBlock | undefined;
  if (!block) {
    return;
  }
  const existing = await loadPageBlocks(targetPageId);
  const roots = existing.filter((item) => item.parentBlockId === null).sort((a, b) => (a.sortKey < b.sortKey ? -1 : 1));
  const after = roots.length > 0 ? roots[roots.length - 1]!.sortKey : null;
  const upserts = placeTree(block, after);
  const written = await putBlockDiff(targetPageId, { upserts, deletes: [] });
  const versions = new Map(written.map((item) => [item.id, item.version]));
  const api = sessionOf(editor);
  const remoteDeletes = () => ({
    upserts: [],
    deletes: upserts.map((item) => ({ id: item.id, baseVersion: versions.get(item.id) ?? 1 })),
  });
  try {
    editor.removeBlocks([blockId]);
  } catch {
    try {
      await putBlockDiff(targetPageId, remoteDeletes());
    } catch {
      api?.push({
        async undo() {
          await putBlockDiff(targetPageId, remoteDeletes());
        },
        async redo() {
          const again = await putBlockDiff(targetPageId, { upserts, deletes: [] });
          for (const item of again) {
            versions.set(item.id, item.version);
          }
        },
      });
    }
    throw new Error("move");
  }
  const view = editor.prosemirrorView;
  view.dispatch(closeHistory(view.state.tr));
  api?.push({
    at: undoDepth(editor.prosemirrorState),
    async undo() {
      editor.undo();
      await putBlockDiff(targetPageId, remoteDeletes());
    },
    async redo() {
      const again = await putBlockDiff(targetPageId, { upserts, deletes: [] });
      for (const item of again) {
        versions.set(item.id, item.version);
      }
      editor.redo();
    },
  });
}

export function duplicateBlock(editor: BlockNoteEditor<any, any, any>, blockId: string): void {
  const block = editor.getBlock(blockId) as LooseBlock | undefined;
  if (!block) {
    return;
  }
  editor.insertBlocks(
    [
      {
        type: block.type,
        props: { ...block.props },
        content: block.content,
        children: block.children ?? [],
      } as never,
    ],
    block as never,
    "after",
  );
}

function convertBlock(editor: BlockNoteEditor<any, any, any>, block: LooseBlock, type: string, level?: number) {
  const next: { type: string; props: Record<string, unknown>; content?: unknown } = {
    type,
    props: propsFor(type, level, block),
  };
  const content = contentFor(type, block);
  if (content !== undefined) {
    next.content = content;
  }
  editor.updateBlock(block.id, next as never);
}

function paintBlock(editor: BlockNoteEditor<any, any, any>, block: LooseBlock, key: "textColor" | "backgroundColor", value: string) {
  editor.updateBlock(block.id, { props: { [key]: value } } as never);
}

function MenuRow({ item, onOpen, onRun }: { item: Item; onOpen?: () => void; onRun: () => void }) {
  return (
    <button
      type="button"
      role="menuitem"
      className="block-menu-item"
      aria-haspopup={item.children ? "menu" : undefined}
      aria-keyshortcuts={item.hint?.replace("Ctrl", "Control")}
      aria-disabled={item.disabled || undefined}
      disabled={item.disabled}
      onClick={() => {
        if (item.children && onOpen) {
          onOpen();
          return;
        }
        onRun();
      }}
      onKeyDown={(event) => {
        if (event.key === "ArrowRight" && item.children && onOpen) {
          event.preventDefault();
          event.stopPropagation();
          onOpen();
        }
      }}
    >
      <Icon d={GLYPH[item.icon] ?? GLYPH.note!} />
      <span className="block-menu-label">{item.label}</span>
      {item.hint ? <span className="block-menu-key">{item.hint}</span> : null}
      {item.children ? <span className="block-menu-key" aria-hidden="true">›</span> : null}
    </button>
  );
}

function useMenuKeys(onEscape: () => void, closeOnEscape: boolean) {
  const escapeRef = useRef(onEscape);
  escapeRef.current = onEscape;
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const node = document.querySelector<HTMLElement>(".block-ops");
      if (!node) {
        return;
      }
      const items = Array.from(node.querySelectorAll<HTMLElement>("[role=menuitem]:not([disabled])"));
      const active = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      const index = active ? items.indexOf(active) : -1;
      if ((event.key === "ArrowDown" || event.key === "ArrowUp") && items.length > 0) {
        event.preventDefault();
        event.stopPropagation();
        const next = index < 0 ? (event.key === "ArrowDown" ? 0 : items.length - 1) : event.key === "ArrowDown" ? (index + 1) % items.length : (index - 1 + items.length) % items.length;
        items[next]?.focus();
        return;
      }
      if (event.key === "ArrowRight" && active && node.contains(active) && active.getAttribute("aria-haspopup") === "menu") {
        event.preventDefault();
        event.stopPropagation();
        active.click();
        return;
      }
      if (event.key === "Enter" && active && active !== node.querySelector("input") && node.contains(active) && active.getAttribute("role") === "menuitem") {
        event.preventDefault();
        event.stopPropagation();
        active.click();
      }
      if (event.key === "Escape" && closeOnEscape) {
        event.preventDefault();
        event.stopPropagation();
        escapeRef.current();
      }
    }
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [closeOnEscape]);
}

const VIEW_MARGIN = 8;
const VIEW_GAP = 4;

type AnchorBox = { top: number; left: number; bottom: number; right: number; width: number; height: number };

function placeInViewport(
  anchor: AnchorBox,
  size: { width: number; height: number },
  viewport: { width: number; height: number },
  prefer: "below" | "start",
): { top: number; left: number; maxHeight: number } {
  const width = Math.min(size.width, Math.max(0, viewport.width - VIEW_MARGIN * 2));
  let left = prefer === "below" ? anchor.left : anchor.right + VIEW_GAP;
  if (prefer === "start") {
    const spaceRight = viewport.width - VIEW_MARGIN - (anchor.right + VIEW_GAP);
    const spaceLeft = anchor.left - VIEW_GAP - VIEW_MARGIN;
    if (spaceRight < width && spaceLeft > spaceRight) {
      left = anchor.left - VIEW_GAP - width;
    }
  }
  left = Math.max(VIEW_MARGIN, Math.min(left, viewport.width - VIEW_MARGIN - width));
  const belowTop = prefer === "below" ? anchor.bottom + VIEW_GAP : anchor.top;
  const aboveBottom = prefer === "below" ? anchor.top - VIEW_GAP : anchor.bottom - VIEW_GAP;
  const spaceBelow = viewport.height - VIEW_MARGIN - belowTop;
  const spaceAbove = aboveBottom - VIEW_MARGIN;
  let top = belowTop;
  let maxHeight = spaceBelow;
  if (size.height > spaceBelow && spaceAbove > spaceBelow) {
    maxHeight = spaceAbove;
    top = aboveBottom - Math.min(size.height, maxHeight);
  }
  top = Math.max(VIEW_MARGIN, top);
  maxHeight = Math.min(maxHeight, viewport.height - VIEW_MARGIN - top);
  if (size.height > maxHeight && maxHeight < 120) {
    top = VIEW_MARGIN;
    maxHeight = viewport.height - VIEW_MARGIN * 2;
  }
  return { top, left, maxHeight };
}

function colorNow(block: LooseBlock, key: "textColor" | "backgroundColor"): string {
  const value = block.props[key];
  return typeof value === "string" && value !== "" ? value : "default";
}

function Swatch({ tone, color }: { tone: "text" | "background"; color: string }) {
  return (
    <span className={`tone-swatch tone-${tone} tone-${color}`} aria-hidden="true">
      {tone === "text" ? "A" : null}
    </span>
  );
}

function ChildRow({ child, onRun }: { child: ChildItem; onRun: () => void }) {
  return (
    <button type="button" role="menuitem" className="block-menu-item" aria-current={child.checked ? "true" : undefined} onClick={onRun}>
      {child.swatch ? <Swatch tone={child.swatch.tone} color={child.swatch.color} /> : null}
      <span className="block-menu-label">{child.label}</span>
      {child.checked ? <Icon d={GLYPH.check!} /> : null}
    </button>
  );
}

function BlockMenuPanel({
  items,
  foot,
  anchorRef,
  prefer,
  onClose,
  onEscape,
  closeOnEscape,
  trapTab,
}: {
  items: Item[];
  foot: string;
  anchorRef: RefObject<HTMLElement | null>;
  prefer: "below" | "start";
  onClose: () => void;
  onEscape?: () => void;
  closeOnEscape: boolean;
  trapTab?: boolean;
}) {
  const panelRef = useRef<HTMLDivElement>(null);
  const panel = useLeave(panelRef, "menu");
  const [query, setQuery] = useState("");
  const [sub, setSub] = useState<string | null>(null);
  const [spot, setSpot] = useState({ top: VIEW_MARGIN, left: VIEW_MARGIN, maxHeight: 320, ready: false });
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useMenuKeys(onEscape ?? onClose, closeOnEscape);
  useEffect(() => {
    panelRef.current?.querySelector<HTMLElement>("input")?.focus();
  }, []);
  useEffect(() => {
    if (!sub) {
      return;
    }
    panelRef.current?.querySelector<HTMLElement>("[role=menu] [role=menuitem]")?.focus();
  }, [sub]);
  useEffect(() => {
    function onPointer(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (panelRef.current?.contains(target) || anchorRef.current?.contains(target)) {
        return;
      }
      closeRef.current();
    }
    window.addEventListener("pointerdown", onPointer, true);
    return () => window.removeEventListener("pointerdown", onPointer, true);
  }, [anchorRef]);
  useLayoutEffect(() => {
    const node = panelRef.current;
    const anchor = anchorRef.current;
    if (!node || !anchor) {
      return;
    }
    function place(event?: Event) {
      const current = panelRef.current;
      if (event?.target instanceof Node && current?.contains(event.target)) {
        return;
      }
      const box = anchorRef.current?.getBoundingClientRect();
      if (!current || !box) {
        return;
      }
      const scroller = current.querySelector(".block-ops-body");
      const saved = scroller instanceof HTMLElement ? scroller.scrollTop : 0;
      const previousMax = current.style.maxHeight;
      current.style.maxHeight = "none";
      const height = current.scrollHeight;
      current.style.maxHeight = previousMax;
      if (scroller instanceof HTMLElement) {
        scroller.scrollTop = saved;
      }
      const next = placeInViewport(box, { width: current.offsetWidth, height }, { width: window.innerWidth, height: window.innerHeight }, prefer);
      setSpot((prev) => {
        if (prev.ready && Math.abs(prev.top - next.top) < 0.5 && Math.abs(prev.left - next.left) < 0.5 && Math.abs(prev.maxHeight - next.maxHeight) < 0.5) {
          return prev;
        }
        return { ...next, ready: true };
      });
    }
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchorRef, prefer, sub, query, foot]);
  const needle = query.trim().toLowerCase();
  const shown: Item[] = [];
  for (const item of items) {
    const kids = item.children?.filter((child) => needle === "" || child.label.toLowerCase().includes(needle) || item.label.toLowerCase().includes(needle));
    const self = needle === "" || item.label.toLowerCase().includes(needle) || (item.children ?? []).some((child) => child.label.toLowerCase().includes(needle));
    if (!self && (kids?.length ?? 0) === 0) {
      continue;
    }
    shown.push(item.children ? { ...item, children: kids } : item);
  }
  const parent = items.find((item) => item.id === sub);
  const subItems = parent?.children?.filter((child) => needle === "" || child.label.toLowerCase().includes(needle) || parent.label.toLowerCase().includes(needle)) ?? [];
  const scheme = document.querySelector(".bn-root")?.getAttribute("data-color-scheme") ?? undefined;
  let lastGroup = "";

  return createPortal(
    <div
      ref={panel}
      className="block-ops bn-root"
      role="menu"
      aria-label="块操作"
      data-color-scheme={scheme}
      style={{ top: spot.top, left: spot.left, maxHeight: spot.maxHeight, visibility: spot.ready ? "visible" : "hidden" }}
      onPointerDown={(event) => event.stopPropagation()}
      onKeyDown={(event) => {
        if (!trapTab || event.key !== "Tab") {
          return;
        }
        const nodes = Array.from(event.currentTarget.querySelectorAll<HTMLElement>("input, button")).filter((item) => !item.hasAttribute("disabled"));
        const first = nodes[0];
        const last = nodes[nodes.length - 1];
        if (!first || !last) {
          return;
        }
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }}
    >
      <div className="block-ops-search">
        <input
          aria-label="搜索操作"
          placeholder="搜索操作…"
          value={query}
          onChange={(event) => {
            setQuery(event.currentTarget.value);
            setSub(null);
          }}
          onKeyDown={(event) => {
            if (event.key === "Escape" || event.key === "ArrowDown" || event.key === "ArrowUp") {
              return;
            }
            event.stopPropagation();
          }}
        />
      </div>
      <div className="block-ops-body" role={sub && parent ? "menu" : undefined} aria-label={sub && parent ? parent.label : undefined}>
        {shown.length === 0 ? <p className="note">没有匹配的操作</p> : null}
        {sub && parent ? (
          <>
            <button type="button" className="block-menu-item" onClick={() => setSub(null)}>
              返回
            </button>
            {subItems.map((child) => {
              const header = child.group && child.group !== lastGroup ? child.group : null;
              if (child.group) {
                lastGroup = child.group;
              }
              return (
                <span key={child.id}>
                  {header ? <p className="block-menu-group">{header}</p> : null}
                  <ChildRow
                    child={child}
                    onRun={() => {
                      child.run();
                      onClose();
                    }}
                  />
                </span>
              );
            })}
          </>
        ) : (
          shown.map((item, index) => (
            <span key={item.id}>
              {index > 0 && item.id === "link" ? <span className="block-menu-rule" role="separator" /> : null}
              <MenuRow
                item={item}
                onOpen={() => setSub(item.id)}
                onRun={() => {
                  item.run?.();
                  if (!item.children) {
                    onClose();
                  }
                }}
              />
            </span>
          ))
        )}
      </div>
      <p className="block-menu-foot">{foot}</p>
    </div>,
    document.body,
  );
}

export function BlockDragHandle() {
  const editor = useBlockNoteEditor();
  const sideMenu = useExtension(SideMenuExtension);
  const block = useExtensionState(SideMenuExtension, {
    selector: (state) => state?.block,
  }) as LooseBlock | undefined;
  const meta = useContext(EditorPageContext);
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!open) {
      return;
    }
    sideMenu.freezeMenu();
    return () => sideMenu.unfreezeMenu();
  }, [open, sideMenu]);
  if (!block) {
    return null;
  }
  const canColor = !NO_COLOR.has(block.type) && block.type !== "databaseBlock" && block.type !== "columnList" && block.type !== "column" && !block.type.endsWith("Block");
  const canConvert = (canColor || block.type === "callout" || block.type === "mathBlock" || block.type === "divider") && block.type !== "columnList" && block.type !== "column";
  const plain = blockPlain(block);
  const counted = measureText(plain);
  const when = meta.times.get(block.id);
  const foot = `${when ? deletedClock(when) : "还没有编辑记录"}，${counted.words} 个字，${counted.chars} 个字符`;
  const close = () => setOpen(false);
  const escapeMenu = () => {
    close();
    const blockId = block.id;
    window.setTimeout(() => {
      const active = document.activeElement;
      if (active instanceof Element && active !== document.body && !active.closest(".block-ops, .bn-ak-menu, .bn-side-menu")) {
        return;
      }
      const node = document.querySelector(`[data-id="${CSS.escape(blockId)}"]`);
      if (!(node instanceof HTMLElement)) {
        return;
      }
      const rect = node.getBoundingClientRect();
      document.dispatchEvent(
        new MouseEvent("mousemove", {
          bubbles: true,
          clientX: rect.left + rect.width / 2,
          clientY: rect.top + Math.min(12, rect.height / 2),
        }),
      );
      window.setTimeout(() => {
        const now = document.activeElement;
        if (now instanceof Element && now !== document.body && !now.closest(".block-ops, .bn-ak-menu, .bn-side-menu")) {
          return;
        }
        document.querySelector<HTMLElement>(".bn-side-menu button")?.focus();
      }, 0);
    }, 0);
  };
  const items: Item[] = [];
  if (canConvert && block.type !== "databaseBlock") {
    items.push({
      id: "convert",
      label: "转换成",
      icon: "convert",
      children: CONVERT.map((item) => ({
        id: `${item.type}-${"level" in item ? item.level : ""}`,
        label: item.label,
        run: () => convertBlock(editor, block, item.type, "level" in item ? item.level : undefined),
      })),
    });
  }
  if (canColor) {
    const textCurrent = colorNow(block, "textColor");
    const backgroundCurrent = colorNow(block, "backgroundColor");
    const colors: ChildItem[] = [];
    for (const [value, label] of COLORS) {
      colors.push({
        id: `text-${value}`,
        label: `文字 ${label}`,
        group: "文字颜色",
        swatch: { tone: "text", color: value },
        checked: value === textCurrent,
        run: () => paintBlock(editor, block, "textColor", value),
      });
    }
    for (const [value, label] of COLORS) {
      colors.push({
        id: `bg-${value}`,
        label: `背景 ${label}`,
        group: "背景颜色",
        swatch: { tone: "background", color: value },
        checked: value === backgroundCurrent,
        run: () => paintBlock(editor, block, "backgroundColor", value),
      });
    }
    items.push({ id: "color", label: "颜色", icon: "color", children: colors });
  }
  items.push(
    {
      id: "link",
      label: "拷贝链接",
      icon: "link",
      run: () => {
        void writeLink(libraryHash(meta.pageId, block.id)).then(() => sessionOf(editor)?.copied("已拷贝链接"));
      },
    },
    {
      id: "duplicate",
      label: "创建副本",
      hint: "Ctrl+D",
      icon: "copy",
      run: () => duplicateBlock(editor, block.id),
    },
    {
      id: "move",
      label: "移动到",
      hint: "Ctrl+Shift+P",
      icon: "move",
      run: () => sessionOf(editor)?.move(block.id),
    },
    {
      id: "trash",
      label: "移至垃圾箱",
      icon: "trash",
      run: () => editor.removeBlocks([block.id]),
    },
  );
  return (
    <>
      <button
        ref={buttonRef}
        type="button"
        className="bn-button"
        aria-label="打开菜单"
        aria-haspopup="menu"
        aria-expanded={open}
        draggable
        onDragStart={(event) => sideMenu.blockDragStart(event, block as never)}
        onDragEnd={() => sideMenu.blockDragEnd()}
        onClick={() => {
          setOpen((value) => {
            if (!value) {
              sideMenu.freezeMenu();
            }
            return !value;
          });
        }}
      >
        <Grip />
      </button>
      {open ? <BlockMenuPanel items={items} foot={foot} anchorRef={buttonRef} prefer="start" onClose={close} onEscape={escapeMenu} closeOnEscape /> : null}
    </>
  );
}

export function PagePicker({
  title,
  pages,
  onPick,
  onClose,
}: {
  title: string;
  pages: readonly { id: string; label: string }[];
  onPick: (id: string) => void;
  onClose: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const sheet = useSheet(ref);
  const [query, setQuery] = useState("");
  const titleId = "move-target-title";
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) {
      return;
    }
    dialog.showModal();
    return () => {
      dialog.close();
    };
  }, []);
  const needle = query.trim().toLowerCase();
  const shown = pages.filter((page) => needle === "" || page.label.toLowerCase().includes(needle));
  return (
    <dialog
      ref={sheet}
      className="db-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <h2 id={titleId}>{title}</h2>
      <label className="db-field">
        搜索页面
        <input aria-label="搜索页面" value={query} placeholder="搜索页面" onChange={(event) => setQuery(event.currentTarget.value)} />
      </label>
      {shown.length === 0 ? <p className="note">没有可移动的页面</p> : null}
      <div className="db-choices">
        {shown.map((page) => (
          <button key={page.id} type="button" className="ghost db-hit" onClick={() => onPick(page.id)}>
            {page.label}
          </button>
        ))}
      </div>
      <div className="dialog-actions">
        <button type="button" className="ghost db-hit" onClick={onClose}>
          取消
        </button>
      </div>
    </dialog>
  );
}

export function TemplateInsertMenu({
  pageId,
  afterBlockId,
  onClose,
  onResult,
}: {
  pageId: string;
  afterBlockId: string | null;
  onClose: () => void;
  onResult: (result: { role: "status" | "alert"; text: string }) => void;
}) {
  const [templates, setTemplates] = useState<TemplateSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const gate = useRef(false);
  const menuRef = useRef<HTMLDivElement>(null);
  const menu = useLeave(menuRef, "menu");
  useEffect(() => {
    let alive = true;
    listTemplates({ kind: "page" }).then(
      (items) => {
        if (alive) {
          setTemplates(items);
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
  useEffect(() => {
    menuRef.current?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
  }, [templates]);
  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      onClose();
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [onClose]);
  function onMenuKey(event: ReactKeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not([disabled])"));
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(at + 1) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(at - 1 + items.length) % items.length]?.focus();
    }
  }
  function choose(templateId: string) {
    if (busy) {
      onResult({ role: "alert", text: "正在插入，稍等一下" });
      return;
    }
    const intentId = `insert-template:${pageId}:${templateId}`;
    const key = claimIntent(intentId);
    if (key === null) {
      onResult({ role: "alert", text: "上一次还在处理，稍后再试" });
      return;
    }
    if (gate.current) {
      settleIntent(intentId, false);
      onResult({ role: "alert", text: "正在插入，稍等一下" });
      return;
    }
    gate.current = true;
    setBusy(true);
    void afterSaved(() => insertPageTemplate(pageId, templateId, afterBlockId, key)).then(
      () => {
        settleIntent(intentId, true);
        onResult({
          role: "status",
          text: afterBlockId === null ? "已插入模板，加在页面末尾" : "已插入模板",
        });
        onClose();
      },
      () => {
        settleIntent(intentId, false);
        gate.current = false;
        setBusy(false);
        onResult({ role: "alert", text: "没能插入模板" });
      },
    );
  }
  return (
    <div ref={menu} className="template-menu" role="menu" aria-label="插入模板" onKeyDown={onMenuKey}>
      <p className="menu-caption">插入模板</p>
      {templates === null && !failed ? <p className="note loading" role="status">正在读取</p> : null}
      {failed ? <p role="alert">没能读取模板</p> : null}
      {templates !== null && templates.length === 0 ? <p className="note">还没有模板</p> : null}
      {templates?.map((item) => (
        <button key={item.id} type="button" role="menuitem" disabled={busy} onClick={() => choose(item.id)}>
          {item.title === "" ? "无标题模板" : item.title}
        </button>
      ))}
    </div>
  );
}

export function PageBlockMenu({
  label,
  page,
  favorite,
  onRename,
  onFavorite,
  onIcon,
  onTrash,
  onDuplicate,
  onMove,
  onPreview,
  onInserted,
}: {
  label: string;
  page: LivePage;
  favorite: boolean;
  onRename: () => void;
  onFavorite: () => void;
  onIcon: (icon: string | null) => void;
  onTrash: () => void;
  onDuplicate: () => void;
  onMove: () => void;
  onPreview: () => void;
  onInserted?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [insertOpen, setInsertOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [status, setStatus] = useState<{ role: "status" | "alert"; text: string } | null>(null);
  const foot = usePageFoot(page, open);
  useEffect(() => {
    if (!status) {
      return;
    }
    const timer = window.setTimeout(() => setStatus(null), status.text.startsWith("已插入模板") ? 8000 : 2500);
    return () => window.clearTimeout(timer);
  }, [status]);
  const items: Item[] = [
    {
      id: "icon",
      label: "编辑图标",
      icon: "icon",
      children: [
        { id: "icon-none", label: "无", run: () => onIcon(null) },
        ...ICONS.map(([id, name]) => ({ id: `icon-${id}`, label: name, run: () => onIcon(id) })),
      ],
    },
    { id: "favorite", label: favorite ? "从最爱移除" : "添加到最爱", icon: "star", run: onFavorite },
    { id: "rename", label: "重命名", icon: "rename", run: onRename },
    { id: "tab", label: "在新选项卡中打开", icon: "tab", run: () => openLibraryTab(page.id) },
    { id: "preview", label: "在侧边预览中打开", icon: "preview", run: onPreview },
    {
      id: "link",
      label: "拷贝链接",
      icon: "link",
      run: () => {
        void writeLink(libraryHash(page.id)).then(() => setStatus({ role: "status", text: "已拷贝链接" }));
      },
    },
    {
      id: "template",
      label: "存成模板",
      icon: "bookmark",
      run: () => {
        const intentId = `save-template:${page.id}`;
        const key = claimIntent(intentId);
        if (key === null) {
          setStatus({ role: "alert", text: "上一次还在处理，稍后再试" });
          return;
        }
        void afterSaved(() => savePageAsTemplate(page.id, key)).then(
          () => {
            settleIntent(intentId, true);
            setStatus({ role: "status", text: "已存成模板" });
          },
          () => {
            settleIntent(intentId, false);
            setStatus({ role: "alert", text: "没能存成模板" });
          },
        );
      },
    },
    {
      id: "export-md",
      label: "导出 Markdown",
      icon: "note",
      run: () => {
        void loadPageMarkdown(page.id).then(
          (markdown) => {
            downloadText(downloadName(page.title, "md", "页面"), markdown, "text/markdown;charset=utf-8");
          },
          () => setStatus({ role: "alert", text: "没能导出" }),
        );
      },
    },
    {
      id: "insert-template",
      label: "插入模板",
      icon: "bookmark",
      run: () => {
        setOpen(false);
        setInsertOpen(true);
      },
    },
    { id: "duplicate", label: "创建副本", hint: "Ctrl+D", icon: "copy", run: onDuplicate },
    { id: "move", label: "移动到", hint: "Ctrl+Shift+P", icon: "move", run: onMove },
    { id: "trash", label: "移至垃圾箱", icon: "trash", run: onTrash },
  ];
  return (
    <>
    <div className="page-handle-wrap">
      <button
        ref={buttonRef}
        type="button"
        className="page-handle"
        aria-label={`${label}的块菜单`}
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={() => setOpen((value) => !value)}
      >
        <PageGrip />
      </button>
      {open ? (
        <BlockMenuPanel
          items={items}
          foot={foot}
          anchorRef={buttonRef}
          prefer="below"
          closeOnEscape
          trapTab
          onClose={() => {
            setOpen(false);
            const active = document.activeElement;
            if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement) {
              return;
            }
            buttonRef.current?.focus();
          }}
        />
      ) : null}
    </div>
    {insertOpen ? (
      <TemplateInsertMenu
        pageId={page.id}
        afterBlockId={null}
        onClose={() => setInsertOpen(false)}
        onResult={(result) => {
          setStatus(result);
          if (result.role === "status") {
            onInserted?.();
          }
        }}
      />
    ) : null}
    {status ? <p className="page-menu-status" role={status.role}>{status.text}</p> : null}
    </>
  );
}

export function usePageFoot(page: LivePage, open: boolean): string {
  const [foot, setFoot] = useState(() => pageFoot(page, pageLabel(page.title)));
  useEffect(() => {
    if (!open) {
      return;
    }
    let alive = true;
    loadPageBlocks(page.id)
      .then((blocks) => {
        if (!alive) {
          return;
        }
        const text = blocks.map((block) => textOf(block.content)).join("");
        const latest = blocks.map((block) => block.updatedAt).filter((value) => value !== "").sort().at(-1) ?? page.updatedAt;
        setFoot(pageFoot({ ...page, updatedAt: latest || page.updatedAt }, text || pageLabel(page.title)));
      })
      .catch(() => {
        if (alive) {
          setFoot(pageFoot(page, pageLabel(page.title)));
        }
      });
    return () => {
      alive = false;
    };
  }, [open, page]);
  return foot;
}

function pageFoot(page: { updatedAt: string }, text: string): string {
  const counted = measureText(text);
  const when = page.updatedAt ? deletedClock(page.updatedAt) : "";
  const clock = when === "" ? "还没有编辑记录" : when;
  return `${clock}，${counted.words} 个字，${counted.chars} 个字符`;
}


