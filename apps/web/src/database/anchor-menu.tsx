import { useEffect, useRef, useState, type RefObject } from "react";
import { useLeave } from "../ui/motion";

type MenuKind = "row" | "column";

const MENU_WIDTH = 168;

/** 行菜单和列菜单按钮的元素 id。关菜单和关对话框后，焦点按它回到按钮上。 */
export function menuButtonId(kind: MenuKind, id: string): string {
  return kind === "row" ? `db-row-menu-${id}` : `db-col-menu-${id}`;
}

function spotUnder(rect: DOMRect): { top: number; left: number } {
  return { top: rect.bottom, left: Math.max(8, Math.min(rect.left, window.innerWidth - MENU_WIDTH)) };
}

/**
 * 贴在行或列按钮下面的菜单，同一时间只开一个。
 * 滚动时跟着按钮走；按钮滚出表格或不再显示时关闭。
 */
export function useAnchorMenu(scroller: RefObject<HTMLElement | null>, focusSoon: (id: string) => void, scrollIndex: number) {
  const [menu, setMenu] = useState<{ kind: MenuKind; id: string; label: string; top: number; left: number } | null>(null);

  useEffect(() => {
    if (!menu) {
      return;
    }
    const { kind, id } = menu;
    const buttonId = menuButtonId(kind, id);
    const box = scroller.current;
    function follow() {
      const rect = document.getElementById(buttonId)?.getBoundingClientRect();
      const view = scroller.current?.getBoundingClientRect();
      if (!rect || !view || rect.bottom <= view.top || rect.top >= view.bottom || rect.right <= view.left || rect.left >= view.right) {
        setMenu(null);
        focusSoon(buttonId);
        return;
      }
      const spot = spotUnder(rect);
      setMenu((current) => {
        if (!current || current.kind !== kind || current.id !== id || (current.top === spot.top && current.left === spot.left)) {
          return current;
        }
        return { ...current, ...spot };
      });
    }
    follow();
    window.addEventListener("scroll", follow, true);
    window.addEventListener("resize", follow);
    box?.addEventListener("scroll", follow, true);
    return () => {
      window.removeEventListener("scroll", follow, true);
      window.removeEventListener("resize", follow);
      box?.removeEventListener("scroll", follow, true);
    };
  }, [menu?.id, menu?.kind, scrollIndex]);

  return {
    menu,
    isOpen: (kind: MenuKind, id: string) => menu?.kind === kind && menu.id === id,
    toggle(kind: MenuKind, id: string, label: string, button: HTMLElement): void {
      const spot = spotUnder(button.getBoundingClientRect());
      setMenu((current) => (current?.kind === kind && current.id === id ? null : { kind, id, label, ...spot }));
    },
    close: () => setMenu(null),
  };
}

export function AnchorMenu({
  label,
  top,
  left,
  onDismiss,
  onEscape,
  onDelete,
  onEdit,
}: {
  label: string;
  top: number;
  left: number;
  onDismiss: () => void;
  onEscape: () => void;
  onDelete: () => void;
  onEdit?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const menu = useLeave(ref, "menu");
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, []);
  useEffect(() => {
    function onPointer(event: PointerEvent) {
      const target = event.target;
      if (target instanceof Node && ref.current?.contains(target)) {
        return;
      }
      const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
      if (element?.closest(".db-row-handle, .db-col-btn")) {
        return;
      }
      onDismiss();
    }
    document.addEventListener("pointerdown", onPointer, true);
    return () => document.removeEventListener("pointerdown", onPointer, true);
  }, [onDismiss]);
  return (
    <div
      ref={menu}
      id="db-menu"
      role="menu"
      aria-label={label}
      className="db-menu"
      style={{ top, left }}
      onKeyDown={(event) => {
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]"));
        const at = items.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const next = event.key === "ArrowDown" ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
          items[next]?.focus();
        } else if (event.key === "Escape") {
          event.preventDefault();
          onEscape();
        }
      }}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) {
          return;
        }
        if (next instanceof Element && next.closest(".db-row-handle, .db-col-btn")) {
          return;
        }
        if (next === null) {
          return;
        }
        onDismiss();
      }}
    >
      {onEdit ? (
        <button type="button" role="menuitem" onClick={onEdit}>
          编辑
        </button>
      ) : null}
      <button type="button" role="menuitem" onClick={onDelete}>
        删除
      </button>
    </div>
  );
}
