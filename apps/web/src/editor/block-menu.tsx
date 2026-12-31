import {
  pageUrl,
  blockPlain,
  measureText,
  CONVERT,
  convertBlock,
  paintBlock,
  writeLink,
  duplicateBlock,
  textOf,
  type LooseBlock,
  NO_COLOR,
} from "./block-actions";
import { Icon, Grip, type IconId } from "../ui/icon";
import { useRef, useEffect, useState, useLayoutEffect, useContext, type RefObject } from "react";
import { useLeave } from "../ui/motion";
import { createPortal } from "react-dom";
import { useBlockNoteEditor, useExtension, useExtensionState } from "@blocknote/react";
import { SideMenuExtension } from "@blocknote/core/extensions";
import { EditorPageContext, sessionOf } from "./block-session";
import { deletedClock, pageLabel } from "../pages/page-tree";
import { Dialog, DialogCancel } from "../ui/dialog";
import type { LivePage } from "@workbench/domain";
import { PAGE_ICONS } from "../pages/page-icon";
import { createOnce, createProblem } from "../api/intents";
import { afterSaved } from "../pages/editor-save";
import { savePageAsTemplate } from "../api/templates";
import { loadPageMarkdown } from "../api/pages";
import { downloadText, downloadName } from "../platform/download";
import { TemplateInsertMenu } from "../pages/template-menu";
import { loadPageBlocks } from "../api/blocks";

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

function openLibraryTab(pageId: string): void {
  window.open(pageUrl(pageId), "_blank", "noopener");
}

type ChildItem = {
  id: string;
  label: string;
  run: () => void;
  group?: string;
  swatch?: { tone: "text" | "background"; color: string };
  checked?: boolean;
};

type MenuItem = {
  id: string;
  label: string;
  hint?: string;
  icon: IconId;
  disabled?: boolean;
  children?: ChildItem[];
  run?: () => void;
};

function MenuRow({ item, onOpen, onRun }: { item: MenuItem; onOpen?: () => void; onRun: () => void }) {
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
      <Icon id={item.icon} />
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
      {child.checked ? <Icon id="check" /> : null}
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
  items: MenuItem[];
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
  const shown: MenuItem[] = [];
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
  const items: MenuItem[] = [];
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
        void writeLink(pageUrl(meta.pageId, block.id)).then(() => sessionOf(editor)?.copied("已拷贝链接"));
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
        <Grip size="row" />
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
  const [query, setQuery] = useState("");
  const titleId = "move-target-title";
  const needle = query.trim().toLowerCase();
  const shown = pages.filter((page) => needle === "" || page.label.toLowerCase().includes(needle));
  return (
    <Dialog className="db-dialog" aria-labelledby={titleId} onDismiss={onClose}>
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
        <DialogCancel className="ghost db-hit" />
      </div>
    </Dialog>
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
  const items: MenuItem[] = [
    {
      id: "icon",
      label: "编辑图标",
      icon: "icon",
      children: [
        { id: "icon-none", label: "无", run: () => onIcon(null) },
        ...Object.entries(PAGE_ICONS).map(([id, name]) => ({ id: `icon-${id}`, label: name, run: () => onIcon(id) })),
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
        void writeLink(pageUrl(page.id)).then(() => setStatus({ role: "status", text: "已拷贝链接" }));
      },
    },
    {
      id: "template",
      label: "存成模板",
      icon: "bookmark",
      run: () => {
        void createOnce(`save-template:${page.id}`, (key) => afterSaved(() => savePageAsTemplate(page.id, key))).then(
          () => setStatus({ role: "status", text: "已存成模板" }),
          (error) => setStatus({ role: "alert", text: createProblem(error, "没能存成模板") }),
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
        <Grip size="page" />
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

function usePageFoot(page: LivePage, open: boolean): string {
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
