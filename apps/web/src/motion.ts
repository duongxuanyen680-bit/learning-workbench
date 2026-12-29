// 全站动效只走这里和 shell.css 里的 --spring-* 变量。曲线由真实的阻尼弹簧采样得到，
// 交给 Web Animations 在合成线程上播放，所以主线程忙的时候也不掉帧。
import { useCallback, useLayoutEffect, useReducer, useRef, type RefObject } from "react";

export type Spring = { response: number; damping: number };

export const SMOOTH: Spring = { response: 0.36, damping: 1 };
export const SNAPPY: Spring = { response: 0.32, damping: 0.84 };

const SHEET_QUERY = "(max-width: 560px)";

export function calm(): boolean {
  return window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/** 剩余距离，从 1 走到 0。velocity 是朝目标方向的初速度，单位是全程每秒。 */
function remaining(spring: Spring, velocity: number, t: number): number {
  const omega = (2 * Math.PI) / spring.response;
  if (spring.damping >= 1) {
    return (1 + (omega - velocity) * t) * Math.exp(-omega * t);
  }
  const decay = spring.damping * omega;
  const wave = omega * Math.sqrt(1 - spring.damping ** 2);
  return Math.exp(-decay * t) * (Math.cos(wave * t) + ((decay - velocity) / wave) * Math.sin(wave * t));
}

export function springTiming(spring: Spring, velocity = 0): { easing: string; duration: number } {
  let end = 1.2;
  while (end > 0.12 && Math.abs(remaining(spring, velocity, end)) < 0.002) {
    end -= 0.01;
  }
  const steps = 36;
  const points: string[] = [];
  for (let step = 0; step <= steps; step += 1) {
    const value = step === steps ? 1 : 1 - remaining(spring, velocity, (end * step) / steps);
    points.push(value.toFixed(4));
  }
  return { easing: `linear(${points.join(",")})`, duration: Math.round(end * 1000) };
}

function offsetOf(node: Element): { x: number; y: number } {
  const value = getComputedStyle(node).transform;
  if (value === "none" || value === "") {
    return { x: 0, y: 0 };
  }
  const matrix = new DOMMatrixReadOnly(value);
  return { x: matrix.m41, y: matrix.m42 };
}

/** 从当前位置带着手指的速度弹到终点。velocity 单位是像素每秒。 */
export function springTo(node: HTMLElement, axis: "x" | "y", from: number, to: number, velocity: number, spring: Spring = SMOOTH): Animation | null {
  if (calm() || Math.abs(to - from) < 0.5) {
    return null;
  }
  const pace = Math.max(-40, Math.min(40, velocity / (to - from)));
  const move = axis === "x" ? "translateX" : "translateY";
  return node.animate([{ transform: `${move}(${from}px)` }, { transform: `${move}(${to}px)` }], springTiming(spring, pace));
}

/** 越过边界时的橡皮筋阻力。 */
export function rubber(distance: number, room: number): number {
  return (distance * 0.55 * room) / (room + 0.55 * Math.abs(distance));
}

/** 松手后按减速曲线推算会停在哪里，用它判断该开还是该关。 */
export function project(velocity: number): number {
  return (velocity / 1000) * 0.998 / (1 - 0.998);
}

type LeaveKind = "menu" | "sheet" | "panel";

function copyLiveValues(from: Element, to: Element) {
  const sources = from.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select");
  const targets = to.querySelectorAll<HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement>("input, textarea, select");
  sources.forEach((source, at) => {
    const target = targets[at];
    if (!target || (source instanceof HTMLInputElement && source.type === "file")) {
      return;
    }
    target.value = source.value;
    if (source instanceof HTMLInputElement && target instanceof HTMLInputElement) {
      target.checked = source.checked;
    }
  });
}

/**
 * React 卸载弹层时元素立刻消失。这里在移除前留一个不可交互、读屏看不见的影子，把退场动画播完。
 * 业务状态照常马上更新，所以动画没播完也能继续点下一步。
 */
function leave(node: HTMLElement, kind: LeaveKind) {
  if (calm() || !node.isConnected) {
    return;
  }
  const width = node.offsetWidth;
  const height = node.offsetHeight;
  if (width === 0 || height === 0 || getComputedStyle(node).visibility === "hidden") {
    return;
  }
  const box = node.getBoundingClientRect();
  const drag = offsetOf(node);
  const parent = node.parentElement;
  const narrow = window.matchMedia(SHEET_QUERY).matches;
  const pace = Number(node.dataset.pace ?? "0");
  const ghost = document.createElement("div");
  ghost.className = `${node.className} is-leaving leave-${kind}`;
  if (node instanceof HTMLDialogElement) {
    ghost.classList.add("sheet-box");
  }
  const scheme = node.getAttribute("data-color-scheme");
  if (scheme) {
    ghost.setAttribute("data-color-scheme", scheme);
  }
  const copy = node.cloneNode(true) as HTMLElement;
  copyLiveValues(node, copy);
  // 影子只是画面，不带业务标记和名称。马上重开同一个菜单时，不会同时有两个同名的控件或单选组。
  copy.querySelectorAll("*").forEach((item) => {
    for (const name of item.getAttributeNames()) {
      if (/^(id|name|for|aria-label|aria-labelledby)$/.test(name) || /^data-(ky|db|page|flip)/.test(name)) {
        item.removeAttribute(name);
      }
    }
  });
  copy.querySelectorAll("iframe, script").forEach((item) => item.remove());
  ghost.append(...Array.from(copy.childNodes));
  ghost.inert = true;
  ghost.setAttribute("aria-hidden", "true");
  ghost.setAttribute("popover", "manual");
  const left = box.left + (box.width - width) / 2;
  const top = box.top + (box.height - height) / 2;
  Object.assign(ghost.style, {
    position: "fixed",
    inset: "auto",
    left: `${kind === "sheet" && narrow ? box.left : left}px`,
    top: `${kind === "sheet" && narrow ? box.top - drag.y : top}px`,
    width: `${width}px`,
    height: `${height}px`,
    maxHeight: "none",
    margin: "0",
  });

  // 等 React 提交完再决定：元素还在（开发模式的二次挂载）或整块区域一起换掉时，不放影子。
  queueMicrotask(() => {
    if (node.isConnected || (kind === "panel" && !parent?.isConnected)) {
      return;
    }
    // 面板只是换了内容：新面板已经在原地，既不放影子，也不重播进场。
    const next = kind === "panel" && node.classList[0] ? document.querySelector(`.${node.classList[0]}`) : null;
    if (next) {
      next.getAnimations().forEach((item) => item.cancel());
      return;
    }
    document.body.append(ghost);
    ghost.showPopover();
    let run: Animation;
    if (kind === "sheet" && narrow) {
      const from = Math.max(0, drag.y);
      const to = height + 24;
      run = ghost.animate(
        [{ transform: `translateY(${from}px)` }, { transform: `translateY(${to}px)` }],
        { ...springTiming(SMOOTH, Math.min(30, pace / Math.max(1, to - from))), fill: "forwards" },
      );
    } else if (kind === "panel") {
      run = ghost.animate(
        [{ transform: "none", opacity: 1 }, { transform: "translateX(28px)", opacity: 0 }],
        { duration: 200, easing: "cubic-bezier(0.4, 0, 1, 1)", fill: "forwards" },
      );
    } else {
      run = ghost.animate(
        [{ transform: "none", opacity: 1 }, { transform: kind === "menu" ? "scale(0.98)" : "translateY(8px)", opacity: 0 }],
        { duration: kind === "menu" ? 130 : 170, easing: "ease-out", fill: "forwards" },
      );
    }
    const drop = () => ghost.remove();
    run.finished.then(drop, drop);
  });
}

function assign<T>(ref: RefObject<T | null> | undefined, value: T | null) {
  if (ref) {
    ref.current = value;
  }
}

/** 菜单和侧边面板的退场。返回值直接当 ref 用，原来的 ref 照样会被填上。 */
export function useLeave<T extends HTMLElement>(ref: RefObject<T | null> | undefined, kind: "menu" | "panel"): (node: T | null) => (() => void) | undefined {
  return useCallback((node: T | null) => {
    assign(ref, node);
    if (!node) {
      return undefined;
    }
    return () => {
      leave(node, kind);
      assign(ref, null);
    };
  }, [ref, kind]);
}

type Sample = { at: number; place: number };

/** 用最近 80 毫秒的移动算松手速度，停顿后再松手就是 0。 */
export function speedOf(samples: readonly Sample[], now: number): number {
  const recent = samples.filter((item) => now - item.at < 80);
  const first = recent[0];
  const last = recent[recent.length - 1];
  if (!first || !last || last.at - first.at < 4) {
    return 0;
  }
  return ((last.place - first.place) / (last.at - first.at)) * 1000;
}

function watchSheetDrag(node: HTMLDialogElement): () => void {
  let pointer: number | null = null;
  let start = 0;
  let base = 0;
  let samples: Sample[] = [];
  let run: Animation | null = null;

  function down(event: PointerEvent) {
    if (pointer !== null || event.button !== 0 || !window.matchMedia(SHEET_QUERY).matches) {
      return;
    }
    const target = event.target;
    if (!(target instanceof Element) || target.closest("input, textarea, select, button, a")) {
      return;
    }
    const inHandle = event.clientY - node.getBoundingClientRect().top < 28;
    if (!inHandle && !target.closest("h2")) {
      return;
    }
    // 动画途中按住，就从眼前的位置接手。
    base = offsetOf(node).y;
    run?.cancel();
    node.getAnimations().forEach((item) => item.cancel());
    pointer = event.pointerId;
    start = event.clientY;
    samples = [{ at: event.timeStamp, place: event.clientY }];
    node.style.transform = `translateY(${base}px)`;
    node.style.animation = "none";
    node.setPointerCapture(event.pointerId);
  }

  function move(event: PointerEvent) {
    if (event.pointerId !== pointer) {
      return;
    }
    samples.push({ at: event.timeStamp, place: event.clientY });
    if (samples.length > 12) {
      samples.shift();
    }
    const raw = base + event.clientY - start;
    node.style.transform = `translateY(${raw < 0 ? rubber(raw, node.offsetHeight) : raw}px)`;
  }

  function up(event: PointerEvent) {
    if (event.pointerId !== pointer) {
      return;
    }
    pointer = null;
    const pace = event.type === "pointercancel" ? 0 : speedOf(samples, event.timeStamp);
    const place = offsetOf(node).y;
    if (place > 0 && place + project(pace) > node.offsetHeight / 2) {
      node.dataset.pace = String(Math.max(0, pace));
      node.dispatchEvent(new Event("cancel", { cancelable: true }));
    }
    // 不允许关闭的弹窗会留在原地，这时弹回去。
    requestAnimationFrame(() => {
      if (!node.isConnected) {
        return;
      }
      delete node.dataset.pace;
      node.style.transform = "";
      run = springTo(node, "y", place, 0, pace, SNAPPY);
    });
  }

  node.addEventListener("pointerdown", down);
  node.addEventListener("pointermove", move);
  node.addEventListener("pointerup", up);
  node.addEventListener("pointercancel", up);
  return () => {
    node.removeEventListener("pointerdown", down);
    node.removeEventListener("pointermove", move);
    node.removeEventListener("pointerup", up);
    node.removeEventListener("pointercancel", up);
  };
}

/** 对话框：退场动画，窄屏时变成底部面板，可以拖着标题往下甩掉。 */
export function useSheet(ref: RefObject<HTMLDialogElement | null>): (node: HTMLDialogElement | null) => (() => void) | undefined {
  return useCallback((node: HTMLDialogElement | null) => {
    ref.current = node;
    if (!node) {
      return undefined;
    }
    const stop = watchSheetDrag(node);
    return () => {
      stop();
      leave(node, "sheet");
      ref.current = null;
    };
  }, [ref]);
}

/** 分段控件的滑块。只写 CSS 变量，位移和弹簧由样式表负责。 */
export function useThumb(ref: RefObject<HTMLElement | null>, selected: string) {
  const place = useCallback(() => {
    const root = ref.current;
    if (!root) {
      return;
    }
    const target = root.querySelector<HTMLElement>(selected);
    if (!target) {
      root.removeAttribute("data-thumb");
      return;
    }
    root.style.setProperty("--thumb-x", `${target.offsetLeft}px`);
    root.style.setProperty("--thumb-y", `${target.offsetTop}px`);
    root.style.setProperty("--thumb-w", `${target.offsetWidth}px`);
    root.style.setProperty("--thumb-h", `${target.offsetHeight}px`);
    if (root.dataset.thumb === undefined) {
      root.dataset.thumb = "placed";
      // 先落位，再打开过渡，避免第一次出现时从左上角飞过来。
      requestAnimationFrame(() => {
        if (root.dataset.thumb === "placed") {
          root.dataset.thumb = "live";
        }
      });
    }
  }, [ref, selected]);
  useLayoutEffect(place);
  useLayoutEffect(() => {
    const root = ref.current;
    if (!root) {
      return;
    }
    const observer = new ResizeObserver(place);
    observer.observe(root);
    return () => observer.disconnect();
  }, [ref, place]);
}

type Spot = { x: number; y: number };

function pagePlace(node: HTMLElement): Spot {
  let x = 0;
  let y = 0;
  let current: Element | null = node;
  while (current instanceof HTMLElement) {
    x += current.offsetLeft;
    y += current.offsetTop;
    current = current.offsetParent;
  }
  return { x, y };
}

const FLIP_CAP = 300;

/**
 * 列表项换位置时，从眼前的位置弹到新位置。子项用 data-flip 标记稳定的 id。
 * 返回的函数在拖拽松手时调用，记下手指放开的位置，卡片就从那里落下去。
 */
export function useFlip(ref: RefObject<HTMLElement | null>, scope = ""): () => void {
  const seen = useRef(new Map<string, Spot>());
  const held = useRef<Map<string, Spot> | null>(null);
  const running = useRef(new Map<string, Animation>());
  const lastScope = useRef(scope);
  const lastWidth = useRef(0);
  const [, redraw] = useReducer((count: number) => count + 1, 0);

  const read = useCallback((visual: boolean) => {
    const root = ref.current;
    const spots = new Map<string, { node: HTMLElement; spot: Spot }>();
    if (!root) {
      return spots;
    }
    const nodes = root.querySelectorAll<HTMLElement>("[data-flip]");
    if (nodes.length > FLIP_CAP) {
      return spots;
    }
    const origin = pagePlace(root);
    nodes.forEach((node) => {
      const id = node.dataset.flip;
      if (!id) {
        return;
      }
      const place = pagePlace(node);
      const shift = visual ? offsetOf(node) : { x: 0, y: 0 };
      spots.set(id, { node, spot: { x: place.x - origin.x + shift.x, y: place.y - origin.y + shift.y } });
    });
    return spots;
  }, [ref]);

  useLayoutEffect(() => {
    const now = read(false);
    const before = held.current;
    held.current = null;
    // 窗口或边栏变宽变窄时整个列表重新排版，直接到位，不当成换位置。滚动条出现的那点宽度不算。
    const width = ref.current?.offsetWidth ?? 0;
    const resized = Math.abs(width - lastWidth.current) > 20;
    lastWidth.current = width;
    if (resized) {
      running.current.forEach((item) => item.cancel());
    }
    const fresh = resized || lastScope.current !== scope || seen.current.size === 0;
    lastScope.current = scope;
    if (!fresh && !calm()) {
      for (const [id, { node, spot }] of now) {
        const last = seen.current.get(id);
        const active = running.current.get(id);
        if (!last) {
          node.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 220, easing: "ease-out" });
          continue;
        }
        let from = before?.get(id) ?? last;
        if (!before && active) {
          if (last.x === spot.x && last.y === spot.y) {
            continue;
          }
          const shift = offsetOf(node);
          from = { x: last.x + shift.x, y: last.y + shift.y };
        }
        const dx = from.x - spot.x;
        const dy = from.y - spot.y;
        if (Math.abs(dx) < 1 && Math.abs(dy) < 1) {
          continue;
        }
        active?.cancel();
        if (Math.abs(dy) > window.innerHeight * 1.5) {
          continue;
        }
        const run = node.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: "none" }], springTiming(SMOOTH));
        running.current.set(id, run);
        const clear = () => {
          if (running.current.get(id) === run) {
            running.current.delete(id);
          }
        };
        run.finished.then(clear, clear);
      }
    }
    seen.current = new Map([...now].map(([id, item]) => [id, item.spot]));
  });

  return useCallback(() => {
    held.current = new Map([...read(true)].map(([id, item]) => [id, item.spot]));
    redraw();
  }, [read]);
}
