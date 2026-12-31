import { useCallback, useEffect, useRef, useState } from "react";
import { Icon, type IconId } from "../ui/icon";
import { useSheet } from "../ui/motion";
import { desktopLabel, fileHref, hrefFor, pageHref, pages, personalPages, studyPages } from "../platform/nav";
import { searchWorkbench } from "../api/search";
import type { SearchHit } from "@workbench/domain";
import { PDF_TEXT_INDEXED } from "../files/pdf-text";

function resultHref(hit: SearchHit): string {
  if (hit.kind === "file") {
    return fileHref(hit.id);
  }
  const pageId = hit.pageId ?? (hit.kind === "page" ? hit.id : "");
  return pageId ? pageHref(pageId) : "#/library";
}

function resultLabel(hit: SearchHit): string {
  if (hit.title.trim() !== "") {
    return hit.title;
  }
  if (hit.snippet.trim() !== "") {
    return hit.snippet;
  }
  return "无标题";
}

function foldPageHits(hits: readonly SearchHit[]): SearchHit[] {
  const pagesWithBody = new Set<string>();
  for (const hit of hits) {
    if (hit.kind === "block" && hit.pageId) {
      pagesWithBody.add(hit.pageId);
    }
  }
  return hits.filter((hit) => {
    if (hit.kind !== "page") {
      return true;
    }
    const pageId = hit.pageId ?? hit.id;
    return pageId === "" || !pagesWithBody.has(pageId);
  });
}

type SearchEntry = { href: string; label: string; icon: IconId; snippet: string; kind: "跳转" | "文件" | "笔记" };

const destinations: SearchEntry[] = ([...studyPages, ...personalPages, "subjects", "trash", "settings"] as const).flatMap((id): SearchEntry[] => {
  const page = pages.find((candidate) => candidate.id === id);
  return page ? [{ href: hrefFor(page), label: desktopLabel(page), icon: id, snippet: "", kind: "跳转" }] : [];
});

export function useWorkbenchSearch(desktop: boolean) {
  const [open, setOpen] = useState(false);
  const back = useRef<HTMLElement | null>(null);
  const openRef = useRef(false);

  const openSearch = useCallback(() => {
    const active = document.activeElement;
    back.current = active instanceof HTMLElement ? active : null;
    openRef.current = true;
    setOpen(true);
  }, []);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.key === "Process" || event.altKey || event.shiftKey || !(event.metaKey || event.ctrlKey)) {
        return;
      }
      if (event.key.toLowerCase() !== "k" || document.querySelector(".sidebar-dialog[open]")) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (openRef.current) {
        openRef.current = false;
        setOpen(false);
        return;
      }
      openSearch();
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [openSearch]);

  const dialog = open ? (
    <SearchDialog
      desktop={desktop}
      back={back.current}
      onClose={() => {
        openRef.current = false;
        setOpen(false);
      }}
    />
  ) : null;
  return { openSearch, dialog };
}

function SearchDialog({ desktop, back, onClose }: { desktop: boolean; back: HTMLElement | null; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const sheet = useSheet(dialogRef);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHit[]>([]);
  const [phase, setPhase] = useState<"idle" | "loading" | "ready" | "empty" | "error">("idle");
  const [active, setActive] = useState(0);
  const [revision, setRevision] = useState(0);
  const needle = query.trim().toLocaleLowerCase();
  const shortcuts = desktop ? destinations.filter((item) => needle
    ? item.label.toLocaleLowerCase().includes(needle)
    : item.icon !== "subjects" && item.icon !== "trash" && item.icon !== "settings") : [];
  const results = foldPageHits(hits).map((hit): SearchEntry => ({
    href: resultHref(hit), label: resultLabel(hit), snippet: hit.snippet,
    icon: hit.kind === "file" ? "files" : "page", kind: hit.kind === "file" ? "文件" : "笔记",
  }));
  const shown = [...shortcuts, ...results];
  const hasResults = shown.length > 0;
  const keyboardMove = useRef(false);
  useEffect(() => {
    if (keyboardMove.current) {
      document.getElementById("search-hit-" + active)?.scrollIntoView({ block: "nearest" });
      keyboardMove.current = false;
    }
  }, [active]);

  useEffect(() => {
    const dialog = dialogRef.current;
    if (!dialog) {
      return;
    }
    dialog.showModal();
    inputRef.current?.focus();
    return () => {
      dialog.close();
      if (back?.isConnected) {
        back.focus();
      }
    };
  }, [back]);

  useEffect(() => {
    // PDF 可以先显示画面再完成索引，让已经打开的搜索也能读到新正文。
    if (!needle) return;
    const refresh = () => setRevision((value) => value + 1);
    window.addEventListener(PDF_TEXT_INDEXED, refresh);
    return () => window.removeEventListener(PDF_TEXT_INDEXED, refresh);
  }, [needle]);

  useEffect(() => {
    const needle = query.trim();
    if (needle === "") {
      setHits([]);
      setPhase("idle");
      setActive(0);
      return;
    }
    let cancelled = false;
    setHits([]);
    setActive(0);
    setPhase("loading");
    const timer = window.setTimeout(() => {
      searchWorkbench(needle).then(
        (next) => {
          if (cancelled) {
            return;
          }
          setHits(next);
          setPhase(next.length === 0 ? "empty" : "ready");
        },
        () => {
          if (!cancelled) {
            setHits([]);
            setPhase("error");
          }
        },
      );
    }, 200);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [query, revision]);

  function openHit(index: number) {
    const hit = shown[index];
    if (!hit) {
      return;
    }
    window.location.hash = hit.href;
    onClose();
  }

  return (
    <dialog
      ref={sheet}
      className="search-dialog"
      aria-labelledby="search-title"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      onPointerDown={(event) => {
        // 点在面板外面的遮罩上，事件目标就是 dialog 自己。
        if (event.target !== event.currentTarget) {
          return;
        }
        const box = event.currentTarget.getBoundingClientRect();
        if (event.clientX < box.left || event.clientX > box.right || event.clientY < box.top || event.clientY > box.bottom) {
          onClose();
        }
      }}
    >
      <div className="palette-input">
        <label id="search-title" className="sr-only" htmlFor="search-input">搜索</label>
        <Icon id="search" size={20} />
        <input
          ref={inputRef}
          id="search-input"
          className="hit"
          placeholder={desktop ? "搜索笔记、文件或跳转到页面" : "搜索笔记和文件"}
          autoComplete="off"
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={hasResults}
          aria-controls={hasResults ? "search-hits" : undefined}
          aria-activedescendant={shown[active] ? `search-hit-${active}` : undefined}
          value={query}
          onChange={(event) => {
            const next = event.target.value;
            setQuery(next);
            setHits([]);
            setActive(0);
            setPhase(next.trim() === "" ? "idle" : "loading");
          }}
          onKeyDown={(event) => {
            if (event.nativeEvent.isComposing || event.key === "Process") {
              return;
            }
            if (!hasResults) {
              return;
            }
            if (event.key === "ArrowDown" || event.key === "ArrowUp") keyboardMove.current = true;
            if (event.key === "ArrowDown") {
              event.preventDefault();
              setActive((index) => (index + 1) % shown.length);
            } else if (event.key === "ArrowUp") {
              event.preventDefault();
              setActive((index) => (index - 1 + shown.length) % shown.length);
            } else if (event.key === "Enter") {
              event.preventDefault();
              openHit(active);
            }
          }}
        />
        <button type="button" className="tool" aria-label="关闭" onClick={onClose}><Icon id="close" size={18} /></button>
      </div>
      {hasResults ? (
        <ul id="search-hits" role="listbox" className="search-hits">
          {shown.map((hit, index) => (
            <li key={hit.href + "-" + index} role="presentation">
              {index === 0 || index === shortcuts.length || (!needle && index === studyPages.length) ? (
                <div className="palette-group" aria-hidden="true">
                  {hit.kind !== "跳转" ? "笔记和文件" : needle ? "快速跳转" : index === 0 ? "考研复习" : "个人空间"}
                </div>
              ) : null}
              <a
                id={"search-hit-" + index}
                role="option"
                tabIndex={-1}
                aria-selected={index === active}
                href={hit.href}
                onPointerMove={(event) => { if (event.pointerType === "mouse") setActive(index); }}
                onClick={() => onClose()}
              >
                <Icon id={hit.icon} size={18} />
                <span className="palette-label"><span>{hit.label}</span>
                  {hit.snippet.trim() && hit.snippet !== hit.label ? <span className="search-snippet">{hit.snippet}</span> : null}
                </span>
                {index === active ? <Icon id="enter" /> : hit.kind === "跳转" ? null : <small>{hit.kind}</small>}
              </a>
            </li>
          ))}
        </ul>
      ) : null}
      {phase === "idle" && !desktop ? <p className="note">输入关键字</p> : null}
      {phase === "loading" ? <p role="status" className="loading">正在搜索</p> : null}
      {phase === "empty" && !hasResults ? <p role="status">没有匹配</p> : null}
      {phase === "error" ? (
        <p role="alert">没能搜索笔记和文件。
          <button type="button" className="ghost hit" onClick={() => {
            inputRef.current?.focus();
            setRevision((value) => value + 1);
          }}>重试</button>
        </p>
      ) : null}
      <footer className="palette-help">
        <span><kbd>↑</kbd> <kbd>↓</kbd> 选择</span>
        <span><kbd>Enter</kbd> 打开</span>
        <span><kbd>Esc</kbd> 关闭</span>
      </footer>
    </dialog>
  );
}
