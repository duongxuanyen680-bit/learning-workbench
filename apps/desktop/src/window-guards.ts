import { session, shell, type BrowserWindow } from "electron";
import type { HtmlRegistryStore } from "./html-registry";
import { extractLocalHtmlEntryId, isAllowedSubframeNavigationUrl, type HtmlBlockedTracker } from "./local-html-protocol";
import { isAllowedNavigationUrl } from "./workbench-protocol";

interface NavigationFrame {
  url: string;
  parent: NavigationFrame | null;
}

interface HtmlStand {
  registry: HtmlRegistryStore;
  /** 展台网页被拦下的请求，显示在展台上。 */
  blocked: HtmlBlockedTracker;
}

/** 从子框自身沿父框链向上，返回遇到的第一个 local-html:// 框的 URL；整条链都不是 local-html（如主框直接挂的展台框）则返回 undefined。 */
function ownerUrl(frame: NavigationFrame): string | undefined {
  const seen = new Set<NavigationFrame>();
  for (let current: NavigationFrame | null = frame; current !== null && !seen.has(current); current = current.parent) {
    seen.add(current);
    if (extractLocalHtmlEntryId(current.url) !== null) {
      return current.url;
    }
  }
  return undefined;
}

function ownerEntryId(frame: NavigationFrame | null | undefined): string | null {
  return frame ? extractLocalHtmlEntryId(ownerUrl(frame) ?? "") : null;
}

function isLocalHtml(url: string | undefined): boolean {
  return typeof url === "string" && url.startsWith("local-html://");
}

function hasProtocol(url: string, protocols: readonly string[]): boolean {
  try {
    return protocols.includes(new URL(url).protocol);
  } catch {
    return false;
  }
}

/** 两个地址只差 # 后面的部分。 */
function sameDocument(left: string, right: string): boolean {
  return left.split("#", 1)[0] === right.split("#", 1)[0];
}

/** 窗口只能停在工作台自己的页面，展台网页只能在自己的登记项里跳转，外部链接交给系统浏览器。 */
export function guardWindow(win: BrowserWindow, { registry, blocked }: HtmlStand): void {
  win.webContents.setWindowOpenHandler(({ url, referrer }) => {
    const here = win.webContents.getURL();
    if (isLocalHtml(referrer.url) || !isAllowedNavigationUrl(here)) {
      return { action: "deny" };
    }
    if (sameDocument(url, here)) {
      // 只有一个窗口，工作台自己的链接就在这里打开。由网页自己跳转，地址相同时也不会重新载入。
      void win.webContents.executeJavaScript(`window.location.href = ${JSON.stringify(url)}; undefined`);
    } else if (process.env.WORKBENCH_DISABLE_EXTERNAL_OPEN !== "1" && hasProtocol(url, ["http:", "https:"])) {
      void shell.openExternal(url);
    }
    return { action: "deny" };
  });

  const guardNavigation = (details: {
    url: string;
    isMainFrame: boolean;
    frame: NavigationFrame | null;
    preventDefault(): void;
  }): void => {
    // 框已销毁或拿不到时无法判断归属，一律拒绝。
    // 空白或尚未加载的子框沿父框链向上找归属，多层嵌套 about:blank 也不能跳到别的登记项。
    const allowed = details.frame != null && (details.isMainFrame
      ? isAllowedNavigationUrl(details.url)
      : isAllowedSubframeNavigationUrl(details.url, (id) => registry.has(id), ownerUrl(details.frame)));
    if (!allowed) details.preventDefault();
  };
  win.webContents.on("will-navigate", guardNavigation);
  win.webContents.on("will-frame-navigate", guardNavigation);
  win.webContents.on("will-redirect", guardNavigation);

  // CSP 拦下的请求不经过 webRequest，只在控制台留一行。
  win.webContents.on("console-message", ({ message, sourceId, frame }) => {
    if (!message.includes("Content Security Policy directive") && !message.includes("Refused to ")) {
      return;
    }
    const target = /(?:https?|wss?):\/\/[^\s'"<>)]+/i.exec(message)?.[0];
    const entryId = target === undefined ? null : extractLocalHtmlEntryId(sourceId) ?? ownerEntryId(frame);
    if (target !== undefined && entryId) {
      blocked.record(entryId, { target, reason: "external-network", status: null });
    }
  });
}

/** 展台里的本地网页不能访问网络。 */
export function blockLocalHtmlNetwork(blocked: HtmlBlockedTracker): void {
  session.defaultSession.webRequest.onBeforeRequest((details, callback) => {
    if (!hasProtocol(details.url, ["http:", "https:", "ws:", "wss:"])) {
      callback({ cancel: false });
      return;
    }
    const entryId = extractLocalHtmlEntryId(details.initiatorOrigin ?? "") ??
      extractLocalHtmlEntryId(details.referrer) ??
      ownerEntryId(details.frame);
    if (entryId) {
      blocked.record(entryId, { target: details.url, reason: "external-network", status: null });
    }
    callback({ cancel: !!entryId || isLocalHtml(details.initiatorOrigin) || isLocalHtml(details.referrer) });
  });
}
