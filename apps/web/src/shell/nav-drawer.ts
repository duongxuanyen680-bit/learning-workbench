// 窄屏时侧栏变成抽屉：按钮、手势、Esc、点外面和焦点离开都能开关它。
import { useEffect, useRef, useState, type RefObject } from "react";
import { SMOOTH, SNAPPY, project, rubber, speedOf, springTo } from "../ui/motion";

/** held 为真时（正在自定义侧栏）抽屉不会自己关上，也不响应手势。 */
export function useNavDrawer({
  navRef,
  toggleRef,
  narrow,
  held,
}: {
  navRef: RefObject<HTMLElement | null>;
  toggleRef: RefObject<HTMLElement | null>;
  narrow: boolean;
  held: boolean;
}) {
  const [open, setOpen] = useState(false);

  useEffect(() => {
    if (!narrow) {
      setOpen(false);
    }
  }, [narrow]);

  const close = () => {
    setOpen(false);
    // pointerdown focus is lost when the press hits a non-control, so wait a frame
    requestAnimationFrame(() => toggleRef.current?.focus());
  };

  const show = () => {
    setOpen(true);
    requestAnimationFrame(() => {
      const nav = navRef.current;
      // 可选入口可能全部隐藏，所以链接和按钮都算。焦点已经在里面时不动它。
      if (!nav || nav.contains(document.activeElement)) {
        return;
      }
      nav.querySelector<HTMLElement>("a:not([hidden]), button:not([hidden])")?.focus();
    });
  };

  useEffect(() => {
    if (!open || held) {
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector("dialog[open]")) {
        return;
      }
      close();
    };
    const onPointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (navRef.current?.contains(target) || toggleRef.current?.contains(target)) {
        return;
      }
      close();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open, held]);

  useEffect(() => {
    if (!open || !narrow || held) {
      return;
    }
    const nav = navRef.current;
    if (!nav) {
      return;
    }
    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Element && next.closest(".sidebar-dialog")) {
        return;
      }
      if (next instanceof Node && (nav.contains(next) || toggleRef.current?.contains(next))) {
        return;
      }
      setOpen(false);
    };
    nav.addEventListener("focusout", onFocusOut);
    return () => nav.removeEventListener("focusout", onFocusOut);
  }, [open, narrow, held]);

  useDrawerSwipe({ navRef, enabled: narrow && !held, open, onOpen: show, onClose: close });

  return {
    open,
    /** 开关抽屉，并把焦点移进去或还给按钮。 */
    toggle: () => (open ? close() : show()),
    /** 已经选好去处，关上就行，焦点由调用方安排。 */
    dismiss: () => setOpen(false),
  };
}

/** 触屏窄窗：从左边缘拖出抽屉，往左甩关上。全程跟手，松手时接着手指的速度走。 */
function useDrawerSwipe({
  navRef,
  enabled,
  open,
  onOpen,
  onClose,
}: {
  navRef: RefObject<HTMLElement | null>;
  enabled: boolean;
  open: boolean;
  onOpen: () => void;
  onClose: () => void;
}): void {
  const latest = useRef({ open, onOpen, onClose });
  latest.current = { open, onOpen, onClose };

  useEffect(() => {
    const nav = navRef.current;
    if (!enabled || !nav) {
      return;
    }
    const drawer = nav;
    let pointer: number | null = null;
    let live = false;
    let startX = 0;
    let startY = 0;
    let base = 0;
    let samples: { at: number; place: number }[] = [];

    function clear() {
      pointer = null;
      live = false;
      drawer.classList.remove("is-dragging");
      drawer.style.transform = "";
    }

    function down(event: PointerEvent) {
      if (pointer !== null || event.pointerType === "mouse" || !(event.target instanceof Element)) {
        return;
      }
      const fromEdge = event.target.closest("[data-edge-grab]") !== null;
      if (latest.current.open ? !drawer.contains(event.target) : !fromEdge) {
        return;
      }
      if (event.target.closest(".drag-handle, input")) {
        return;
      }
      pointer = event.pointerId;
      startX = event.clientX;
      startY = event.clientY;
      base = latest.current.open ? 0 : -drawer.offsetWidth;
      samples = [{ at: event.timeStamp, place: event.clientX }];
    }

    function move(event: PointerEvent) {
      if (event.pointerId !== pointer) {
        return;
      }
      const dx = event.clientX - startX;
      const dy = event.clientY - startY;
      if (!live) {
        if (Math.abs(dy) > 8 && Math.abs(dy) > Math.abs(dx)) {
          clear();
          return;
        }
        if (Math.abs(dx) < 6) {
          return;
        }
        live = true;
        drawer.classList.add("is-dragging");
      }
      samples.push({ at: event.timeStamp, place: event.clientX });
      if (samples.length > 12) {
        samples.shift();
      }
      const place = base + dx;
      drawer.style.transform = `translateX(${place > 0 ? rubber(place, drawer.offsetWidth) : place}px)`;
    }

    function up(event: PointerEvent) {
      if (event.pointerId !== pointer) {
        return;
      }
      if (!live) {
        clear();
        return;
      }
      const width = drawer.offsetWidth;
      const pace = event.type === "pointercancel" ? 0 : speedOf(samples, event.timeStamp);
      const raw = base + event.clientX - startX;
      const place = raw > 0 ? rubber(raw, width) : Math.max(raw, -width);
      const show = event.type === "pointercancel" ? latest.current.open : place + project(pace) > -width / 2;
      clear();
      springTo(drawer, "x", place, show ? 0 : -width, pace, show ? SNAPPY : SMOOTH);
      if (show !== latest.current.open) {
        if (show) {
          latest.current.onOpen();
        } else {
          latest.current.onClose();
        }
      }
    }

    document.addEventListener("pointerdown", down);
    document.addEventListener("pointermove", move);
    document.addEventListener("pointerup", up);
    document.addEventListener("pointercancel", up);
    return () => {
      clear();
      document.removeEventListener("pointerdown", down);
      document.removeEventListener("pointermove", move);
      document.removeEventListener("pointerup", up);
      document.removeEventListener("pointercancel", up);
    };
  }, [navRef, enabled]);
}
