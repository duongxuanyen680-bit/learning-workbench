import { REFUSALS, type LivePage, type PageDatabaseLink } from "@workbench/domain";
import { useState, useEffect, useRef, useMemo } from "react";
import { loadPageDatabaseLink, createDatabase } from "../api/databases";
import { loadPageBlocks } from "../api/blocks";
import { requireSaved, flushEditors, downloadDraft } from "../pages/editor-save";
import { usePageTitle } from "../pages/page-title";
import { ApiError } from "../api/http";
import { DatabaseTable } from "../database/database-table";
import { pageHref } from "../platform/nav";
import { PageEditor } from "../editor/editor";
import { usePages } from "../pages/page-store";
import { useLeave } from "../ui/motion";
import { ancestorPages, CYCLE, pageLabel, isUnder, type PageIndex } from "../pages/page-tree";
import { loadPage, updatePage, duplicatePage as copyPage, trashPage } from "../api/pages";
import { listTemplates } from "../api/templates";
import { restorePage } from "../api/trash";
import { desktopBridge } from "../platform/desktop";
import { PageIcon } from "../pages/page-icon";
import { PageBlockMenu, PagePicker } from "../editor/block-menu";
import { TemplateInsertMenu } from "../pages/template-menu";
import { HistoryButton } from "../pages/history";

function PageSurface({
  page,
  pages,
  onTemplate,
}: {
  page: LivePage;
  pages: LivePage[];
  onTemplate?: (blockId: string) => void;
}) {
  const [link, setLink] = useState<PageDatabaseLink | null | undefined>(undefined);
  const [blockCount, setBlockCount] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setLink(undefined);
    setBlockCount(null);
    setFailed(false);
    setProblem(null);
    Promise.all([loadPageDatabaseLink(page.id), loadPageBlocks(page.id)]).then(
      ([nextLink, blocks]) => {
        if (!alive) {
          return;
        }
        setLink(nextLink);
        setBlockCount(blocks.length);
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
  }, [page.id, attempt]);

  async function convert() {
    if (busy) {
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      await requireSaved();
      const created = await createDatabase(page.id, "page");
      setLink({ role: "host", id: created.id, pageId: created.pageId, placement: "page" });
    } catch (error) {
      setProblem(error instanceof ApiError && error.message === REFUSALS.pageNotEmpty ? "这一页已经有内容，不能变成数据库" : "没能变成数据库");
    } finally {
      setBusy(false);
    }
  }

  if (failed) {
    return (
      <p role="alert">
        没能读取这一页。
        <button type="button" className="ghost" onClick={() => setAttempt((value) => value + 1)}>
          重试
        </button>
      </p>
    );
  }
  if (link === undefined || blockCount === null) {
    return <p role="status" className="loading">正在读取</p>;
  }
  if (link?.role === "host") {
    return <DatabaseTable databaseId={link.id} variant="page" />;
  }
  if (link?.role === "row") {
    return (
      <>
        <p className="note">
          <a href={pageHref(link.hostPageId)}>返回表格</a>
        </p>
        <PageEditor pageId={page.id} pages={pages} onTemplate={onTemplate} />
      </>
    );
  }
  if (link?.role === "inline") {
    return <PageEditor pageId={page.id} pages={pages} onTemplate={onTemplate} />;
  }
  return (
    <>
      {problem ? <p role="alert">{problem}</p> : null}
      {blockCount === 0 ? (
        <p className="note">
          <button type="button" className="ghost" disabled={busy} onClick={() => void convert()}>
            变成数据库
          </button>
        </p>
      ) : null}
      <PageEditor pageId={page.id} pages={pages} onTemplate={onTemplate} />
    </>
  );
}

export function PageDetail({ id }: { id: string }) {
  const store = usePages();
  const listed = store.index.byId.get(id);
  const [lookup, setLookup] = useState<{ id: string; page: LivePage | null } | null>(null);
  const page = listed ?? (lookup?.id === id ? lookup.page : null);
  const [previewId, setPreviewId] = useState<string | null>(null);
  const [moving, setMoving] = useState<LivePage | null>(null);
  const [menuError, setMenuError] = useState<string | null>(null);
  const [epoch, setEpoch] = useState(0);
  const [templateNote, setTemplateNote] = useState(false);
  const previewPanel = useLeave<HTMLElement>(undefined, "panel");
  const [slashAt, setSlashAt] = useState<string | null>(null);
  const [insertStatus, setInsertStatus] = useState<{ role: "status" | "alert"; text: string } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const pageRef = useRef(page);
  pageRef.current = page;
  const title = usePageTitle(id, page, async (target, from, to) => {
    await store.rename(target.id, to);
    if (!listed) {
      setLookup({ id: target.id, page: { ...target, title: to } });
    }
    store.pushUndo({
      undo: () => store.rename(target.id, from),
      redo: () => store.rename(target.id, to),
    });
  });

  useEffect(() => {
    if (!insertStatus) {
      return;
    }
    const timer = window.setTimeout(() => setInsertStatus(null), 8000);
    return () => window.clearTimeout(timer);
  }, [insertStatus]);

  const ancestors = page ? ancestorPages(store.index, page.id) : [];
  const pages = useMemo(() => [...store.index.byId.values()], [store.index]);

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
      setTemplateNote(false);
      return;
    }
    let alive = true;
    listTemplates({ kind: "page" }).then(
      (items) => {
        if (alive) {
          setTemplateNote(items.some((item) => item.id === id));
        }
      },
      () => {
        if (alive) {
          setTemplateNote(false);
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [id, store.status, store.index]);

  useEffect(() => {
    if (page && store.takeTitleFocus(page.id)) {
      inputRef.current?.focus();
      inputRef.current?.select();
    }
  }, [page, store]);

  async function changePreview(next: string | null) {
    if (await flushEditors()) setPreviewId(next);
  }

  async function changeIcon(target: LivePage, icon: string | null) {
    const previous = target.icon;
    setMenuError(null);
    try {
      await updatePage(target.id, { icon });
      await store.refresh();
      store.pushUndo({
        undo: async () => {
          await updatePage(target.id, { icon: previous });
          await store.refresh();
        },
        redo: async () => {
          await updatePage(target.id, { icon });
          await store.refresh();
        },
      });
    } catch {
      setMenuError("没能保存图标");
    }
  }

  async function duplicatePage(source: LivePage) {
    setMenuError(null);
    if (!(await flushEditors())) return;
    try {
      const created = await copyPage(source.id);
      store.pushUndo({
        undo: async () => {
          await trashPage(created.id);
          await store.refresh();
        },
        redo: async () => {
          await restorePage(created.id);
          await store.refresh();
        },
      });
      await store.refresh();
    } catch {
      setMenuError("没能创建副本");
    }
  }

  async function trashOne(target: LivePage) {
    setMenuError(null);
    try {
      await store.undoable(
        async () => {
          await store.trash(target.id);
          setPreviewId((current) => (current === target.id ? null : current));
        },
        async () => {
          await restorePage(target.id);
          await store.refresh();
        },
      );
    } catch {
      setMenuError("没能移到垃圾箱");
    }
  }

  async function moveOne(target: LivePage, parentId: string) {
    const previous = target.parentId;
    let problem = "没能移动页面";
    setMenuError(null);
    try {
      await store.undoable(
        async () => {
          if ((await store.move(target.id, parentId, null)) === "cycle") {
            problem = CYCLE;
            throw new Error(CYCLE);
          }
        },
        async () => {
          await store.move(target.id, previous, null);
        },
      );
    } catch {
      setMenuError(problem);
    }
  }

  useEffect(() => {
    function onKey(event: KeyboardEvent) {
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, .bn-editor, [role=menu], [role=dialog]")) {
        return;
      }
      const mod = event.metaKey || event.ctrlKey;
      if (!mod) {
        return;
      }
      const key = event.key.toLowerCase();
      const current = pageRef.current;
      if (!current) {
        return;
      }
      if (key === "d" && !event.shiftKey) {
        event.preventDefault();
        void duplicatePage(current);
        return;
      }
      if (key === "p" && event.shiftKey) {
        event.preventDefault();
        setMoving(current);
      }
    }
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [previewId, store]);

  if (store.status === "loading" || (store.status === "ready" && !listed && lookup?.id !== id)) {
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
      <nav className="crumb" aria-label="面包屑">
        {desktopBridge() && window.history.state?.fromSkills ? (
          <button type="button" className="ghost hit" onClick={() => window.history.back()}>返回题库</button>
        ) : null}
        <a href="#/library">{desktopBridge() ? "我的笔记" : "资料"}</a>
        {ancestors.map((item) => (
          <span key={item.id}>
            <span aria-hidden="true">/</span>
            <a href={pageHref(item.id)}>{pageLabel(item.title)}</a>
          </span>
        ))}
        <span>
          <span aria-hidden="true">/</span>
          <span aria-current="page">{pageLabel(title.text)}</span>
        </span>
      </nav>
      {title.recovery ? (
        <div className="draft-actions">
          <span>标题草稿（{new Date(title.recovery.persistedAt).toLocaleString()}）{title.recovery.value}</span>
          {page.title === title.recovery.base && !title.dirty ? (
            <button className="ghost" type="button" onClick={title.restore}>恢复标题</button>
          ) : null}
          <button type="button" className="ghost" onClick={() => downloadDraft(id, title.recovery?.value)}>另存标题</button>
          <button type="button" className="ghost" onClick={() => void title.discardRecovery()}>丢弃标题草稿</button>
        </div>
      ) : null}
      {title.dirty ? <p className="note">标题未保存</p> : null}
      {title.failed ? (
        <p role="alert">
          没能保存标题
          <button type="button" className="ghost" onClick={() => void title.save()}>重试保存标题</button>
          <button type="button" className="ghost" onClick={() => downloadDraft(id, title.text)}>另存标题</button>
          {title.kept ? (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                if (title.setAside()) {
                  setMenuError("标题草稿已保留，下次打开此页时可恢复。");
                }
              }}
            >
              保留标题草稿并允许离开
            </button>
          ) : null}
        </p>
      ) : null}
      {menuError ? <p role="alert">{menuError}</p> : null}
      <div className="title-row">
        <PageIcon name={page.icon} />
        <PageBlockMenu
          label={pageLabel(title.text)}
          page={page}
          favorite={page.isFavorite}
          onRename={() => {
            inputRef.current?.focus();
            inputRef.current?.select();
          }}
          onFavorite={() => {
            void store.rememberFavorite(page.id, !page.isFavorite).catch(() => setMenuError("没能保存收藏"));
          }}
          onIcon={(icon) => {
            void changeIcon(page, icon);
          }}
          onTrash={() => {
            void trashOne(page);
          }}
          onDuplicate={() => {
            void duplicatePage(page);
          }}
          onMove={() => setMoving(page)}
          onPreview={() => void changePreview(page.id)}
          onInserted={() => setEpoch((value) => value + 1)}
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
                setEpoch((value) => value + 1);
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
            setEpoch((value) => value + 1);
          }}
        />
      </div>
      {templateNote ? <p className="note template-note">这是模板，资料列表里不会出现</p> : null}
      <PageChildren
        parent={page}
        index={store.index}
        onIcon={changeIcon}
        onTrash={trashOne}
        onDuplicate={duplicatePage}
        onMove={setMoving}
        onPreview={(next) => void changePreview(next)}
        onFavorite={(target) => {
          void store.rememberFavorite(target.id, !target.isFavorite).catch(() => setMenuError("没能保存收藏"));
        }}
        onRenameTitle={(target, title) => {
          const previous = target.title;
          void store.rename(target.id, title).then(() => {
            store.pushUndo({
              undo: async () => {
                await store.rename(target.id, previous);
              },
              redo: async () => {
                await store.rename(target.id, title);
              },
            });
          }).catch(() => setMenuError("没能保存标题"));
        }}
      />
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
            void moveOne(target, parentId);
          }}
        />
      ) : null}
    </div>
  );
}

function PageChildRow({
  child,
  onIcon,
  onTrash,
  onDuplicate,
  onMove,
  onPreview,
  onFavorite,
  onRenameTitle,
}: {
  child: LivePage;
  onIcon: (page: LivePage, icon: string | null) => void;
  onTrash: (page: LivePage) => void;
  onDuplicate: (page: LivePage) => void;
  onMove: (page: LivePage) => void;
  onPreview: (id: string) => void;
  onFavorite: (page: LivePage) => void;
  onRenameTitle: (page: LivePage, title: string) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [title, setTitle] = useState(child.title);
  const label = pageLabel(child.title);
  useEffect(() => {
    setTitle(child.title);
  }, [child.title]);
  return (
    <li className="page-child">
      <PageIcon name={child.icon} />
      <PageBlockMenu
        label={label}
        page={child}
        favorite={child.isFavorite}
        onRename={() => setRenaming(true)}
        onFavorite={() => onFavorite(child)}
        onIcon={(icon) => onIcon(child, icon)}
        onTrash={() => onTrash(child)}
        onDuplicate={() => onDuplicate(child)}
        onMove={() => onMove(child)}
        onPreview={() => onPreview(child.id)}
      />
      {renaming ? (
        <input
          className="tree-rename"
          aria-label="页面标题"
          value={title}
          autoFocus
          onChange={(event) => setTitle(event.currentTarget.value)}
          onBlur={() => {
            setRenaming(false);
            if (title !== child.title) {
              onRenameTitle(child, title);
            }
          }}
          onKeyDown={(event) => {
            if (event.key === "Enter") {
              event.currentTarget.blur();
            }
          }}
        />
      ) : (
        <a href={pageHref(child.id)}>{label}</a>
      )}
    </li>
  );
}

function PageChildren({
  parent,
  index,
  onIcon,
  onTrash,
  onDuplicate,
  onMove,
  onPreview,
  onFavorite,
  onRenameTitle,
}: {
  parent: LivePage;
  index: PageIndex;
  onIcon: (page: LivePage, icon: string | null) => void;
  onTrash: (page: LivePage) => void;
  onDuplicate: (page: LivePage) => void;
  onMove: (page: LivePage) => void;
  onPreview: (id: string) => void;
  onFavorite: (page: LivePage) => void;
  onRenameTitle: (page: LivePage, title: string) => void;
}) {
  const ids = index.childrenOf.get(parent.id) ?? [];
  if (ids.length === 0) {
    return null;
  }
  return (
    <ul className="page-children">
      {ids.map((childId) => {
        const child = index.byId.get(childId);
        if (!child) {
          return null;
        }
        return (
          <PageChildRow
            key={child.id}
            child={child}
            onIcon={onIcon}
            onTrash={onTrash}
            onDuplicate={onDuplicate}
            onMove={onMove}
            onPreview={onPreview}
            onFavorite={onFavorite}
            onRenameTitle={onRenameTitle}
          />
        );
      })}
    </ul>
  );
}
