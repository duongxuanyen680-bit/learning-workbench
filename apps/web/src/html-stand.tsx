import { useEffect, useMemo, useRef, useState } from "react";
import { EmptyState } from "./empty-state";

export type HtmlBlockReason =
  | "external-network"
  | "unauthorized-sibling"
  | "disallowed-extension"
  | "path-escape"
  | "method-not-allowed";

export interface HtmlBlockedEvent {
  target: string;
  reason: HtmlBlockReason;
  status: number | null;
  at: string;
}

export interface HtmlBlockedSummary {
  total: number;
  counts: Record<HtmlBlockReason, number>;
  recent: HtmlBlockedEvent[];
}

export interface HtmlStandEntry {
  id: string;
  kind: "file" | "directory";
  path: string;
  title: string;
  group: string;
  favorite: boolean;
  authMode: "file-only" | "companion-assets" | "directory";
  allowedFiles: string[];
  assetsDir: string | null;
  allowDataAssets: boolean;
  allowForms: boolean;
  legacyAuthPending: boolean;
  files: string[];
  missing: boolean;
  blocked?: HtmlBlockedSummary;
}

interface RegistryResponse {
  entries: HtmlStandEntry[];
  error: string | null;
}

interface EntryResponse {
  entry: HtmlStandEntry;
}

const BLOCK_REASON_LABELS: Record<HtmlBlockReason, string> = {
  "external-network": "外网或 CDN 请求",
  "unauthorized-sibling": "同目录未授权文件",
  "disallowed-extension": "受限后缀资源",
  "path-escape": "越界路径请求",
  "method-not-allowed": "不支持的请求方法",
};

const BLOCK_REASON_ADVICE: Record<HtmlBlockReason, string> = {
  "external-network": "建议将外链脚本、字体或图片下载到本地后，通过“授权附加文件”或“登记目录”离线加载。",
  "unauthorized-sibling": "若页面确实需要同目录的脚本、样式或图片，请点击“授权附加文件”或“授权资源目录”。",
  "disallowed-extension": "若需要读取本地 JSON 或 CSV 数据，请在授权设置中开启“允许 JSON/CSV”或单独授权该文件。",
  "path-escape": "展台禁止访问授权目录之外的路径或符号链接。",
  "method-not-allowed": "展台仅支持本地只读 GET 或 HEAD 请求。",
};

function encodePathSegments(relPath: string): string {
  return relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function iframeUrlFor(entryId: string, relPath: string): string {
  return `local-html://${entryId}/${encodePathSegments(relPath)}`;
}

function authBadgeLabel(entry: HtmlStandEntry): string {
  if (entry.kind === "directory") return "目录";
  if (entry.legacyAuthPending) return "待确认授权";
  return entry.authMode === "companion-assets" ? "已授权附加资源" : "仅单文件";
}

function dedupePaths(paths: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of paths) {
    const key = item.trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(key);
  }
  return out;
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
  const [relocateTarget, setRelocateTarget] = useState<{ entryId: string; oldPath: string; newPath: string } | null>(null);
  const [blockedById, setBlockedById] = useState<Record<string, HtmlBlockedSummary>>({});
  const blockedTimerRef = useRef<number | null>(null);

  function mergeBlocked(entryId: string, summary: HtmlBlockedSummary | undefined): void {
    if (!summary) return;
    setBlockedById((prev) => ({ ...prev, [entryId]: summary }));
  }

  async function refreshBlocked(entryId: string): Promise<void> {
    try {
      const response = await fetch(`/api/desktop/html-registry/entries/${encodeURIComponent(entryId)}/blocked`);
      if (!response.ok) return;
      const summary = (await response.json()) as HtmlBlockedSummary;
      mergeBlocked(entryId, summary);
    } catch {
      // ignore transient telemetry fetch error
    }
  }

  async function clearBlocked(entryId: string): Promise<void> {
    try {
      const response = await fetch(`/api/desktop/html-registry/entries/${encodeURIComponent(entryId)}/blocked/clear`, {
        method: "POST",
      });
      if (!response.ok) return;
      const data = (await response.json()) as { blocked: HtmlBlockedSummary };
      mergeBlocked(entryId, data.blocked);
    } catch {
      // ignore
    }
  }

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
      setBlockedById((prev) => {
        const next = { ...prev };
        for (const item of data.entries) {
          if (item.blocked) next[item.id] = item.blocked;
        }
        return next;
      });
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
    return () => {
      if (blockedTimerRef.current !== null) {
        window.clearTimeout(blockedTimerRef.current);
      }
    };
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
    setRelocateTarget((current) => (current && current.entryId === selected?.id ? current : null));
  }, [selected?.id, selected?.group]);

  useEffect(() => {
    if (!selected || selected.missing) {
      return;
    }
    const id = selected.id;
    const timer = window.setInterval(() => {
      void refreshBlocked(id);
    }, 1500);
    return () => window.clearInterval(timer);
  }, [selected?.id, selected?.missing]);

  const activeFile = useMemo(() => {
    if (!selected || selected.missing || selected.files.length === 0) {
      return null;
    }
    if (selectedFile !== null && selected.files.includes(selectedFile)) {
      return selectedFile;
    }
    return selected.files[0] ?? null;
  }, [selected, selectedFile]);

  const activeBlocked = selected ? (blockedById[selected.id] ?? selected.blocked ?? null) : null;

  function applyUpdatedEntry(entry: HtmlStandEntry): void {
    setEntries((prev) => prev.map((item) => (item.id === entry.id ? entry : item)));
    mergeBlocked(entry.id, entry.blocked);
    setSelectedFile((current) => {
      if (current !== null && entry.files.includes(current)) {
        return current;
      }
      return entry.files[0] ?? null;
    });
  }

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
    applyUpdatedEntry(data.entry);
  }

  async function patchAuthorization(patch: {
    mode?: "file-only" | "companion-assets";
    allowedFiles?: string[];
    assetsDir?: string | null;
    allowDataAssets?: boolean;
    allowForms?: boolean;
    confirmLegacy?: boolean;
  }): Promise<void> {
    if (!selected) return;
    setError(null);
    const response = await fetch(
      `/api/desktop/html-registry/entries/${encodeURIComponent(selected.id)}/authorization`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(patch),
      },
    );
    if (!response.ok) {
      setError(await readErrorMessage(response, "更新授权失败"));
      return;
    }
    const data = (await response.json()) as EntryResponse;
    applyUpdatedEntry(data.entry);
    setReloadNonce((n) => n + 1);
  }

  async function grantAssetFiles(): Promise<void> {
    if (!bridge || !selected || selected.kind !== "file") return;
    const picked = await bridge.pickHtmlAssetFiles();
    if (picked.status !== "picked" || picked.paths.length === 0) return;
    await patchAuthorization({
      mode: "companion-assets",
      allowedFiles: dedupePaths([...selected.allowedFiles, ...picked.paths]),
    });
  }

  async function grantAssetsDir(): Promise<void> {
    if (!bridge || !selected || selected.kind !== "file") return;
    const picked = await bridge.pickHtmlDirectory();
    if (picked.status !== "picked") return;
    await patchAuthorization({ mode: "companion-assets", assetsDir: picked.path });
  }

  async function startRelocate(): Promise<void> {
    if (!bridge || !selected) return;
    setError(null);
    const picked = selected.kind === "file" ? await bridge.pickHtmlFile() : await bridge.pickHtmlDirectory();
    if (picked.status !== "picked") return;
    setRelocateTarget({ entryId: selected.id, oldPath: selected.path, newPath: picked.path });
  }

  async function confirmRelocate(): Promise<void> {
    if (!selected || !relocateTarget || relocateTarget.entryId !== selected.id) return;
    setError(null);
    const response = await fetch(
      `/api/desktop/html-registry/entries/${encodeURIComponent(selected.id)}/relocate`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ path: relocateTarget.newPath, trustConfirmed: true }),
      },
    );
    if (!response.ok) {
      setError(await readErrorMessage(response, "重定位失败"));
      return;
    }
    const data = (await response.json()) as EntryResponse;
    setRelocateTarget(null);
    applyUpdatedEntry(data.entry);
    setReloadNonce((n) => n + 1);
  }

  async function reloadFrame(): Promise<void> {
    if (selected) {
      await clearBlocked(selected.id);
    }
    setReloadNonce((n) => n + 1);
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

  function handleFrameLoad(entryId: string): void {
    void refreshBlocked(entryId);
    if (blockedTimerRef.current !== null) {
      window.clearTimeout(blockedTimerRef.current);
    }
    blockedTimerRef.current = window.setTimeout(() => {
      void refreshBlocked(entryId);
    }, 450);
  }

  const sandboxValue = selected?.allowForms
    ? "allow-scripts allow-same-origin allow-downloads allow-forms"
    : "allow-scripts allow-same-origin allow-downloads";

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
          <p className="note">在本地隔离视图里打开已登记的 HTML 文件和目录，单文件默认仅授权该文件本身。</p>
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
            <p className="note loading" role="status">正在读取展台清单</p>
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
                        void refreshBlocked(entry.id);
                      }}
                    >
                      <span className="html-stand-item-title">{entry.title}</span>
                      <span className="html-stand-item-meta">
                        <span>{authBadgeLabel(entry)}</span>
                        {entry.group !== "" ? <span>{entry.group}</span> : null}
                        {entry.favorite ? <span className="html-stand-pin">已收藏</span> : null}
                        {entry.missing ? <span>失联</span> : null}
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
                  <span className="badge" data-html-auth-badge>{authBadgeLabel(selected)}</span>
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
                    onClick={() => void reloadFrame()}
                  >
                    刷新
                  </button>
                  <button
                    type="button"
                    className="ghost"
                    onClick={() => void startRelocate()}
                  >
                    重定位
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

              {selected.legacyAuthPending ? (
                <div className="html-stand-banner" data-html-legacy-banner role="status">
                  <p>
                    旧版单文件登记已自动收紧为“仅单文件”授权，同目录其他文件默认不可读。请确认此条目的授权范围。
                  </p>
                  <div className="html-stand-banner-actions">
                    <button
                      type="button"
                      className="ghost"
                      onClick={() => void patchAuthorization({ mode: "file-only", confirmLegacy: true })}
                    >
                      确认仅单文件
                    </button>
                    <button type="button" className="ghost" onClick={() => void grantAssetFiles()}>
                      授权附加文件
                    </button>
                    <button type="button" className="ghost" onClick={() => void grantAssetsDir()}>
                      授权资源目录
                    </button>
                  </div>
                </div>
              ) : null}

              <div className="html-stand-auth-bar" data-html-auth-bar>
                {selected.kind === "file" ? (
                  <>
                    <button type="button" className="ghost" onClick={() => void grantAssetFiles()}>
                      授权附加文件
                    </button>
                    <button type="button" className="ghost" onClick={() => void grantAssetsDir()}>
                      授权资源目录
                    </button>
                    {selected.allowedFiles.length > 0 || selected.assetsDir !== null ? (
                      <button
                        type="button"
                        className="ghost"
                        onClick={() => void patchAuthorization({ mode: "file-only" })}
                      >
                        收回附加授权
                      </button>
                    ) : null}
                    {selected.allowedFiles.length > 0 ? (
                      <span className="note ky-num">已授权 {selected.allowedFiles.length} 个附加文件</span>
                    ) : null}
                    {selected.assetsDir !== null ? (
                      <span className="note data-dir-path">已授权资源目录 {selected.assetsDir}</span>
                    ) : null}
                  </>
                ) : null}
                <label className="ky-check">
                  <input
                    type="checkbox"
                    checked={selected.allowDataAssets}
                    onChange={(event) => void patchAuthorization({ allowDataAssets: event.currentTarget.checked })}
                  />
                  允许 JSON/CSV
                </label>
                <label className="ky-check">
                  <input
                    type="checkbox"
                    checked={selected.allowForms}
                    onChange={(event) => void patchAuthorization({ allowForms: event.currentTarget.checked })}
                  />
                  允许表单
                </label>
              </div>

              {relocateTarget && relocateTarget.entryId === selected.id ? (
                <div className="html-stand-relocate-confirm" data-html-relocate-confirm role="status">
                  <p>重定位会保留当前条目标识、标题、分组和收藏，并重置单文件附加授权。请确认新路径内容可信。</p>
                  <p className="note data-dir-path">原路径 {relocateTarget.oldPath}</p>
                  <p className="note data-dir-path">新路径 {relocateTarget.newPath}</p>
                  <div className="html-stand-banner-actions">
                    <button type="button" className="ghost" onClick={() => void confirmRelocate()}>
                      确认重定位
                    </button>
                    <button type="button" className="ghost" onClick={() => setRelocateTarget(null)}>
                      取消
                    </button>
                  </div>
                </div>
              ) : null}

              {activeBlocked && activeBlocked.total > 0 ? (
                <div className="html-stand-banner" data-html-blocked-banner role="status">
                  <div className="html-stand-banner-head">
                    <strong className="ky-num">已拦截 {activeBlocked.total} 个资源请求</strong>
                    <button type="button" className="ghost" onClick={() => void refreshBlocked(selected.id)}>
                      刷新拦截记录
                    </button>
                  </div>
                  <ul className="html-stand-blocked-reasons">
                    {(Object.entries(activeBlocked.counts) as [HtmlBlockReason, number][])
                      .filter(([, count]) => count > 0)
                      .map(([reason, count]) => (
                        <li key={reason} className="ky-num">
                          <span>{BLOCK_REASON_LABELS[reason]} {count} 次。</span>
                          <span className="note">{BLOCK_REASON_ADVICE[reason]}</span>
                        </li>
                      ))}
                  </ul>
                  {activeBlocked.recent.length > 0 ? (
                    <details className="html-stand-blocked-details">
                      <summary>查看最近拦截明细</summary>
                      <ul>
                        {activeBlocked.recent.slice(0, 12).map((event, idx) => (
                          <li key={`${event.at}:${event.reason}:${idx}`}>
                            <span>{BLOCK_REASON_LABELS[event.reason]}</span>
                            <code className="data-dir-path">{event.target}</code>
                          </li>
                        ))}
                      </ul>
                    </details>
                  ) : null}
                </div>
              ) : null}

              {selected.missing ? (
                <div className="html-stand-empty html-stand-missing">
                  <p className="note">源文件或目录已不存在：{selected.path}</p>
                  <button type="button" className="ghost hit" onClick={() => void startRelocate()}>
                    重定位
                  </button>
                </div>
              ) : activeFile === null ? (
                <div className="html-stand-empty">
                  <p className="note">这个目录里还没有找到 .html 文件。</p>
                </div>
              ) : (
                <iframe
                  key={`${selected.id}:${activeFile}:${reloadNonce}:${sandboxValue}`}
                  className="html-stand-frame"
                  title={selected.title}
                  src={iframeUrlFor(selected.id, activeFile)}
                  sandbox={sandboxValue}
                  onLoad={() => handleFrameLoad(selected.id)}
                />
              )}
            </>
          )}
        </section>
      </div>
    </div>
  );
}
