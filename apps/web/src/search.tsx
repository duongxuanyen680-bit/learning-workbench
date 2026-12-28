import { useSheet } from "./motion";
import { useEffect, useRef, useState } from "react";
import { searchWorkbench, type SearchHitView } from "./api";

function resultHref(hit: SearchHitView): string {
  if (hit.kind === "file") {
    return `#/files/${encodeURIComponent(hit.id)}`;
  }
  const pageId = hit.pageId ?? (hit.kind === "page" ? hit.id : "");
  return pageId ? `#/library/${encodeURIComponent(pageId)}` : "#/library";
}

function resultLabel(hit: SearchHitView): string {
  if (hit.title.trim() !== "") {
    return hit.title;
  }
  if (hit.snippet.trim() !== "") {
    return hit.snippet;
  }
  return "无标题";
}

function foldPageHits(hits: readonly SearchHitView[]): SearchHitView[] {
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

const OPEN_EVENT = "workbench:search";

export function openSearch(): void {
  window.dispatchEvent(new Event(OPEN_EVENT));
}

export function SearchHost() {
  const [open, setOpen] = useState(false);
  const back = useRef<HTMLElement | null>(null);
  const openRef = useRef(false);

  useEffect(() => {
    const show = () => {
      if (openRef.current) {
        return;
      }
      const active = document.activeElement;
      back.current = active instanceof HTMLElement ? active : null;
      openRef.current = true;
      setOpen(true);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.key === "Process" || event.altKey || event.shiftKey || !(event.metaKey || event.ctrlKey)) {
        return;
      }
      if (event.key.toLowerCase() !== "k") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      if (openRef.current) {
        openRef.current = false;
        setOpen(false);
        return;
      }
      show();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener(OPEN_EVENT, show);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener(OPEN_EVENT, show);
    };
  }, []);

  if (!open) {
    return null;
  }

  return (
    <SearchDialog
      back={back.current}
      onClose={() => {
        openRef.current = false;
        setOpen(false);
      }}
    />
  );
}

function SearchDialog({ back, onClose }: { back: HTMLElement | null; onClose: () => void }) {
  const dialogRef = useRef<HTMLDialogElement>(null);
  const sheet = useSheet(dialogRef);
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [hits, setHits] = useState<SearchHitView[]>([]);
  const [phase, setPhase] = useState<"idle" | "loading" | "ready" | "empty" | "error">("idle");
  const [active, setActive] = useState(0);
  const shown = foldPageHits(hits);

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
          setActive(0);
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
  }, [query]);

  function openHit(index: number) {
    const hit = shown[index];
    if (!hit) {
      return;
    }
    window.location.hash = resultHref(hit);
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
      <h2 id="search-title">
        <label htmlFor="search-input">搜索</label>
      </h2>
      <input
        ref={inputRef}
        id="search-input"
        className="hit"
        autoComplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={phase === "ready"}
        aria-controls="search-hits"
        aria-activedescendant={phase === "ready" && shown[active] ? `search-hit-${active}` : undefined}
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
          if (phase !== "ready") {
            return;
          }
          if (event.key === "ArrowDown") {
            event.preventDefault();
            setActive((index) => (shown.length === 0 ? 0 : (index + 1) % shown.length));
          } else if (event.key === "ArrowUp") {
            event.preventDefault();
            setActive((index) => (shown.length === 0 ? 0 : (index - 1 + shown.length) % shown.length));
          } else if (event.key === "Enter") {
            event.preventDefault();
            openHit(active);
          }
        }}
      />
      {phase === "idle" ? <p className="note">输入关键字</p> : null}
      {phase === "loading" ? <p role="status" className="loading">正在搜索</p> : null}
      {phase === "empty" ? <p className="note">没有匹配</p> : null}
      {phase === "error" ? <p role="alert">没能搜索。再试一次。</p> : null}
      {phase === "ready" ? (
        <ul id="search-hits" role="listbox" className="search-hits">
          {shown.map((hit, index) => (
            <li key={`${hit.kind}-${hit.id}`}>
              <a
                id={`search-hit-${index}`}
                role="option"
                aria-selected={index === active}
                href={resultHref(hit)}
                onClick={() => onClose()}
              >
                <span>{resultLabel(hit)}</span>
                {hit.snippet.trim() !== "" && hit.snippet.trim() !== resultLabel(hit) ? <span className="search-snippet">{hit.snippet}</span> : null}
              </a>
            </li>
          ))}
        </ul>
      ) : null}
    </dialog>
  );
}
