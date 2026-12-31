// 选页面模板的菜单，以及用它往页面里插入模板。
import type { TemplateSummary } from "@workbench/domain";
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { insertPageTemplate, listTemplates } from "../api/templates";
import { afterSaved } from "./editor-save";
import { useCreate } from "../api/intents";
import { useLeave } from "../ui/motion";

/** 页面模板列表。每次打开都重新读，读回来之前先给上一次的。 */
export function usePageTemplates(open: boolean): { items: TemplateSummary[] | null; failed: boolean } {
  const [items, setItems] = useState<TemplateSummary[] | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    if (!open) {
      return;
    }
    let alive = true;
    setFailed(false);
    listTemplates({ kind: "page" }).then(
      (next) => {
        if (alive) {
          setItems(next);
        }
      },
      () => {
        if (alive) {
          setFailed(true);
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [open]);
  return { items, failed };
}

export function TemplateMenu({
  label,
  templates: { items: templates, failed },
  busy,
  alert,
  onPick,
  onBlank,
  onClose,
}: {
  label: string;
  templates: ReturnType<typeof usePageTemplates>;
  busy: boolean;
  alert?: string | null;
  onPick: (templateId: string) => void;
  /** 给出时，列表末尾多一项“新建空白模板”。 */
  onBlank?: () => void;
  /** 按了 Escape，焦点不一定在菜单里。 */
  onClose: () => void;
}) {
  const menuRef = useRef<HTMLDivElement>(null);
  const menu = useLeave(menuRef, "menu");
  const close = useRef(onClose);
  close.current = onClose;

  useEffect(() => {
    function onKey(event: globalThis.KeyboardEvent) {
      if (event.key === "Escape") {
        event.preventDefault();
        close.current();
      }
    }
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, []);

  useEffect(() => {
    const node = menuRef.current;
    const active = document.activeElement;
    // 列表读完时，用户可能已经用方向键选到了某一项。
    if (!node?.contains(active) || active?.getAttribute("role") !== "menuitem") {
      node?.querySelector<HTMLButtonElement>("[role=menuitem]")?.focus();
    }
  }, [templates]);

  function onMenuKey(event: KeyboardEvent<HTMLDivElement>) {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
      return;
    }
    const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]:not([disabled])"));
    const at = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(at + 1) % items.length]?.focus();
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(at - 1 + items.length) % items.length]?.focus();
    }
  }

  return (
    <div ref={menu} className="template-menu" role="menu" aria-label={label} onKeyDown={onMenuKey}>
      <p className="menu-caption">{label}</p>
      {templates === null && !failed ? <p className="note loading" role="status">正在读取</p> : null}
      {failed ? <p role="alert">没能读取模板</p> : null}
      {templates !== null && templates.length === 0 ? <p className="note">还没有模板</p> : null}
      {alert ? <p role="alert">{alert}</p> : null}
      {templates?.map((item) => (
        <button key={item.id} type="button" role="menuitem" disabled={busy} onClick={() => onPick(item.id)}>
          {item.title === "" ? "无标题模板" : item.title}
        </button>
      ))}
      {onBlank ? (
        <button type="button" role="menuitem" disabled={busy} onClick={onBlank}>
          新建空白模板
        </button>
      ) : null}
    </div>
  );
}

export function TemplateInsertMenu({
  pageId,
  afterBlockId,
  onClose,
  onResult,
}: {
  pageId: string;
  afterBlockId: string | null;
  onClose: () => void;
  onResult: (result: { role: "status" | "alert"; text: string }) => void;
}) {
  const { busy, create } = useCreate();
  const templates = usePageTemplates(true);

  function choose(templateId: string) {
    return create(
      {
        id: `insert-template:${pageId}:${templateId}`,
        waiting: "正在插入，稍等一下",
        failed: "没能插入模板",
        report: (text) => {
          if (text !== null) {
            onResult({ role: "alert", text });
          }
        },
      },
      async (key) => {
        await afterSaved(() => insertPageTemplate(pageId, templateId, afterBlockId, key));
        onResult({ role: "status", text: afterBlockId === null ? "已插入模板，加在页面末尾" : "已插入模板" });
        onClose();
      },
    );
  }

  return <TemplateMenu label="插入模板" templates={templates} busy={busy} onPick={(id) => void choose(id)} onClose={onClose} />;
}
