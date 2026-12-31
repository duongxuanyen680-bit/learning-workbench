import type { DesktopBridge } from "@workbench/desktop-contract";

declare global {
  interface Window {
    workbenchDesktop?: DesktopBridge;
  }
}

/** 桌面版提供的本机能力。在浏览器里打开时为 null。 */
export function desktopBridge(): DesktopBridge | null {
  return window.workbenchDesktop ?? null;
}
