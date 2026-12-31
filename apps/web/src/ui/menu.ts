// 各种弹出菜单共用的操作习惯：方向键循环选择，Tab 不离开，按在外面就关，关掉后焦点回到原处。
import { useEffect, useRef } from "react";

/** 按上下键时把焦点移到菜单里的上一项或下一项，到头后绕回去。处理了就返回 true。 */
export function moveInMenu(event: { key: string; preventDefault(): void }, menu: Element): boolean {
  if (event.key !== "ArrowDown" && event.key !== "ArrowUp") {
    return false;
  }
  const items = Array.from(menu.querySelectorAll<HTMLElement>("[role=menuitem]:not([disabled])"));
  if (items.length === 0) {
    return false;
  }
  event.preventDefault();
  const at = items.findIndex((item) => item === document.activeElement);
  const next = event.key === "ArrowDown" ? at + 1 : at <= 0 ? items.length - 1 : at - 1;
  items[next % items.length]?.focus();
  return true;
}

/** 按 Tab 走到头时绕回另一端，焦点不离开 box。 */
export function keepTabInside(event: { key: string; shiftKey: boolean; preventDefault(): void }, box: Element): void {
  if (event.key !== "Tab") {
    return;
  }
  const items = box.querySelectorAll<HTMLElement>("input:not([disabled]), select:not([disabled]), textarea:not([disabled]), button:not([disabled]), [href]");
  const from = event.shiftKey ? items[0] : items[items.length - 1];
  const to = event.shiftKey ? items[items.length - 1] : items[0];
  if (from && document.activeElement === from) {
    event.preventDefault();
    to?.focus();
  }
}

/**
 * 关掉菜单、对话框或输入框后，把焦点送回 find 找到的地方。
 * 要等它们从页面上移走，所以晚一步。这期间用户已经把焦点移到别处，就不抢回来。
 */
export function returnFocusSoon(find: () => HTMLElement | null): void {
  const from = document.activeElement;
  window.setTimeout(() => {
    const now = document.activeElement;
    if (now === null || now === document.body || now === from) {
      find()?.focus();
    }
  }, 0);
}

/**
 * active 期间，按在 isInside 认不出的地方就调用 onOutside。
 * 打开菜单的按钮也要算在里面，否则按它时会先关再开。
 */
export function usePressOutside(active: boolean, isInside: (target: Element) => boolean, onOutside: () => void): void {
  const latest = useRef({ isInside, onOutside });
  latest.current = { isInside, onOutside };
  useEffect(() => {
    if (!active) {
      return;
    }
    // 在捕获阶段听，内容自己拦下事件时也能收到。
    const onPress = (event: PointerEvent) => {
      const target = event.target;
      if (target instanceof Element && !latest.current.isInside(target)) {
        latest.current.onOutside();
      }
    };
    document.addEventListener("pointerdown", onPress, true);
    return () => document.removeEventListener("pointerdown", onPress, true);
  }, [active]);
}
