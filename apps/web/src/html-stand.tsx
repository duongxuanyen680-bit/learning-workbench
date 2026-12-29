import { EmptyState } from "./empty-state";
import { useEffect, useMemo, useState } from "react";

export interface HtmlStandEntry {
  id: string;
  kind: "file" | "directory";
  path: string;
  title: string;
  group: string;
  favorite: boolean;
  files: string[];
  missing: boolean;
}

interface RegistryResponse {
  entries: HtmlStandEntry[];
  error: string | null;
}

interface EntryResponse {
  entry: HtmlStandEntry;
}

function encodePathSegments(relPath: string): string {
  return relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function iframeUrlFor(entryId: string, relPath: string): string {
  return `local-html://${entryId}/${encodePathSegments(relPath)}`;
}

async function readErrorMessage(response: Response, fallback: string): Promise<string> {
  try {
    const body = (await response.json()) as { error?: { message?: string } };
    if (typeof body.error?.message === "string" && body.error.message.trim() !== "") {
      return body.error.message;
    }
  } catch {
    // ignore non-JSON body
  }
  return fallback;
}

export function HtmlStandPage() {
  const bridge = window.workbenchDesktop?.available === true ? window.workbenchDesktop : null;
  const [entries, setEntries] = useState<HtmlStandEntry[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [activeGroup, setActiveGroup] = useState<string>("");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [selectedFile, setSelectedFile] = useState<string | null>(null);
  const [groupDraft, setGroupDraft] = useState("");
  const [reloadNonce, setReloadNonce] = useState(0);
  const [fullscreen, setFullscreen] = useState(false);

  async function refreshList(preferredId?: string | null): Promise<void> {
    setLoading(true);
    try {
      const response = await fetch("/api/desktop/html-registry");
      if (!response.ok) {
        setError(await readErrorMessage(response, "没能读取展台清单"));
        return;
      }
      const data = (await response.json()) as RegistryResponse;
      setEntries(data.entries);
      setError(data.error);
      const nextId = preferredId !== undefined ? preferredId : selectedId;
      const matched = data.entries.find((item) => item.id === nextId) ?? data.entries[0] ?? null;
      setSelectedId(matched?.id ?? null);
      setSelectedFile((current) => {
        if (!matched) return null;
        if (current !== null && matched.files.includes(current)) {
          return current;
        }
        return matched.files[0] ?? null;
      });
    } catch {
      setError("没能读取展台清单");
    } finally {
      setLoading(false);
    }
  }

  useEffect(() => {
    void refreshList(null);
  }, []);

  useEffect(() => {
    if (!fullscreen) {
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !document.querySelector("dialog[open]")) {
        setFullscreen(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [fullscreen]);

  const groups = useMemo(() => {
    const set = new Set<string>();
    for (const entry of entries) {
      if (entry.group !== "") {
        set.add(entry.group);
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }, [entries]);

  const visibleEntries = useMemo(() => {
    const q = search.trim().toLowerCase();
    const filtered = entries.filter((entry) => {
      if (activeGroup !== "" && entry.group !== activeGroup) {
        return false;
      }
      if (q === "") {
        return true;
      }
      return (
        entry.title.toLowerCase().includes(q) ||
        entry.group.toLowerCase().includes(q) ||
        entry.path.toLowerCase().includes(q) ||
        entry.files.some((file) => file.toLowerCase().includes(q))
      );
    });
    return filtered.sort((a, b) => {
      if (a.favorite !== b.favorite) {
        return a.favorite ? -1 : 1;
      }
      return 0;
    });
  }, [entries, activeGroup, search]);

  const selected = useMemo(
    () => entries.find((entry) => entry.id === selectedId) ?? null,
    [entries, selectedId],
  );

  useEffect(() => {
    setGroupDraft(selected?.group ?? "");
  }, [selected?.id, selected?.group]);

  const activeFile = useMemo(() => {
    if (!selected || selected.missing || selected.files.length === 0) {
      return null;
    }
    if (selectedFile !== null && selected.files.includes(selectedFile)) {
      return selectedFile;
    }
    return selected.files[0] ?? null;
  }, [selected, selectedFile]);

  async function registerPath(kind: "file" | "directory"): Promise<void> {
    if (!bridge) return;
    setError(null);
    const picked = kind === "file" ? await bridge.pickHtmlFile() : await bridge.pickHtmlDirectory();
    if (picked.status !== "picked") {
      return;
    }
    const response = await fetch("/api/desktop/html-registry/entries", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ path: picked.path, kind }),
    });
    if (!response.ok) {
      setError(await readErrorMessage(response, "登记失败"));
      return;
    }
    const data = (await response.json()) as EntryResponse;
    await refreshList(data.entry.id);
    setSelectedFile(data.entry.files[0] ?? null);
  }

  async function patchSelected(patch: { group?: string; favorite?: boolean; title?: string }): Promise<void> {
    if (!selected) return;
    setError(null);
    const response = await fetch(`/api/desktop/html-registry/entries/${encodeURIComponent(selected.id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (!response.ok) {
      setError(await readErrorMessage(response, "更新失败"));
      return;
    }
    const data = (await response.json()) as EntryResponse;
    setEntries((prev) => prev.map((item) => (item.id === data.entry.id ? data.entry : item)));
  }

  async function removeSelected(): Promise<void> {
    if (!selected) return;
    setError(null);
    const targetId = selected.id;
    const response = await fetch(`/api/desktop/html-registry/entries/${encodeURIComponent(targetId)}`, {
      method: "DELETE",
    });
    if (!response.ok) {
      setError(await readErrorMessage(response, "移除失败"));
      return;
    }
    setFullscreen(false);
    await refreshList(null);
  }

  async function revealSelected(): Promise<void> {
    if (!bridge || !selected) return;
    setError(null);
    const result = await bridge.revealHtmlEntry(selected.id);
    if (result.status !== "revealed") {
      setError("未找到要定位的源文件");
    }
  }

  const registration = (
    <div className="html-stand-actions">
      <button type="button" className="primary hit" onClick={() => void registerPath("file")}>
        登记文件
      </button>
      <button type="button" className="ghost hit" onClick={() => void registerPath("directory")}>
        登记目录
      </button>
    </div>
  );

  if (!entries.length) {
    return (
      <div className="page html-stand" data-html-stand>
        <h1>展台</h1>
        {error ? <p role="alert">{error} <button type="button" className="ghost hit" onClick={() => void refreshList(null)}>重新读取</button></p> : null}
        {loading ? <p className="note" role="status">正在读取展台清单</p> : (
          <EmptyState icon="html" title="添加本地网页" detail="选择 HTML 文件或目录，在工作台内离线阅读。">
            {registration}
          </EmptyState>
        )}
      </div>
    );
  }

  return (
    <div className={fullscreen ? "page html-stand is-fullscreen" : "page html-stand"} data-html-stand>
      <div className="html-stand-head">
        <div>
          <h1>展台</h1>
          <p className="note">在本地隔离视图里打开已登记的 HTML 文件和目录。</p>
        </div>
        {registration}
      </div>

      {error ? <p role="alert" className="html-stand-alert">{error}</p> : null}

      <div className="html-stand-layout">
        <aside className="html-stand-sidebar" aria-label="已登记列表">
          <input
            type="search"
            className="html-stand-search"
            aria-label="搜索展台"
            placeholder="搜索标题、分组或路径"
            value={search}
            onChange={(event) => setSearch(event.currentTarget.value)}
          />

          {groups.length > 0 ? (
            <div className="html-stand-groups" role="group" aria-label="分组筛选">
              <button
                type="button"
                className={activeGroup === "" ? "html-stand-chip is-active" : "html-stand-chip"}
                onClick={() => setActiveGroup("")}
              >
                全部
              </button>
              {groups.map((group) => (
                <button
                  key={group}
                  type="button"
                  className={activeGroup === group ? "html-stand-chip is-active" : "html-stand-chip"}
                  onClick={() => setActiveGroup(group)}
                >
                  {group}
                </button>
              ))}
            </div>
          ) : null}

          {loading ? (
            <p className="note" role="status">正在读取展台清单</p>
          ) : visibleEntries.length === 0 ? (
            <p className="note">还没有匹配的 HTML 项目</p>
          ) : (
            <ul className="html-stand-list" data-html-entry-list>
              {visibleEntries.map((entry) => {
                const isSelected = entry.id === selected?.id;
                return (
                  <li key={entry.id} data-entry-id={entry.id} data-favorite={entry.favorite ? "true" : "false"}>
                    <button
                      type="button"
                      className={isSelected ? "html-stand-item is-selected" : "html-stand-item"}
                      aria-current={isSelected ? "true" : undefined}
                      onClick={() => {
                        setSelectedId(entry.id);
                        setSelectedFile(entry.files[0] ?? null);
                      }}
                    >
                      <span className="html-stand-item-title">{entry.title}</span>
                      <span className="html-stand-item-meta">
                        <span>{entry.kind === "directory" ? "目录" : "单文件"}</span>
                        {entry.group !== "" ? <span>{entry.group}</span> : null}
                        {entry.favorite ? <span className="html-stand-pin">已收藏</span> : null}
                      </span>
                    </button>
                    {isSelected && entry.kind === "directory" && entry.files.length > 0 ? (
                      <ul className="html-stand-subfiles" aria-label="目录内的 HTML 文件">
                        {entry.files.map((file) => (
                          <li key={file}>
                            <button
                              type="button"
                              className={activeFile === file ? "html-stand-subfile is-selected" : "html-stand-subfile"}
                              onClick={() => setSelectedFile(file)}
                            >
                              {file}
                            </button>
                          </li>
                        ))}
                      </ul>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </aside>

        <section className="html-stand-reader" aria-label="HTML 阅读区" data-fullscreen={fullscreen ? "true" : "false"}>
          {selected === null ? (
            <div className="html-stand-empty">
              <p className="note">登记一个本地 HTML 文件或目录后，就可以在这里直接阅读。</p>
            </div>
          ) : (
            <>
              <div className="html-stand-toolbar">
                <div className="html-stand-toolbar-info">
                  <strong className="html-stand-reader-title">{selected.title}</strong>
                  {activeFile ? <span className="note">{activeFile}</span> : null}
                </div>
                <div className="html-stand-toolbar-controls">
                  <label className="html-stand-group-field">
                    <span className="sr-only">分组</span>
                    <input
                      type="text"
                      aria-label="分组名称"
                      placeholder="分组"
                      value={groupDraft}
                      onChange={(event) => setGroupDraft(event.currentTarget.value)}
                    />
                  </label>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => void patchSelected({ group: groupDraft })}
                  >
                    保存分组
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    aria-pressed={selected.favorite}
                    onClick={() => void patchSelected({ favorite: !selected.favorite })}
                  >
                    {selected.favorite ? "取消收藏" : "收藏"}
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => setReloadNonce((n) => n + 1)}
                  >
                    刷新
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => void revealSelected()}
                  >
                    在文件管理器中定位
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    aria-pressed={fullscreen}
                    onClick={() => setFullscreen((value) => !value)}
                  >
                    {fullscreen ? "退出全屏" : "全屏"}
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => void removeSelected()}
                  >
                    移除登记
                  </button>
                </div>
              </div>

              {selected.missing ? (
                <div className="html-stand-empty">
                  <p className="note">源文件或目录已不存在：{selected.path}</p>
                </div>
              ) : activeFile === null ? (
                <div className="html-stand-empty">
                  <p className="note">这个目录里还没有找到 .html 文件。</p>
                </div>
              ) : (
                <iframe
                  key={`${selected.id}:${activeFile}:${reloadNonce}`}
                  className="html-stand-frame"
                  title={selected.title}
                  src={iframeUrlFor(selected.id, activeFile)}
                  sandbox="allow-scripts allow-same-origin allow-downloads"
                />
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
