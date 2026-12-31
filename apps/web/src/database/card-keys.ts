import { PointerSensor, useSensor, useSensors, type KeyboardCoordinateGetter } from "@dnd-kit/core";
import { useCallback, useRef } from "react";
import { PromptKeyboardSensor } from "../ui/prompt-keyboard-sensor";

export type Flow = "x" | "y" | "grid";

export type DropData = {
  index: number;
  flow: Flow;
  columns?: number;
  value: string | null;
  label: string;
};

type Spot = {
  data: DropData;
  rect: { left: number; top: number; width: number; height: number };
  node: HTMLElement;
};

type Aim = {
  flow: Flow;
  index: number;
  value: string | null;
  label: string;
};

function contains(rect: Spot["rect"], point: { x: number; y: number }): boolean {
  return point.x >= rect.left && point.x <= rect.left + rect.width && point.y >= rect.top && point.y <= rect.top + rect.height;
}

function closestSpot(spots: Spot[], point: { x: number; y: number }): Spot {
  let nearest = spots[0]!;
  let best = Number.POSITIVE_INFINITY;
  for (const spot of spots) {
    const cx = spot.rect.left + spot.rect.width / 2;
    const cy = spot.rect.top + spot.rect.height / 2;
    const dist = (cx - point.x) ** 2 + (cy - point.y) ** 2;
    if (dist < best) {
      best = dist;
      nearest = spot;
    }
  }
  return nearest;
}

function collectSpots(context: Parameters<KeyboardCoordinateGetter>[1]["context"]): Spot[] {
  return context.droppableContainers.getEnabled().flatMap((container) => {
    const data = container.data.current;
    const rect = context.droppableRects.get(container.id) ?? container.rect.current;
    const node = container.node.current;
    if (!data || typeof data.index !== "number" || (data.flow !== "x" && data.flow !== "y" && data.flow !== "grid") || !rect || !node) {
      return [];
    }
    return [{ data: data as DropData, rect, node }];
  });
}

function stepIndex(data: DropData, code: string): number {
  const forward = code === "ArrowRight" || code === "ArrowDown";
  const horizontal = code === "ArrowLeft" || code === "ArrowRight";
  const dir = forward ? 1 : -1;
  if (data.flow === "x") {
    return horizontal ? data.index + dir : data.index;
  }
  if (data.flow === "y") {
    return horizontal ? data.index : data.index + dir;
  }
  const columns = data.columns ?? 7;
  if (code === "ArrowRight") {
    return data.index + 1;
  }
  if (code === "ArrowLeft") {
    return data.index - 1;
  }
  if (code === "ArrowDown") {
    return data.index + columns;
  }
  return data.index - columns;
}

function scrollParent(node: HTMLElement): HTMLElement {
  let current = node.parentElement;
  while (current) {
    const style = getComputedStyle(current);
    if (/(auto|scroll)/.test(`${style.overflow}${style.overflowX}${style.overflowY}`)) {
      return current;
    }
    current = current.parentElement;
  }
  return document.documentElement;
}

function revealInScroller(node: HTMLElement) {
  const port = scrollParent(node);
  const box = node.getBoundingClientRect();
  const view = port.getBoundingClientRect();
  let deltaX = 0;
  let deltaY = 0;
  if (box.left < view.left) {
    deltaX = box.left - view.left;
  } else if (box.right > view.right) {
    deltaX = box.right - view.right;
  }
  if (box.top < view.top) {
    deltaY = box.top - view.top;
  } else if (box.bottom > view.bottom && box.height <= view.height + 1) {
    deltaY = box.bottom - view.bottom;
  }
  port.scrollLeft += deltaX;
  port.scrollTop += deltaY;
  if (port === document.documentElement || port === document.body) {
    return;
  }
  const next = node.getBoundingClientRect();
  const root = document.scrollingElement;
  if (!root || next.height > window.innerHeight) {
    return;
  }
  if (next.top < 0) {
    root.scrollTop += next.top;
  } else if (next.bottom > window.innerHeight) {
    root.scrollTop += next.bottom - window.innerHeight;
  }
}

function outsideView(node: HTMLElement): boolean {
  const box = node.getBoundingClientRect();
  const port = scrollParent(node).getBoundingClientRect();
  const left = Math.max(port.left, 0);
  const right = Math.min(port.right, window.innerWidth);
  const top = Math.max(port.top, 0);
  const bottom = Math.min(port.bottom, window.innerHeight);
  return box.left < left - 1 || box.right > right + 1 || box.top < top - 1 || box.bottom > bottom + 1;
}

/**
 * 卡片的拖动方式：鼠标按住移动，或键盘拿起后按方向键逐格移动。
 * 键盘移动时记着目标格，放下时用 takeAim 取走；鼠标拖动没有目标格，以落点为准。
 */
export function useCardSensors() {
  const aimRef = useRef<Aim | null>(null);
  const coordinateGetter = useCallback<KeyboardCoordinateGetter>((event, { currentCoordinates, context }) => {
    const code = event.code;
    if (code !== "ArrowRight" && code !== "ArrowLeft" && code !== "ArrowDown" && code !== "ArrowUp") {
      return;
    }
    event.preventDefault();
    const spots = collectSpots(context);
    if (spots.length === 0) {
      return;
    }
    const saved = aimRef.current;
    let origin = saved ? spots.find((spot) => spot.data.flow === saved.flow && spot.data.index === saved.index) : undefined;
    if (!origin) {
      const collision = context.collisionRect;
      if (!collision) {
        return;
      }
      const here = { x: collision.left + collision.width / 2, y: collision.top + collision.height / 2 };
      const inside = spots.filter((spot) => contains(spot.rect, here));
      origin = closestSpot(inside.length > 0 ? inside : spots, here);
    }
    const nextIndex = stepIndex(origin.data, code);
    const target = spots.find((spot) => spot.data.flow === origin.data.flow && spot.data.index === nextIndex) ?? origin;
    aimRef.current = { flow: target.data.flow, index: target.data.index, value: target.data.value, label: target.data.label };
    // dnd-kit drops the move when the other-axis delta is 0 and the target is outside the scrollport.
    if (outsideView(target.node)) {
      // scrollIntoView can scroll the window and make dnd-kit cancel the drag on resize.
      revealInScroller(target.node);
      return currentCoordinates;
    }
    const collision = context.collisionRect;
    const here = collision
      ? { x: collision.left + collision.width / 2, y: collision.top + collision.height / 2 }
      : { x: origin.rect.left + origin.rect.width / 2, y: origin.rect.top + origin.rect.height / 2 };
    return {
      x: currentCoordinates.x + (target.rect.left + target.rect.width / 2 - here.x),
      y: currentCoordinates.y + (target.rect.top + target.rect.height / 2 - here.y),
    };
  }, []);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(PromptKeyboardSensor, {
      coordinateGetter,
      scrollBehavior: "auto",
      keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space"] },
    }),
  );
  const takeAim = useCallback(() => {
    const aim = aimRef.current;
    aimRef.current = null;
    return aim;
  }, []);
  return { sensors, takeAim };
}
