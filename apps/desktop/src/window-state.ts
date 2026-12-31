import type { BrowserWindow } from "electron";
import { replaceFile } from "@workbench/local-runtime/workspace-files";
import { mkdir, readFile } from "node:fs/promises";
import { resolve } from "node:path";

const WINDOW_STATE_FILE = "window-state.json";
const DEFAULT_WINDOW_WIDTH = 1280;
const DEFAULT_WINDOW_HEIGHT = 800;

const SAVE_DELAY_MS = 300;
const MIN_WINDOW_WIDTH = 400;
const MIN_WINDOW_HEIGHT = 320;
const MIN_VISIBLE_X = 80;
const MIN_VISIBLE_Y = 60;

interface WindowState {
  width: number;
  height: number;
  x?: number;
  y?: number;
  maximized: boolean;
}

interface DisplayWorkArea {
  x: number;
  y: number;
  width: number;
  height: number;
}

function windowStateFilePath(userDataDir: string): string {
  return resolve(userDataDir, WINDOW_STATE_FILE);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function parseWindowState(text: string): WindowState | null {
  try {
    const parsed: unknown = JSON.parse(text);
    if (typeof parsed !== "object" || parsed === null) {
      return null;
    }
    const raw = parsed as Record<string, unknown>;
    if (!isFiniteNumber(raw.width) || !isFiniteNumber(raw.height)) {
      return null;
    }
    const width = Math.round(raw.width);
    const height = Math.round(raw.height);
    if (width < MIN_WINDOW_WIDTH || height < MIN_WINDOW_HEIGHT) {
      return null;
    }
    const state: WindowState = {
      width,
      height,
      maximized: raw.maximized === true,
    };
    if (isFiniteNumber(raw.x) && isFiniteNumber(raw.y)) {
      state.x = Math.round(raw.x);
      state.y = Math.round(raw.y);
    }
    return state;
  } catch {
    return null;
  }
}

function overlapsWorkArea(
  x: number,
  y: number,
  width: number,
  height: number,
  area: DisplayWorkArea,
): boolean {
  const overlapX = Math.min(x + width, area.x + area.width) - Math.max(x, area.x);
  const overlapY = Math.min(y + height, area.y + area.height) - Math.max(y, area.y);
  const titleBarVisible = y >= area.y - 40 && y <= area.y + area.height - 40;
  return overlapX >= MIN_VISIBLE_X && overlapY >= MIN_VISIBLE_Y && titleBarVisible;
}

/** 校验并裁剪窗口位置与尺寸，确保外部显示器拔掉后窗口仍落在可见区域内。 */
export function sanitizeWindowBounds(
  state: WindowState | null,
  workAreas: readonly DisplayWorkArea[],
): WindowState {
  if (state === null) {
    return {
      width: DEFAULT_WINDOW_WIDTH,
      height: DEFAULT_WINDOW_HEIGHT,
      maximized: false,
    };
  }
  const baseWidth = Math.max(MIN_WINDOW_WIDTH, Math.round(state.width));
  const baseHeight = Math.max(MIN_WINDOW_HEIGHT, Math.round(state.height));
  if (workAreas.length === 0) {
    return {
      width: baseWidth,
      height: baseHeight,
      maximized: state.maximized,
    };
  }
  if (state.x !== undefined && state.y !== undefined) {
    const rx = Math.round(state.x);
    const ry = Math.round(state.y);
    const matched = workAreas.find((area) => overlapsWorkArea(rx, ry, baseWidth, baseHeight, area));
    if (matched !== undefined) {
      return {
        width: Math.min(baseWidth, Math.max(MIN_WINDOW_WIDTH, matched.width)),
        height: Math.min(baseHeight, Math.max(MIN_WINDOW_HEIGHT, matched.height)),
        x: rx,
        y: ry,
        maximized: state.maximized,
      };
    }
  }
  const primary = workAreas[0];
  return {
    width: Math.min(baseWidth, Math.max(MIN_WINDOW_WIDTH, primary.width)),
    height: Math.min(baseHeight, Math.max(MIN_WINDOW_HEIGHT, primary.height)),
    maximized: state.maximized,
  };
}

export async function readWindowState(userDataDir: string): Promise<WindowState | null> {
  try {
    const text = await readFile(windowStateFilePath(userDataDir), "utf8");
    return parseWindowState(text);
  } catch {
    return null;
  }
}

export async function writeWindowState(userDataDir: string, state: WindowState): Promise<void> {
  const target = windowStateFilePath(userDataDir);
  const payload: WindowState = {
    width: Math.max(MIN_WINDOW_WIDTH, Math.round(state.width)),
    height: Math.max(MIN_WINDOW_HEIGHT, Math.round(state.height)),
    maximized: state.maximized,
  };
  if (state.x !== undefined && state.y !== undefined && Number.isFinite(state.x) && Number.isFinite(state.y)) {
    payload.x = Math.round(state.x);
    payload.y = Math.round(state.y);
  }
  await replaceFile(target, JSON.stringify(payload, null, 2) + "\n", {
    prepare: async () => { await mkdir(userDataDir, { recursive: true }); },
  });
}

/** 记住主窗口的位置和大小，下次打开时用。 */
export class WindowStateKeeper {
  private last: WindowState | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();

  constructor(private readonly userDataDir: string, private readonly failed: (error: unknown) => void) {}

  async load(): Promise<void> {
    this.last = await readWindowState(this.userDataDir);
  }

  bounds(workAreas: readonly DisplayWorkArea[]): WindowState {
    return sanitizeWindowBounds(this.last, workAreas);
  }

  track(win: BrowserWindow): void {
    const later = () => {
      if (this.timer !== null) clearTimeout(this.timer);
      this.timer = setTimeout(() => {
        this.timer = null;
        this.save(win);
      }, SAVE_DELAY_MS);
      this.timer.unref();
    };
    win.on("resize", later);
    win.on("move", later);
    win.on("maximize", later);
    win.on("unmaximize", later);
  }

  /** 退出前立即保存。 */
  async flush(win: BrowserWindow | null): Promise<void> {
    if (this.timer !== null) clearTimeout(this.timer);
    if (win !== null) this.save(win);
    await this.saving;
  }

  private save(win: BrowserWindow): void {
    if (win.isDestroyed()) return;
    const { width, height, x, y } = win.getNormalBounds();
    const state = { width, height, x, y, maximized: win.isMaximized() };
    this.last = state;
    this.saving = this.saving.then(() => writeWindowState(this.userDataDir, state)).catch(this.failed);
  }
}
