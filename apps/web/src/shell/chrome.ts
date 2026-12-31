// 窗口外壳的手感：切页方向、滚动位置、大标题收拢、边栏折叠和窄屏抽屉的跟手拖动。
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { SMOOTH, SNAPPY, calm, project, rubber, speedOf, springTiming, springTo } from "../ui/motion";

interface Trail {
  readonly canGoBack: boolean;
  readonly canGoForward: boolean;
  readonly currentEntry: { readonly key: string; readonly index: number } | null;
  addEventListener(type: "currententrychange", listener: () => void): void;
  removeEventListener(type: "currententrychange", listener: () => void): void;
}

function trailApi(): Trail | null {
  return (window as unknown as { navigation?: Trail }).navigation ?? null;
}

function entryKey(): string {
  return trailApi()?.currentEntry?.key ?? window.location.hash;
}

/** 桌面窗口没有浏览器的前进后退按钮，这里补上。 */
export function useTrail(hash: string): { canBack: boolean; canForward: boolean; back: () => void; forward: () => void } {
  const [state, setState] = useState({ canBack: false, canForward: false });
  useEffect(() => {
    const api = trailApi();
    if (!api) {
      return;
    }
    const read = () => {
      const canBack = api.canGoBack;
      const canForward = api.canGoForward;
      setState((current) => (current.canBack === canBack && current.canForward === canForward ? current : { canBack, canForward }));
    };
    read();
    api.addEventListener("currententrychange", read);
    return () => api.removeEventListener("currententrychange", read);
  }, [hash]);
  return { ...state, back: () => window.history.back(), forward: () => window.history.forward() };
}

function depthOf(hash: string): number {
  return hash.replace(/^#?\/?/, "").split("?")[0]!.split("/").filter((part) => part !== "").length;
}

function pathOf(hash: string): string {
  return hash.split("?")[0]!;
}

function sectionOf(hash: string): string {
  return hash.replace(/^#?\/?/, "").split(/[/?]/)[0] ?? "";
}

/**
 * 同一栏目里往深处走，新页从右边进来，返回时从左边回来，换栏目只做很短的淡入。
 * 新打开的页从顶部开始，后退时回到离开时的滚动位置。
 */
export function usePageMotion(ref: RefObject<HTMLElement | null>, hash: string): void {
  const lastHash = useRef(hash);
  const here = useRef("");
  const hereIndex = useRef(-1);
  const places = useRef(new Map<string, number>());
  const restoring = useRef(false);

  useEffect(() => {
    here.current = entryKey();
    hereIndex.current = trailApi()?.currentEntry?.index ?? -1;
    window.history.scrollRestoration = "manual";
    const onScroll = () => {
      if (!restoring.current) {
        places.current.set(here.current, window.scrollY);
      }
    };
    // 整窗刷新时交回给浏览器，它会记住位置。
    const onHide = () => {
      window.history.scrollRestoration = "auto";
    };
    window.addEventListener("scroll", onScroll, { passive: true });
    window.addEventListener("pagehide", onHide);
    return () => {
      window.removeEventListener("scroll", onScroll);
      window.removeEventListener("pagehide", onHide);
      window.history.scrollRestoration = "auto";
    };
  }, []);

  useLayoutEffect(() => {
    const from = lastHash.current;
    if (from === hash) {
      return;
    }
    lastHash.current = hash;
    const index = trailApi()?.currentEntry?.index ?? -1;
    const returning = index >= 0 && index < hereIndex.current;
    hereIndex.current = index;
    here.current = entryKey();
    // 只换了筛选条件时还在同一页，展开的内容和滚动位置都留在原处。
    if (pathOf(from) === pathOf(hash)) {
      return;
    }
    const target = places.current.get(here.current) ?? 0;

    let stop = false;
    let frame = 0;
    const release = () => {
      stop = true;
      restoring.current = false;
      window.cancelAnimationFrame(frame);
      window.removeEventListener("wheel", release);
      window.removeEventListener("pointerdown", release);
      window.removeEventListener("keydown", release);
    };
    window.scrollTo(0, target);
    if (target > 0) {
      // 正文是异步读出来的，等它够高了再回到原位。人一动手就停。
      restoring.current = true;
      const deadline = performance.now() + 900;
      const settle = () => {
        if (stop) {
          return;
        }
        window.scrollTo(0, target);
        if (Math.abs(window.scrollY - target) < 2 || performance.now() > deadline) {
          release();
          return;
        }
        frame = window.requestAnimationFrame(settle);
      };
      window.addEventListener("wheel", release, { passive: true });
      window.addEventListener("pointerdown", release);
      window.addEventListener("keydown", release);
      settle();
    }

    const node = ref.current;
    if (node && !calm()) {
      const same = sectionOf(from) === sectionOf(hash);
      const deeper = depthOf(hash) - depthOf(from);
      const way = !same ? 0 : deeper !== 0 ? Math.sign(deeper) : returning ? -1 : 1;
      if (way === 0) {
        node.animate([{ opacity: 0.35 }, { opacity: 1 }], { duration: 160, easing: "ease-out" });
      } else {
        node.animate([{ transform: `translateX(${way * 24}px)` }, { transform: "none" }], springTiming(SMOOTH));
        node.animate([{ opacity: 0.2 }, { opacity: 1 }], { duration: 180, easing: "ease-out" });
      }
    }
    return release;
  }, [ref, hash]);
}

/** 页面大标题滚进工具栏后，工具栏中间显示同一个标题。 */
export function useLargeTitle(hash: string): { shown: boolean; scrolled: boolean; text: string } {
  const [state, setState] = useState({ shown: false, scrolled: false, text: "" });
  useEffect(() => {
    let frame = 0;
    const read = () => {
      frame = 0;
      const scrolled = window.scrollY > 2;
      const title = scrolled ? document.querySelector("main h1, main .title-input") : null;
      const bar = document.querySelector(".top")?.getBoundingClientRect().bottom ?? 0;
      const shown = title !== null && title.getBoundingClientRect().bottom < bar + 4;
      setState((current) => {
        const raw = title instanceof HTMLInputElement ? title.value || title.placeholder : (title?.textContent ?? "");
        const text = shown ? raw : current.text;
        return current.shown === shown && current.scrolled === scrolled && current.text === text ? current : { shown, scrolled, text };
      });
    };
    const queue = () => {
      if (frame === 0) {
        frame = window.requestAnimationFrame(read);
      }
    };
    queue();
    window.addEventListener("scroll", queue, { passive: true });
    window.addEventListener("resize", queue);
    return () => {
      window.cancelAnimationFrame(frame);
      window.removeEventListener("scroll", queue);
      window.removeEventListener("resize", queue);
    };
  }, [hash]);
  return state;
}

export type FoldPlace = { left: number; side: number };

/** 收起或展开之前量一下：正文左缘和边栏宽度。动画没播完时量到的就是眼前的位置。 */
export function foldPlace(view: HTMLElement | null, side: HTMLElement | null): FoldPlace | null {
  const target = view?.firstElementChild;
  return target && side ? { left: target.getBoundingClientRect().left, side: side.offsetWidth } : null;
}

/**
 * 收起或展开边栏时正文只重排一次，之后靠位移滑到新位置，编辑器和长表格也不会每帧重排。
 * 边栏是固定定位，变宽只重排它自己。拖动窗口跨过断点时不播。
 */
export function useFoldGlide(
  viewRef: RefObject<HTMLElement | null>,
  sideRef: RefObject<HTMLElement | null>,
  layout: string,
  before: RefObject<FoldPlace | null>,
): void {
  useLayoutEffect(() => {
    const view = viewRef.current;
    const side = sideRef.current;
    const from = before.current;
    before.current = null;
    if (!view || !side || from === null || calm()) {
      return;
    }
    view.getAnimations().forEach((item) => item.cancel());
    side.getAnimations().forEach((item) => {
      if (item.id === "fold") {
        item.cancel();
      }
    });
    const now = foldPlace(view, side);
    if (!now) {
      return;
    }
    if (Math.abs(from.left - now.left) > 1) {
      view.animate([{ transform: `translateX(${from.left - now.left}px)` }, { transform: "none" }], springTiming(SMOOTH));
    }
    if (Math.abs(from.side - now.side) > 1) {
      side.animate([{ width: from.side + "px" }, { width: now.side + "px" }], { ...springTiming(SMOOTH), id: "fold" });
    }
  }, [viewRef, sideRef, layout, before]);
}

/** 触屏窄窗：从左边缘拖出抽屉，往左甩关上。全程跟手，松手时接着手指的速度走。 */
export function useDrawerSwipe({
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
