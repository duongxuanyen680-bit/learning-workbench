// 地址栏里的当前位置和窗口宽度。
import { libraryPageId, type ShellPage } from "../platform/nav";
import { useState, useEffect } from "react";
import { flushEditors, hasPendingEdits } from "../pages/editor-save";
import { desktopBridge } from "../platform/desktop";

export function linkCurrent(item: ShellPage, page: ShellPage | null, hash: string): boolean {
  if (page === null || item.id !== page.id) {
    return false;
  }
  if (item.id === "library") {
    return libraryPageId(hash) === null;
  }
  return true;
}

export function useHash(): string {
  const [hash, setHash] = useState(() => window.location.hash);
  useEffect(() => {
    let current = window.location.hash;
    let ticket = 0;
    const onChange = async () => {
      const key = ++ticket;
      const next = window.location.hash;
      const ok = await flushEditors();
      if (ticket !== key || next !== window.location.hash) return;
      if (ok) {
        current = next;
        setHash(next);
      } else {
        window.history.replaceState(null, "", current || "#/");
      }
    };
    const reload = (event: KeyboardEvent) => {
      if (event.key !== "F5" && !((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "r")) return;
      event.preventDefault();
      void flushEditors().then((ok) => { if (ok) window.location.reload(); });
    };
    const guard = (event: BeforeUnloadEvent) => {
      if (hasPendingEdits() && desktopBridge()) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    const unsubscribe = desktopBridge()?.onSaveRequest(async () => {
      document.body.inert = true;
      const ok = await flushEditors();
      if (!ok) document.body.inert = false;
      return ok;
    }, () => { document.body.inert = false; });
    window.addEventListener("hashchange", onChange);
    window.addEventListener("beforeunload", guard);
    window.addEventListener("keydown", reload, true);
    return () => {
      ++ticket;
      unsubscribe?.();
      window.removeEventListener("hashchange", onChange);
      window.removeEventListener("beforeunload", guard);
      window.removeEventListener("keydown", reload, true);
    };
  }, []);
  return hash;
}
