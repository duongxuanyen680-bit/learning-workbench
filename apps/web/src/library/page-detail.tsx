import type { LivePage } from "@workbench/domain";
import { useEffect, useMemo, useRef, useState } from "react";
import { loadPage } from "../api/pages";
import { listTemplates } from "../api/templates";
import { PageBlockMenu, PagePicker } from "../editor/block-menu";
import { PageEditor } from "../editor/editor";
import { downloadDraft, flushEditors, requireSaved } from "../pages/editor-save";
import { HistoryButton } from "../pages/history";
import { usePageActions } from "../pages/page-actions";
import { PageIcon } from "../pages/page-icon";
import { usePages } from "../pages/page-store";
import { usePageTitle, type PageTitle } from "../pages/page-title";
import { ancestorPages, isUnder, pageLabel } from "../pages/page-tree";
import { TemplateInsertMenu } from "../pages/template-menu";
import { desktopBridge } from "../platform/desktop";
import { pageHref } from "../platform/nav";
import { useLeave } from "../ui/motion";
import { PageChildren } from "./page-children";
import { LinkedBlock } from "./linked-block";
import { PageSurface } from "./page-surface";

/** 不在页面列表里的页面，例如模板，要单独读取。page 是 undefined 时还没读完，是 null 时没有这一页。 */
function useUnlistedPage(id: string) {
  const store = usePages();
  const [lookup, setLookup] = useState<{ id: string; page: LivePage | null } | null>(null);
  const [isTemplate, setIsTemplate] = useState(false);

  useEffect(() => {
    if (store.status !== "ready" || store.index.byId.has(id)) {
      return;
    }
    let alive = true;
    loadPage(id).then(
      (next) => {
        if (alive) {
          setLookup({ id, page: next });
        }
      },
      () => {
        if (alive) {
          setLookup({ id, page: null });
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [id, store.status, store.index]);

  useEffect(() => {
    if (store.status !== "ready" || store.index.byId.has(id)) {
      setIsTemplate(false);
      return;
    }
    let alive = true;
    listTemplates({ kind: "page" }).then(
      (items) => {
        if (alive) {
          setIsTemplate(items.some((item) => item.id === id));
        }
      },
      () => {
        if (alive) {
          setIsTemplate(false);
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [id, store.status, store.index]);

  return {
    page: lookup?.id === id ? lookup.page : undefined,
    isTemplate,
    retitle(target: LivePage, title: string): void {
      setLookup({ id: target.id, page: { ...target, title } });
    },
  };
}

function Breadcrumb({ page, title }: { page: LivePage; title: string }) {
  const { index } = usePages();
  return (
    <nav className="crumb" aria-label="面包屑">
      {desktopBridge() && window.history.state?.fromSkills ? (
        <button type="button" className="ghost hit" onClick={() => window.history.back()}>返回题库</button>
      ) : null}
      <a href="#/library">{desktopBridge() ? "我的笔记" : "资料"}</a>
      {ancestorPages(index, page.id).map((item) => (
        <span key={item.id}>
          <span aria-hidden="true">/</span>
          <a href={pageHref(item.id)}>{pageLabel(item.title)}</a>
        </span>
      ))}
      <span>
        <span aria-hidden="true">/</span>
        <span aria-current="page">{pageLabel(title)}</span>
      </span>
    </nav>
  );
}

/** 标题没保存成功或找回了草稿时的提示和操作。 */
function TitleDraft({ page, title, onKept }: { page: LivePage; title: PageTitle; onKept: () => void }) {
  return (
    <>
      {title.recovery ? (
        <div className="draft-actions">
          <span>标题草稿（{new Date(title.recovery.persistedAt).toLocaleString()}）{title.recovery.value}</span>
          {page.title === title.recovery.base && !title.dirty ? (
            <button className="ghost" type="button" onClick={title.restore}>恢复标题</button>
          ) : null}
          <button type="button" className="ghost" onClick={() => downloadDraft(page.id, title.recovery?.value)}>另存标题</button>
          <button type="button" className="ghost" onClick={() => void title.discardRecovery()}>丢弃标题草稿</button>
        </div>
      ) : null}
      {title.dirty ? <p className="note">标题未保存</p> : null}
      {title.failed ? (
        <p role="alert">
          没能保存标题
          <button type="button" className="ghost" onClick={() => void title.save()}>重试保存标题</button>
          <button type="button" className="ghost" onClick={() => downloadDraft(page.id, title.text)}>另存标题</button>
          {title.kept ? (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                if (title.setAside()) {
                  onKept();
                }
              }}
            >
              保留标题草稿并允许离开
            </button>
          ) : null}
        </p>
      ) : null}
    </>
  );
}

export function PageDetail({ id, hash }: { id: string; hash: string }) {
  const store = usePages();
  const actions = usePageActions();
  const listed = store.index.byId.get(id);
  const unlisted = useUnlistedPage(id);
  const page = listed ?? unlisted.page ?? null;
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [moving, setMoving] = useState<LivePage | null>(null);
  const [epoch, setEpoch] = useState(0);
  const previewPanel = useLeave<HTMLElement>(undefined, "panel");
  const [slashAt, setSlashAt] = useState<string | null>(null);
  const [insertStatus, setInsertStatus] = useState<{ role: "status" | "alert"; text: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const title = usePageTitle(id, page, async (target, from, to) => {
    await actions.saveTitle(target.id, from, to);
    if (!listed) {
      unlisted.retitle(target, to);
    }
  });

  useEffect(() => {
    if (!insertStatus) {
      return;
    }
    const timer = window.setTimeout(() => setInsertStatus(null), 8000);
    return () => window.clearTimeout(timer);
  }, [insertStatus]);

  const pages = useMemo(() => [...store.index.byId.values()], [store.index]);

  function focusTitle() {
    inputRef.current?.focus();
    inputRef.current?.select();
  }

  useEffect(() => {
    if (page && store.takeTitleFocus(page.id)) {
      focusTitle();
    }
  }, [page, store]);

  async function changePreview(next: string | null) {
    if (await flushEditors()) setPreviewId(next);
  }

  function trash(target: LivePage) {
    void actions.trash(target, () => setPreviewId((current) => (current === target.id ? null : current)));
  }

  const reload = () => setEpoch((value) => value + 1);

  // 监听器只装一次，按键时读最新的页面和操作。
  const shortcut = useRef<(event: KeyboardEvent) => void>(() => undefined);
  shortcut.current = (event) => {
    const target = event.target;
    if (target instanceof Element && target.closest("input, textarea, .bn-editor, [role=menu], [role=dialog]")) {
      return;
    }
    if (!page || !(event.metaKey || event.ctrlKey)) {
      return;
    }
    const key = event.key.toLowerCase();
    if (key === "d" && !event.shiftKey) {
      event.preventDefault();
      void actions.duplicate(page);
    } else if (key === "p" && event.shiftKey) {
      event.preventDefault();
      setMoving(page);
    }
  };
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => shortcut.current(event);
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (store.status === "loading" || (store.status === "ready" && !listed && unlisted.page === undefined)) {
    return <p role="status" className="loading">正在读取</p>;
  }
  if (!page) {
    return (
      <div className="sheet">
        <h1>没有这一页</h1>
        <p className="note">
          <a href="#/library">回资料</a>
        </p>
      </div>
    );
  }

  return (
    <div className="sheet library-sheet">
      <Breadcrumb page={page} title={title.text} />
      <TitleDraft page={page} title={title} onKept={() => actions.setProblem("标题草稿已保留，下次打开此页时可恢复。")} />
      {actions.problem ? <p role="alert">{actions.problem}</p> : null}
      <div className="title-row">
        <PageIcon name={page.icon} />
        <PageBlockMenu
          label={pageLabel(title.text)}
          page={page}
          favorite={page.isFavorite}
          onRename={focusTitle}
          onFavorite={() => void actions.toggleFavorite(page)}
          onIcon={(icon) => void actions.changeIcon(page, icon)}
          onTrash={() => trash(page)}
          onDuplicate={() => void actions.duplicate(page)}
          onMove={() => setMoving(page)}
          onPreview={() => void changePreview(page.id)}
          onInserted={reload}
        />
        {slashAt !== null ? (
          <TemplateInsertMenu
            pageId={page.id}
            afterBlockId={slashAt}
            onClose={() => setSlashAt(null)}
            onResult={(result) => {
              setInsertStatus(result);
              setSlashAt(null);
              if (result.role === "status") {
                reload();
              }
            }}
          />
        ) : null}
        {insertStatus ? (
          <p className="page-menu-status" role={insertStatus.role}>
            {insertStatus.text}
          </p>
        ) : null}
        <input
          ref={inputRef}
          className="title-input"
          aria-label="页面标题"
          value={title.text}
          placeholder={pageLabel("")}
          onChange={(event) => title.edit(event.currentTarget.value)}
          onBlur={() => {
            void title.save();
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.preventDefault();
              event.currentTarget.blur();
            }
          }}
        />
        <HistoryButton
          pageId={page.id}
          beforeRestore={requireSaved}
          onRestored={async () => {
            await store.refresh();
            reload();
          }}
        />
      </div>
      {unlisted.isTemplate ? <p className="note template-note">这是模板，资料列表里不会出现</p> : null}
      <PageChildren parentId={page.id} actions={actions} onTrash={trash} onMove={setMoving} onPreview={(child) => void changePreview(child.id)} />
      <LinkedBlock hash={hash} />
      <PageSurface key={`${page.id}:${epoch}`} page={page} pages={pages} onTemplate={setSlashAt} />
      {previewId ? (
        <aside ref={previewPanel} className="side-preview" aria-label="侧边预览">
          <button type="button" className="ghost db-hit" onClick={() => void changePreview(null)}>
            关闭预览
          </button>
          {previewId === page.id ? (
            <p className="note">这一页已经打开</p>
          ) : (
            <PageEditor key={previewId} pageId={previewId} pages={pages} />
          )}
        </aside>
      ) : null}
      {moving ? (
        <PagePicker
          title="移动到"
          pages={pages
            .filter((item) => item.id !== moving.id && !isUnder(store.index, moving.id, item.id))
            .map((item) => ({ id: item.id, label: pageLabel(item.title) }))}
          onClose={() => setMoving(null)}
          onPick={(parentId) => {
            const target = moving;
            setMoving(null);
            void actions.move(target, parentId);
          }}
        />
      ) : null}
    </div>
  );
}
