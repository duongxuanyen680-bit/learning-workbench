import { useRef, useEffect, type ReactNode } from "react";
import { useLeave } from "../ui/motion";

function placeBox(anchor: HTMLElement | null): { top: number; left: number } {
  const rect = anchor?.getBoundingClientRect();
  if (!rect) {
    return { top: 48, left: 16 };
  }
  const width = 320;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  return { top: rect.bottom + 4, left };
}

export function Popover({
  anchor,
  label,
  role,
  onClose,
  onSubmit,
  children,
}: {
  anchor: HTMLElement | null;
  label: string;
  role: "menu" | "dialog";
  onClose: () => void;
  onSubmit?: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const menu = useLeave(ref, "menu");
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const spot = placeBox(anchor);
  useEffect(() => {
    const node = ref.current;
    const focusable = node?.querySelector<HTMLElement>("input, select, button, [role=menuitem]");
    focusable?.focus();
    function onPointer(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node) || node?.contains(target)) {
        return;
      }
      if (target instanceof Element && target.closest("[data-filter-anchor]")) {
        return;
      }
      closeRef.current();
    }
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    }
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, []);
  return (
    <div
      ref={menu}
      className="db-pop"
      role={role}
      aria-label={label}
      style={{ top: spot.top, left: spot.left }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeRef.current();
          return;
        }
        if (event.key === "Enter" && onSubmit) {
          const target = event.target;
          if (target instanceof HTMLButtonElement || target instanceof HTMLTextAreaElement) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          onSubmit();
          return;
        }
        if (event.key !== "Tab") {
          return;
        }
        const node = ref.current;
        if (!node) {
          return;
        }
        const items = Array.from(node.querySelectorAll<HTMLElement>("input, select, button, [role=menuitem], [href]")).filter((item) => !item.hasAttribute("disabled"));
        const first = items[0];
        const last = items[items.length - 1];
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
      {children}
    </div>
  );
}
