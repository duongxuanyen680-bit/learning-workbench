// 笔记库列表和导入 Markdown。
import { useRef, useState, useLayoutEffect, useEffect } from "react";
import type { LivePage } from "@workbench/domain";
import { useCreate } from "../api/intents";
import { importPageMarkdown } from "../api/pages";
import { Modal } from "../ui/dialog";
import { pageHref, libraryPageId } from "../platform/nav";
import { usePages } from "../pages/page-store";
import { useThumb, useFlip } from "../ui/motion";
import { createTemplate } from "../api/templates";
import { TemplateMenu, usePageTemplates } from "../pages/template-menu";
import { exportWorkspace } from "../api/settings";
import { downloadBlob } from "../platform/download";
import { desktopBridge } from "../platform/desktop";
import { Icon } from "../ui/icon";
import { EmptyState } from "../ui/empty-state";
import { pageLabel, INDENT, editedLabel, type PageIndex } from "../pages/page-tree";
import { PageDetail } from "./page-detail";

function MarkdownImportDialog({ onClose }: { onClose: () => void }) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [paste, setPaste] = useState("");
  const { busy, create } = useCreate();
  const [failed, setFailed] = useState<string | null>(null);
  const [created, setCreated] = useState<LivePage | null>(null);
  const [source, setSource] = useState("");

  function submit() {
    if (created) {
      return;
    }
    return create(
      { id: "import-markdown", waiting: "正在导入，稍等一下", failed: "没能导入", report: setFailed },
      async (key) => {
        const picked = fileRef.current?.files?.[0];
        const text = picked ? await picked.text() : paste;
        const page = await importPageMarkdown(text, null, key);
        setSource(text);
        setCreated(page);
      },
    );
  }

  return (
    <Modal title="导入 Markdown" onClose={onClose}>
      {created ? (
        <>
          <p role="status">已建成新页面</p>
          <p className="note">{source}</p>
          <p>
            <a href={pageHref(created.id)}>打开页面</a>
          </p>
        </>
      ) : (
        <>
          <label className="db-field">
            Markdown 文件
            <input ref={fileRef} type="file" accept=".md,text/markdown,text/plain" />
          </label>
          <label className="db-field">
            粘贴 Markdown
            <textarea value={paste} onChange={(event) => setPaste(event.currentTarget.value)} />
          </label>
          {failed ? <p role="alert">{failed}</p> : null}
          <div className="dialog-actions">
            <button type="button" className="ghost hit" disabled={busy} onClick={() => void submit()}>
              导入
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}

function LibraryList() {
  const store = usePages();
  const [filter, setFilter] = useState<"all" | "favorites">("all");
  const [folded, setFolded] = useState<Set<string> | null>(null);
  const { busy, create } = useCreate();
  const [createAlert, setCreateAlert] = useState<string | null>(null);
  const [templateOpen, setTemplateOpen] = useState(false);
  const templates = usePageTemplates(templateOpen);
  const [templateAlert, setTemplateAlert] = useState<string | null>(null);
  const [importOpen, setImportOpen] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [exportProblem, setExportProblem] = useState<"too-large" | "failed" | null>(null);
  const templateRef = useRef<HTMLDivElement>(null);
  const pillsRef = useRef<HTMLDivElement>(null);
  useThumb(pillsRef, "[aria-pressed=true]");
  const rowsRef = useRef<HTMLTableSectionElement>(null);
  // 第一次读完会把有子页的行收起来，这一步和切换筛选都不是用户在挪行，不播位移。
  useFlip(rowsRef, folded === null ? "loading" : filter);
  const arrowRef = useRef<HTMLButtonElement>(null);
  const now = Date.now();

  useLayoutEffect(() => {
    if (folded !== null || store.status !== "ready") {
      return;
    }
    const next = new Set<string>();
    for (const page of store.pages) {
      if ((store.index.childrenOf.get(page.id) ?? []).length > 0) {
        next.add(page.id);
      }
    }
    setFolded(next);
  }, [folded, store.status, store.pages, store.index]);

  const foldedSet = folded ?? new Set<string>();
  const tableRows = filter === "favorites" ? store.favorites.map((page) => ({ page, depth: 0 })) : tableVisible(store.index, foldedSet);

  useEffect(() => {
    if (!templateOpen) {
      return;
    }
    function onPointer(event: PointerEvent) {
      if (!templateRef.current?.contains(event.target as Node)) {
        setTemplateOpen(false);
      }
    }
    document.addEventListener("pointerdown", onPointer);
    return () => document.removeEventListener("pointerdown", onPointer);
  }, [templateOpen]);

  function onCreate() {
    return create(
      { id: "new-page", waiting: "正在新建，稍等一下", failed: "没能新建页面", report: setCreateAlert },
      async () => {
        const created = await store.create(null, true);
        window.location.hash = pageHref(created.id);
      },
    );
  }

  function applyTemplate(templateId: string) {
    return create(
      { id: `apply:${templateId}`, waiting: "正在新建，稍等一下", failed: "没建成", report: setTemplateAlert },
      async (idempotencyKey) => {
        const created = await store.create(null, true, { templateId, idempotencyKey });
        setTemplateOpen(false);
        window.location.hash = pageHref(created.id);
      },
    );
  }

  function blankTemplate() {
    return create(
      { id: "blank-template", waiting: "正在新建，稍等一下", failed: "没能新建模板", report: setTemplateAlert },
      async (key) => {
        const created = await createTemplate({ kind: "page", title: "", databaseId: null }, key);
        setTemplateOpen(false);
        window.location.hash = pageHref(created.pageId);
      },
    );
  }

  async function onExport(includeFiles: boolean) {
    if (exporting) {
      return;
    }
    setExporting(true);
    if (includeFiles) {
      setExportProblem(null);
    }
    try {
      const archive = await exportWorkspace(includeFiles);
      if (archive !== "too-large") downloadBlob("workbench.zip", archive);
      setExportProblem(archive === "too-large" ? "too-large" : null);
    } catch {
      setExportProblem("failed");
    } finally {
      setExporting(false);
    }
  }

  return (
    <div className="sheet library-sheet">
      <div className="library-head">
        <h1>{desktopBridge() ? "我的笔记" : "资料"}</h1>
        <div className="library-create" ref={templateRef}>
          <button type="button" className="primary" disabled={busy} onClick={() => void onCreate()}>
            新建页面
          </button>
          <button
            ref={arrowRef}
            type="button"
            className="template-arrow"
            aria-label="从模板新建"
            aria-haspopup="menu"
            aria-expanded={templateOpen}
            disabled={busy}
            onClick={() => {
              setTemplateAlert(null);
              setTemplateOpen((value) => !value);
            }}
          >
            <span className="twist open">
              <Icon id="right" size={14} />
            </span>
          </button>
          {templateOpen ? (
            <TemplateMenu
              label="从模板新建"
              templates={templates}
              busy={busy}
              alert={templateAlert}
              onPick={(id) => void applyTemplate(id)}
              onBlank={() => void blankTemplate()}
              onClose={() => {
                setTemplateOpen(false);
                arrowRef.current?.focus();
              }}
            />
          ) : null}
        </div>
      </div>
      <button type="button" className="ghost hit" onClick={() => setImportOpen(true)}>
        导入 Markdown
      </button>
      <button type="button" className="ghost hit" disabled={exporting} onClick={() => void onExport(true)}>
        导出工作区
      </button>
      {exporting ? <p role="status">正在打包</p> : null}
      {exportProblem === "too-large" ? (
        <>
          <p role="alert">工作区太大，没能打包</p>
          <button type="button" className="ghost hit db-secondary" disabled={exporting} onClick={() => void onExport(false)}>
            只导出文字
          </button>
        </>
      ) : null}
      {exportProblem === "failed" ? <p role="alert">没能导出工作区</p> : null}
      {importOpen ? <MarkdownImportDialog onClose={() => setImportOpen(false)} /> : null}
      <div ref={pillsRef} className="pills seg" role="group" aria-label="筛选">
        <button type="button" aria-pressed={filter === "all"} onClick={() => setFilter("all")}>
          全部
        </button>
        <button type="button" aria-pressed={filter === "favorites"} onClick={() => setFilter("favorites")}>
          收藏
        </button>
      </div>
      {store.status === "loading" ? <p role="status" className="loading">正在读取</p> : null}
      {store.problem ? <p role="alert">{store.problem}</p> : null}
      {createAlert ? <p role="alert">{createAlert}</p> : null}
      {store.status === "ready" && tableRows.length === 0 ? (
        filter === "favorites" ? (
          <EmptyState icon="library" title="还没有收藏" detail="收藏常用笔记后，可以从这里快速打开。">
            <button className="ghost hit" type="button" onClick={() => setFilter("all")}>查看全部笔记</button>
          </EmptyState>
        ) : <EmptyState icon="library" title="还没有页面" detail="新建一页笔记，或导入已有的 Markdown 文件。" />
      ) : null}
      {store.status === "ready" && tableRows.length > 0 ? (
        <table className="pages">
          <thead>
            <tr>
              <th scope="col">页面名称</th>
              <th scope="col">上次编辑时间</th>
            </tr>
          </thead>
          <tbody ref={rowsRef}>
            {tableRows.map(({ page, depth }) => {
              const kids = store.index.childrenOf.get(page.id) ?? [];
              const open = kids.length > 0 && !foldedSet.has(page.id);
              const label = pageLabel(page.title);
              return (
                <tr
                  key={page.id}
                  data-flip={page.id}
                  onClick={(event) => {
                    const target = event.target;
                    if (target instanceof Element && target.closest("a, button")) {
                      return;
                    }
                    window.location.hash = pageHref(page.id);
                  }}
                >
                  <td>
                    <div className="name-cell" style={{ paddingLeft: depth * INDENT }}>
                    {filter === "all" && kids.length > 0 ? (
                      <button
                        type="button"
                        className={open ? "icon-btn twist open" : "icon-btn twist"}
                        aria-label={open ? `折叠${label}` : `展开${label}`}
                        onClick={() => {
                          setFolded((current) => {
                            const next = new Set(current ?? []);
                            if (next.has(page.id)) {
                              next.delete(page.id);
                            } else {
                              next.add(page.id);
                            }
                            return next;
                          });
                        }}
                      >
                        <Icon id="right" size={14} />
                      </button>
                    ) : (
                      <span className="twist-spacer" aria-hidden="true" />
                    )}
                    <a href={pageHref(page.id)}>
                      <Icon id="note" />
                      {label}
                    </a>
                    </div>
                  </td>
                  <td className="when">{editedLabel(page.updatedAt, now)}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
    </div>
  );
}

function tableVisible(index: PageIndex, folded: ReadonlySet<string>): { page: LivePage; depth: number }[] {
  const rows: { page: LivePage; depth: number }[] = [];
  const walk = (ids: readonly string[], depth: number) => {
    for (const id of ids) {
      const page = index.byId.get(id);
      if (!page) {
        continue;
      }
      rows.push({ page, depth });
      if (!folded.has(id)) {
        walk(index.childrenOf.get(id) ?? [], depth + 1);
      }
    }
  };
  walk(index.roots, 0);
  return rows;
}

export function LibraryPage({ hash }: { hash: string }) {
  const id = libraryPageId(hash);
  if (id) {
    return <PageDetail key={id} id={id} />;
  }
  return <LibraryList />;
}
