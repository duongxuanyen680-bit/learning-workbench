import { flushEditors, hasPendingEdits } from "./editor-save";
import { APP_NAME } from "@workbench/domain";
import { Component, Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { ACCENT_PRESETS, paintAccent } from "./accent";
import { clearAccent, loadAccent, loadModules, saveAccent, setModuleEnabled, type ModuleView } from "./api";
import { BackupPanel } from "./backup";
import { FilesPage } from "./files";
import { HtmlStandPage } from "./html-stand";
import { DiagnosticPreview, RecoveryScreen, type DesktopStartupState, type RecoveryDesktopBridge } from "./recovery";
import { LibraryPage, PageProvider, RecentPages, SidebarPages, TrashPage } from "./materials";
import { KaoyanSettingsCard, KaoyanSkillsPage, KaoyanTodayPage, KaoyanTrendsPage, KaoyanWeaknessPage } from "./kaoyan-views";
import { hrefFor, libraryPageId, pageFromHash, pages, reviewSubjectFilter, type ShellPage } from "./nav";
import { GoalSettings, ReviewRows, SubjectLibrary } from "./subjects";
import { useDrawerSwipe, useLargeTitle, usePageMotion, useSidebarFold, useTrail } from "./chrome";
import { useSheet } from "./motion";
import { ParticleField } from "./particles";
import { SearchHost, openSearch } from "./search";

const ICONS: Record<string, string> = {
  home: "M3 11 12 3l9 8v10h-6v-7H9v7H3Z",
  today: "M12 8v4l3 2M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18",
  trend: "M4 16l5-5 3.5 3.5L20 7M15 7h5v5",
  weak: "M12 8v5M12 16.5v.5M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18",
  library: "M5 4.5h11.5A1.5 1.5 0 0 1 18 6v13.5H7A2 2 0 0 0 5 21.5Z",
  settings: "M4 7h16M4 12h16M4 17h16M8 7v.01M16 12v.01M11 17v.01",
  trash: "M5 7h14M9 7V5h6v2M8 7l1 13h6l1-13",
  files: "M4 7h6l2 2h8v9H4Z",
  subjects: "M12 4a8 8 0 1 0 0 16 8 8 0 0 0 0-16M8 12h8",
  html: "M4 5h16v14H4Z M8 9l-2 3 2 3 M16 9l2 3-2 3 M13 8l-2 8",
  skills: "M5 4h14v16H5ZM9 9h6M9 13h6M9 17h3",
  sidebar: "M5 5h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V7a2 2 0 0 1 2-2ZM9.5 5v14",
  back: "M14.5 5.5 8 12l6.5 6.5",
  forward: "M9.5 5.5 16 12l-6.5 6.5",
  search: "M11 18a7 7 0 1 0 0-14 7 7 0 0 0 0 14ZM16 16l4.5 4.5",
};

const DEMO_CARDS = [
  { title: "待整理的笔记", note: "先记下，再归类" },
  { title: "本周要看的材料", note: "还没开始" },
  { title: "想搞懂的一处", note: "先标出来" },
  { title: "稍后回看", note: "先放在这里" },
] as const;

function showDemoCards(): boolean {
  return new URLSearchParams(window.location.search).get("demo") === "1";
}

function Icon({ id, size = 16 }: { id: string; size?: number }) {
  const d = ICONS[id];
  if (!d) {
    return null;
  }
  return (
    <svg className="icon" viewBox="0 0 24 24" width={size} height={size} aria-hidden="true">
      <path d={d} />
    </svg>
  );
}

class PageBoundary extends Component<{ children: ReactNode; label?: string }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return <p role="alert">{this.props.label ?? "这一页出错了"}</p>;
    }
    return this.props.children;
  }
}

function linkCurrent(item: ShellPage, page: ShellPage | null, hash: string): boolean {
  if (page === null || item.id !== page.id) {
    return false;
  }
  if (item.id === "library") {
    return libraryPageId(hash) === null;
  }
  return true;
}

function useHash(): string {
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
      if (hasPendingEdits() && window.workbenchDesktop?.available) {
        event.preventDefault();
        event.returnValue = true;
      }
    };
    const unsubscribe = window.workbenchDesktop?.onSaveRequest?.(async () => {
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

function useNarrow(): boolean {
  const query = "(max-width: 560px)";
  const [narrow, setNarrow] = useState(() => window.matchMedia(query).matches);
  useEffect(() => {
    const media = window.matchMedia(query);
    const onChange = () => setNarrow(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    window.addEventListener("resize", onChange);
    return () => {
      media.removeEventListener("change", onChange);
      window.removeEventListener("resize", onChange);
    };
  }, []);
  return narrow;
}

function FaultPage(): ReactNode {
  throw new Error("shell fault");
}

function MissingPage() {
  return (
    <>
      <h1>没有这一页</h1>
      <p className="note">
        <a href="#/">回首页</a>
      </p>
    </>
  );
}

function EmptyView({ page }: { page: ShellPage }) {
  return (
    <div className="sheet">
      <h1>{page.label}</h1>
      <div className="board">
        <section className="card">
          <p>这里还没有内容</p>
        </section>
      </div>
    </div>
  );
}

function Board({ label }: { label: string }) {
  const demo = showDemoCards();
  const [modules, setModules] = useState<ModuleView[] | null>(null);
  const [failed, setFailed] = useState(false);

  useEffect(() => {
    let alive = true;
    loadModules().then(
      (rows) => {
        if (alive) setModules(rows);
      },
      () => {
        if (alive) setFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  const enabled = modules?.some((item) => item.enabled) ?? false;

  return (
    <div className="sheet">
      <h1>{label}</h1>
      <div className="board">
        {demo
          ? DEMO_CARDS.map((card) => (
              <article className="card" key={card.title}>
                <p className="badge">示例</p>
                <h2>{card.title}</h2>
                <p className="note">{card.note}</p>
              </article>
            ))
          : null}
        {!demo && modules === null && !failed ? <p role="status" className="loading">正在读取</p> : null}
        {!demo && failed ? <p role="alert">没能读取模块</p> : null}
        {!demo && modules !== null && !enabled ? (
          <section className="card">
            <p>暂无记录</p>
            <a className="primary" href="#/settings">去设置开启模块</a>
          </section>
        ) : null}
        {!demo && modules !== null && enabled ? <RecentPages empty={<section className="card"><p>暂无记录</p></section>} /> : null}
      </div>
    </div>
  );
}

type DesktopPickResult =
  | { status: "switched"; dataDir: string }
  | { status: "cancelled" }
  | { status: "rejected"; message: string };

interface DesktopDataDirState {
  dataDir: string;
  configured: boolean;
}

type DesktopPickHtmlResult =
  | { status: "picked"; path: string }
  | { status: "cancelled" };

type DesktopPickHtmlFilesResult =
  | { status: "picked"; paths: string[] }
  | { status: "cancelled" };

type DesktopRevealHtmlResult =
  | { status: "revealed"; path: string }
  | { status: "not-found" };

interface DesktopBridge extends RecoveryDesktopBridge {
  available: true;
  readDiagnostics(): Promise<string[]>;
  onSaveRequest(save: () => Promise<boolean>, resume: () => void): () => void;
  onMirrorChange(callback: () => void): () => void;
  getDataDir(): Promise<DesktopDataDirState>;
  confirmDefaultDataDir(): Promise<DesktopDataDirState>;
  pickDataDir(options?: { migrate?: boolean }): Promise<DesktopPickResult>;
  pickHtmlFile(): Promise<DesktopPickHtmlResult>;
  pickHtmlAssetFiles(): Promise<DesktopPickHtmlFilesResult>;
  pickHtmlDirectory(): Promise<DesktopPickHtmlResult>;
  revealHtmlEntry(id: string): Promise<DesktopRevealHtmlResult>;
}

declare global {
  interface Window {
    workbenchDesktop?: DesktopBridge;
  }
}

function desktopBridge(): DesktopBridge | null {
  const bridge = window.workbenchDesktop;
  return bridge?.available === true ? bridge : null;
}

function DataDirFirstLaunch() {
  const bridge = desktopBridge();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const ref = useRef<HTMLDialogElement>(null);
  const sheet = useSheet(ref);

  useEffect(() => {
    if (!bridge) {
      return;
    }
    let alive = true;
    bridge.getDataDir().then(
      (state) => {
        if (alive && !state.configured) {
          setPending(true);
        }
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [bridge]);

  useEffect(() => {
    if (pending) {
      ref.current?.showModal();
    }
  }, [pending]);

  if (!bridge || !pending) {
    return null;
  }

  async function useDefault() {
    if (!bridge) return;
    setFailed(null);
    try {
      await bridge.confirmDefaultDataDir();
      setPending(false);
    } catch {
      setFailed("没能保存数据目录");
    }
  }

  async function pick() {
    if (!bridge) return;
    setFailed(null);
    try {
      const result = await bridge.pickDataDir();
      if (result.status === "switched") {
        setPending(false);
      } else if (result.status === "rejected") {
        setFailed(result.message);
      }
    } catch {
      setFailed("没能更换数据目录");
    }
  }

  return (
    <dialog
      ref={sheet}
      className="db-dialog data-dir-dialog"
      aria-labelledby="data-dir-first-title"
      onCancel={(event) => event.preventDefault()}
    >
      <h2 id="data-dir-first-title">选择数据目录</h2>
      <p className="note">笔记、数据库和文件会保存在这个目录里。之后可以在设置里更换。</p>
      {failed ? <p role="alert">{failed}</p> : null}
      <div className="dialog-actions">
        <button type="button" className="ghost hit" onClick={() => void pick()}>
          选择其他目录
        </button>
        <button type="button" className="primary hit" onClick={() => void useDefault()}>
          使用默认目录
        </button>
      </div>
    </dialog>
  );
}

interface WorkspaceMirrorConflict {
  relativePath: string;
  reason: "unmanaged-existing" | "externally-modified" | "path-type-conflict";
  action: "preserved";
  detail: string;
}

interface WorkspaceMirrorStatus {
  mirrorDirName: string;
  rootPath: string;
  lastSyncedAt: string | null;
  lastError: string | null;
  bodyPending: boolean;
  conflicts: WorkspaceMirrorConflict[];
  legacyDetected: boolean;
  legacyPreview: { relativePath: string; status: "same" | "different" | "extra" }[];
  writtenCount: number;
  skippedCount: number;
  removedCount: number;
}

interface WorkspaceStatusResponse {
  dataDir: string;
  configured: boolean;
  workspaceId: string;
  directoryOwnership: string;
  mirror: WorkspaceMirrorStatus | null;
}

function MirrorNotice({ bridge }: { bridge: DesktopBridge }) {
  const [message, setMessage] = useState("");
  useEffect(() => {
    let sequence = 0;
    async function refresh() {
      const ticket = ++sequence;
      try {
        const response = await fetch("/api/desktop/workspace/status");
        if (!response.ok) return;
        const { mirror } = await response.json() as WorkspaceStatusResponse;
        if (ticket !== sequence) return;
        setMessage(mirror?.bodyPending ? "正文已保存，镜像待更新。" :
          mirror?.lastError || mirror?.conflicts.length ? "镜像待更新。" : "");
      } catch {
        // 无法读取状态时保留上一条提醒。
      }
    }
    const unsubscribe = bridge.onMirrorChange(refresh);
    void refresh();
    return () => { sequence++; unsubscribe(); };
  }, [bridge]);
  return message ? (
    <p role="alert" data-mirror-pending>
      {message}<a href="#/settings">在设置中检查镜像</a>
    </p>
  ) : null;
}

function Diagnostics({ bridge }: { bridge: DesktopBridge }) {
  const [lines, setLines] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  async function preview() {
    setFailed(false);
    setLoading(true);
    try {
      setLines(await bridge.readDiagnostics());
    } catch {
      setFailed(true);
      setLines(null);
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="card stack" data-diagnostics>
      <h2>诊断日志</h2>
      <p className="note">最近 40 条本地记录，仅包含时间、版本、操作编号、处理阶段、状态和错误码。</p>
      <div className="ky-settings-actions">
        <button className="ghost hit" type="button" disabled={loading} onClick={() => void preview()}>
          {loading ? "正在读取" : lines ? "刷新日志" : "预览日志"}
        </button>
        {lines ? <button className="ghost hit" type="button" onClick={() => setLines(null)}>收起</button> : null}
      </div>
      {failed ? <p role="alert">无法读取日志，请检查磁盘后重试。</p> : null}
      {lines ? <DiagnosticPreview lines={lines} /> : null}
    </div>
  );
}

function DataDirSettings() {
  const bridge = desktopBridge();
  const [dataDir, setDataDir] = useState<string | null>(null);
  const [workspaceStatus, setWorkspaceStatus] = useState<WorkspaceStatusResponse | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function loadWorkspaceStatus(aliveRef?: { current: boolean }): Promise<void> {
    try {
      const response = await fetch("/api/desktop/workspace/status");
      if (!response.ok) return;
      const body = (await response.json()) as WorkspaceStatusResponse;
      if (!aliveRef || aliveRef.current) {
        setWorkspaceStatus(body);
      }
    } catch {
      // ignore transient status fetch error in settings card
    }
  }

  useEffect(() => {
    if (!bridge) {
      return;
    }
    const aliveRef = { current: true };
    bridge.getDataDir().then(
      (state) => {
        if (aliveRef.current) setDataDir(state.dataDir);
      },
      () => {
        if (aliveRef.current) setFailed("没能读取数据目录");
      },
    );
    const unsubscribe = bridge.onMirrorChange(() => { void loadWorkspaceStatus(aliveRef); });
    void loadWorkspaceStatus(aliveRef);
    return () => {
      unsubscribe();
      aliveRef.current = false;
    };
  }, [bridge]);

  if (!bridge) {
    return null;
  }

  async function change(migrate: boolean) {
    if (!bridge || busy) return;
    setFailed(null);
    setNotice(null);
    setBusy(true);
    try {
      const result = migrate ? await bridge.pickDataDir({ migrate: true }) : await bridge.pickDataDir();
      if (result.status === "switched") {
        setDataDir(result.dataDir);
        void loadWorkspaceStatus();
      } else if (result.status === "rejected") {
        setFailed(result.message);
      }
    } catch {
      setFailed(migrate ? "没能迁移数据目录" : "没能更换数据目录");
    } finally {
      setBusy(false);
    }
  }

  async function rebuildMirror() {
    if (busy) return;
    setFailed(null);
    setNotice(null);
    setBusy(true);
    try {
      const response = await fetch("/api/desktop/workspace/mirror/rebuild", { method: "POST" });
      if (!response.ok) {
        setFailed("没能重建镜像");
        return;
      }
      const body = (await response.json()) as { mirror: WorkspaceMirrorStatus | null };
      setWorkspaceStatus((current) => current ? { ...current, mirror: body.mirror } : current);
      if (!body.mirror || body.mirror.lastError || body.mirror.conflicts.length) {
        setFailed("镜像仍待更新。请检查目录或被保留的文件后重试。");
      } else {
        setNotice("已完成镜像检查与更新。");
      }
    } catch {
      setFailed("没能重建镜像");
    } finally {
      setBusy(false);
    }
  }

  async function switchMirrorDir() {
    if (busy) return;
    setFailed(null);
    setNotice(null);
    setBusy(true);
    try {
      const response = await fetch("/api/desktop/workspace/mirror/alternate", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ mirrorDirName: "mirror-workbench" }),
      });
      if (!response.ok) {
        setFailed("没能另建镜像目录");
        return;
      }
      const body = (await response.json()) as { mirror: WorkspaceMirrorStatus | null };
      setWorkspaceStatus((current) => current ? { ...current, mirror: body.mirror } : current);
      if (!body.mirror || body.mirror.lastError || body.mirror.conflicts.length) {
        setFailed("已切换目录，镜像仍待更新。请检查新目录后重试。");
      } else {
        setNotice("已切换到新的镜像目录 mirror-workbench，原有目录内容已保留。");
      }
    } catch {
      setFailed("没能另建镜像目录");
    } finally {
      setBusy(false);
    }
  }

  const mirror = workspaceStatus?.mirror ?? null;
  const hasMirrorIssues = Boolean(mirror && (mirror.conflicts.length > 0 || mirror.legacyDetected || mirror.lastError));

  return (
    <div className="card data-dir" data-desktop-data-dir>
      <h2>数据目录</h2>
      {dataDir !== null ? <p className="data-dir-path">{dataDir}</p> : null}
      {workspaceStatus ? (
        <p className="note ky-num" data-workspace-id={workspaceStatus.workspaceId}>
          工作区标识 {workspaceStatus.workspaceId}
        </p>
      ) : null}
      {mirror ? (
        <p className="note">
          当前镜像目录 {mirror.mirrorDirName}
        </p>
      ) : null}
      {hasMirrorIssues && mirror ? (
        <div className="mirror-conflicts" data-mirror-conflicts role="status">
          <p className="note">
            {mirror.lastError
              ? `镜像状态异常：${mirror.lastError}`
              : `检测到 ${mirror.conflicts.length} 处未托管或外部改动项，原文件已保留。`}
          </p>
          {mirror.legacyDetected ? (
            <p className="note">发现已有镜像目录缺少清单记录，未改动现有陌生文件。可另建纯净镜像目录。</p>
          ) : null}
          {mirror.conflicts.length > 0 ? (
            <ul className="recovery-list">
              {mirror.conflicts.slice(0, 10).map((item) => (
                <li key={`${item.reason}:${item.relativePath}`}>
                  {item.relativePath}（{item.detail}）
                </li>
              ))}
            </ul>
          ) : null}
          {mirror.conflicts.length > 10 ? (
            <p className="note">其余 {mirror.conflicts.length - 10} 项已同样保留。</p>
          ) : null}
        </div>
      ) : null}
      {notice ? <p role="status" className="note">{notice}</p> : null}
      {failed ? <p role="alert">{failed}</p> : null}
      <div className="ky-settings-actions">
        <button type="button" className="ghost hit" disabled={busy} onClick={() => void change(false)}>
          更换目录
        </button>
        <button type="button" className="ghost hit" disabled={busy} onClick={() => void change(true)}>
          迁移并更换目录
        </button>
        <button type="button" className="ghost hit" disabled={busy} onClick={() => void rebuildMirror()}>
          重建镜像
        </button>
        {hasMirrorIssues && mirror?.mirrorDirName !== "mirror-workbench" ? (
          <button type="button" className="ghost hit" disabled={busy} onClick={() => void switchMirrorDir()}>
            另建镜像目录
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Settings({
  label,
  accent,
  accentReady,
  accentFailed,
  onAccent,
}: {
  label: string;
  accent: string | null;
  accentReady: boolean;
  accentFailed: boolean;
  onAccent: (hex: string | null) => Promise<void>;
}) {
  const [modules, setModules] = useState<ModuleView[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [accentSaveFailed, setAccentSaveFailed] = useState(false);
  const wanted = useRef(new Map<string, boolean>());
  const stored = useRef(new Map<string, boolean>());
  const toggleTail = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    let alive = true;
    loadModules().then(
      (rows) => {
        if (alive) setModules(rows);
      },
      () => {
        if (alive) setLoadFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  async function pick(hex: string | null) {
    setAccentSaveFailed(false);
    try {
      await onAccent(hex);
    } catch {
      setAccentSaveFailed(true);
    }
  }

  function paintModule(id: string, enabled: boolean) {
    setModules((current) => current?.map((item) => (item.id === id ? { ...item, enabled } : item)) ?? current);
  }

  // 开关先动，请求排队走。连点时只存最后一次，没存上就回到服务器认可的状态。
  function onToggle(mod: ModuleView, next: boolean) {
    setSaveFailed(false);
    if (!stored.current.has(mod.id)) {
      stored.current.set(mod.id, mod.enabled);
    }
    wanted.current.set(mod.id, next);
    paintModule(mod.id, next);
    toggleTail.current = toggleTail.current.then(async () => {
      const target = wanted.current.get(mod.id);
      if (target === undefined || target === stored.current.get(mod.id)) {
        return;
      }
      try {
        const enabled = await setModuleEnabled(mod.id, target);
        stored.current.set(mod.id, enabled);
        if (wanted.current.get(mod.id) === target) {
          paintModule(mod.id, enabled);
        }
      } catch {
        if (wanted.current.get(mod.id) === target) {
          const last = stored.current.get(mod.id) ?? !target;
          wanted.current.set(mod.id, last);
          paintModule(mod.id, last);
          setSaveFailed(true);
        }
      }
    });
  }

  return (
    <div className="sheet settings-sheet">
      <h1>{label}</h1>
      <div className="stack">
      {modules === null && !loadFailed ? <p role="status" className="loading">正在读取</p> : null}
      {loadFailed ? <p role="alert">没能读取模块</p> : null}
      {saveFailed ? <p role="alert">没能保存开关</p> : null}
      {accentFailed ? <p role="alert">没能读取重点色</p> : null}
      {accentSaveFailed ? <p role="alert">没能保存重点色</p> : null}
      {modules !== null && modules.length === 0 ? <p className="card">这里还没有内容</p> : null}
      {modules !== null && modules.length > 0 ? (
        <div className="settings">
          <ul>
            {modules.map((mod) => (
              <li key={mod.id}>
                <label className="switch">
                  <span>{mod.title}</span>
                  <input
                    type="checkbox"
                    checked={mod.enabled}
                    onChange={(event) => {
                      onToggle(mod, event.currentTarget.checked);
                    }}
                  />
                </label>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {accentReady && !accentFailed ? (
        <div className="card">
          <fieldset className="accent-picker">
          <legend>重点色</legend>
          {ACCENT_PRESETS.map((item) => (
            <label key={item.hex}>
              <input
                type="radio"
                name="accent"
                value={item.hex}
                checked={accent === item.hex}
                onChange={() => {
                  void pick(item.hex);
                }}
              />
              <span className="chip" style={{ backgroundColor: item.hex }} aria-hidden="true" />
              {item.name}
            </label>
          ))}
          <label>
            <input
              type="radio"
              name="accent"
              value="default"
              checked={accent === null}
              onChange={() => {
                void pick(null);
              }}
            />
            <span className="chip chip-default" aria-hidden="true" />
            恢复默认（黑白）
          </label>
          <label>
            自定义
            <input
              type="color"
              value={accent ?? "#000000"}
              onChange={(event) => {
                void pick(event.currentTarget.value);
              }}
            />
          </label>
          </fieldset>
        </div>
      ) : null}
      <GoalSettings />
      <DataDirSettings />
      {window.workbenchDesktop?.available ? (
        <div className="card" data-backup-settings>
          <h2>备份与恢复</h2>
          <BackupPanel bridge={window.workbenchDesktop} />
        </div>
      ) : null}
      {window.workbenchDesktop?.available ? <Diagnostics bridge={window.workbenchDesktop} /> : null}
      {desktopBridge() ? <KaoyanSettingsCard /> : null}
      </div>
    </div>
  );
}

function PageView({
  page,
  hash,
  accent,
  accentReady,
  accentFailed,
  onAccent,
}: {
  page: ShellPage | null;
  hash: string;
  accent: string | null;
  accentReady: boolean;
  accentFailed: boolean;
  onAccent: (hex: string | null) => Promise<void>;
}) {
  if (page === null) {
    return <MissingPage />;
  }
  if (page.kind === "board") {
    return <Board label={page.label} />;
  }
  if (page.kind === "library") {
    return <LibraryPage hash={hash} />;
  }
  if (page.kind === "trash") {
    return <TrashPage />;
  }
  if (page.kind === "files") {
    return <FilesPage hash={hash} />;
  }
  if (page.kind === "html") {
    return desktopBridge() ? <HtmlStandPage /> : <MissingPage />;
  }
  if (page.kind === "empty") {
    if (desktopBridge()) {
      if (page.id === "today") return <KaoyanTodayPage />;
      if (page.id === "trend") return <KaoyanTrendsPage />;
      if (page.id === "weak") return <KaoyanWeaknessPage />;
    }
    return <EmptyView page={page} />;
  }
  if (page.kind === "skills") {
    return desktopBridge() ? <KaoyanSkillsPage hash={hash} /> : <MissingPage />;
  }
  if (page.kind === "subjects") {
    return <SubjectLibrary />;
  }
  if (page.kind === "review") {
    return <ReviewRows filter={reviewSubjectFilter(hash)} />;
  }
  if (page.kind === "settings") {
    return (
      <Settings
        label={page.label}
        accent={accent}
        accentReady={accentReady}
        accentFailed={accentFailed}
        onAccent={onAccent}
      />
    );
  }
  if (page.kind === "fault") {
    return <FaultPage />;
  }
  return <MissingPage />;
}

export function App() {
  const hash = useHash();
  const bridge = desktopBridge();
  const isRecoveryRoute = hash.startsWith("#/recovery");
  const [startupState, setStartupState] = useState<DesktopStartupState | null>(null);

  useEffect(() => {
    if (!bridge) {
      return;
    }
    let alive = true;
    bridge.getStartupState().then(
      (state) => {
        if (alive && state !== null) {
          setStartupState(state);
        }
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [bridge]);

  if (bridge && startupState?.mode === "recovery") {
    return (
      <RecoveryScreen
        bridge={bridge}
        initialState={startupState}
        onRecovered={(readyState) => {
          setStartupState(readyState);
          if (window.location.hash.startsWith("#/recovery")) {
            window.location.hash = "#/";
          }
        }}
      />
    );
  }

  if (bridge && isRecoveryRoute && startupState === null) {
    return (
      <main className="recovery-page">
        <div className="sheet recovery-sheet">
          <p role="status" className="note">正在检查工作区状态</p>
        </div>
      </main>
    );
  }

  return <WorkbenchShell hash={hash} />;
}

function WorkbenchShell({ hash }: { hash: string }) {
  const page = pageFromHash(hash);
  const narrow = useNarrow();
  const [open, setOpen] = useState(false);
  const [accent, setAccent] = useState<string | null>(null);
  const [accentReady, setAccentReady] = useState(false);
  const [accentFailed, setAccentFailed] = useState(false);
  const menuRef = useRef<HTMLButtonElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const fold = useSidebarFold(viewRef);
  const trail = useTrail(hash);
  const largeTitle = useLargeTitle(hash);
  const folded = fold.folded && !narrow;
  usePageMotion(viewRef, hash);
  const desiredAccent = useRef<string | null | undefined>(undefined);
  const acknowledgedAccent = useRef<string | null>(null);
  const accentSaveTail = useRef<Promise<void>>(Promise.resolve());

  useEffect(() => {
    let alive = true;
    loadAccent().then(
      (value) => {
        if (alive && desiredAccent.current === undefined) {
          acknowledgedAccent.current = value;
          setAccent(value);
        }
      },
      () => {
        if (alive) {
          setAccentFailed(true);
        }
      },
    ).finally(() => {
      if (alive) {
        setAccentReady(true);
      }
    });
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (!accentReady || accentFailed) {
      return;
    }
    const apply = () => paintAccent(accent);
    apply();
    const media = window.matchMedia("(prefers-color-scheme: dark)");
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, [accent, accentReady, accentFailed]);

  async function persistLatestAccent(): Promise<void> {
    const hex = desiredAccent.current;
    if (hex === undefined || hex === acknowledgedAccent.current) {
      return;
    }
    try {
      const saved = hex === null ? await clearAccent() : await saveAccent(hex);
      acknowledgedAccent.current = saved;
      if (desiredAccent.current !== hex) {
        await persistLatestAccent();
        return;
      }
      setAccent(saved);
    } catch (error) {
      if (desiredAccent.current !== hex) {
        await persistLatestAccent();
        return;
      }
      desiredAccent.current = acknowledgedAccent.current;
      setAccent(acknowledgedAccent.current);
      throw error;
    }
  }

  function onAccent(hex: string | null): Promise<void> {
    desiredAccent.current = hex;
    setAccent(hex);
    const run = accentSaveTail.current.then(persistLatestAccent);
    accentSaveTail.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  useEffect(() => {
    document.title = page ? `${page.label} ${APP_NAME}` : APP_NAME;
  }, [page]);

  useEffect(() => {
    if (!narrow) {
      setOpen(false);
    }
  }, [narrow]);

  const closeSidebar = () => {
    setOpen(false);
    // pointerdown focus is lost when the press hits a non-control, so wait a frame
    requestAnimationFrame(() => menuRef.current?.focus());
  };

  const openSidebar = () => {
    setOpen(true);
    requestAnimationFrame(() => {
      const nav = navRef.current;
      // Opening moves focus to the first link. If focus is already inside the nav, leave it there.
      if (!nav || nav.contains(document.activeElement)) {
        return;
      }
      nav.querySelector("a")?.focus();
    });
  };

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || document.querySelector("dialog[open]")) {
        return;
      }
      closeSidebar();
    };
    const onPointer = (event: PointerEvent) => {
      const target = event.target;
      if (!(target instanceof Node)) {
        return;
      }
      if (navRef.current?.contains(target) || menuRef.current?.contains(target)) {
        return;
      }
      closeSidebar();
    };
    window.addEventListener("keydown", onKey);
    document.addEventListener("pointerdown", onPointer);
    return () => {
      window.removeEventListener("keydown", onKey);
      document.removeEventListener("pointerdown", onPointer);
    };
  }, [open]);

  useEffect(() => {
    if (!open || !narrow) {
      return;
    }
    const nav = navRef.current;
    if (!nav) {
      return;
    }
    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Node && (nav.contains(next) || menuRef.current?.contains(next))) {
        return;
      }
      setOpen(false);
    };
    nav.addEventListener("focusout", onFocusOut);
    return () => nav.removeEventListener("focusout", onFocusOut);
  }, [open, narrow]);

  useDrawerSwipe({ navRef, enabled: narrow, open, onOpen: openSidebar, onClose: closeSidebar });

  const settings = pages.find((item) => item.id === "settings");
  const htmlStand = desktopBridge() ? pages.find((item) => item.id === "html") : undefined;
  const skillsBank = desktopBridge() ? pages.find((item) => item.id === "skills") : undefined;

  return (
    <PageProvider>
      <SearchHost />
      <DataDirFirstLaunch />
      {page?.kind === "board" ? <ParticleField /> : null}
      <a
        className="skip"
        href="#content"
        onClick={(event) => {
          event.preventDefault();
          document.getElementById("content")?.focus();
        }}
      >
        跳到内容
      </a>
      <div className="shell" data-folded={folded ? "" : undefined} data-scrolled={largeTitle.scrolled ? "" : undefined}>
        <header className="top">
          <span className="rule rule-x" data-rule="top" />
          <button
            ref={menuRef}
            type="button"
            className="nav-toggle"
            hidden={!narrow}
            aria-expanded={open}
            aria-label={open ? "关闭侧栏" : "打开侧栏"}
            aria-controls="nav"
            onClick={() => (open ? closeSidebar() : openSidebar())}
          >
            <Icon id="sidebar" size={20} />
          </button>
          {narrow ? null : (
            <button type="button" className="tool" aria-label={folded ? "显示边栏" : "隐藏边栏"} title={folded ? "显示边栏" : "隐藏边栏"} aria-expanded={!folded} aria-controls="nav" onClick={fold.toggle}>
              <Icon id="sidebar" size={18} />
            </button>
          )}
          <p className="brand">{APP_NAME}</p>
          <div className="top-trail">
            <button type="button" className="tool" aria-label="后退" title="后退" disabled={!trail.canBack} onClick={trail.back}>
              <Icon id="back" size={18} />
            </button>
            <button type="button" className="tool" aria-label="前进" title="前进" disabled={!trail.canForward} onClick={trail.forward}>
              <Icon id="forward" size={18} />
            </button>
          </div>
          <span className={largeTitle.shown ? "top-title is-on" : "top-title"} data-label={largeTitle.text} aria-hidden="true" />
          <button type="button" className="tool top-search" aria-label="打开搜索" title="搜索（Ctrl K）" onClick={openSearch}>
            <Icon id="search" size={18} />
          </button>
        </header>
        <div className="body">
          <nav
            id="nav"
            className={narrow && open ? "side is-open" : "side"}
            ref={navRef}
            aria-label="页面"
            aria-hidden={folded || (narrow && !open) ? true : undefined}
            inert={folded || (narrow && !open) ? true : undefined}
            onClick={(event) => {
              const target = event.target;
              if (!(target instanceof Element) || !target.closest("a, [data-nav]")) {
                return;
              }
              setOpen(false);
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
                return;
              }
              document.getElementById("content")?.focus({ preventScroll: true });
            }}
          >
            <span className="rule rule-y" data-rule="side" />
            <div className="side-scroll">
            {pages
              .filter((item) => item.nav && item.id !== "settings")
              .map((item) => (
                <Fragment key={item.id}>
                  {item.id === "today" ? <p className="side-label">视图</p> : null}
                  <a href={hrefFor(item)} aria-current={linkCurrent(item, page, hash) ? "page" : undefined}>
                    <Icon id={item.id} />
                    {item.label}
                  </a>
                  {item.id === "library" ? (
                    <PageBoundary label="资料树出错了">
                      <SidebarPages hash={hash} />
                    </PageBoundary>
                  ) : null}
                </Fragment>
              ))}
            {htmlStand ? (
              <a href={hrefFor(htmlStand)} aria-current={linkCurrent(htmlStand, page, hash) ? "page" : undefined}>
                <Icon id={htmlStand.id} />
                {htmlStand.label}
              </a>
            ) : null}
            {skillsBank ? (
              <a href={hrefFor(skillsBank)} aria-current={linkCurrent(skillsBank, page, hash) ? "page" : undefined}>
                <Icon id={skillsBank.id} />
                {skillsBank.label}
              </a>
            ) : null}
            </div>
            <div className="side-foot">
              <button
                type="button"
                className="navish"
                data-nav
                aria-current={page?.id === "subjects" ? "page" : undefined}
                onClick={() => {
                  window.location.hash = "#/subjects";
                }}
              >
                <Icon id="subjects" />
                科目
              </button>
              <button
                type="button"
                className="navish hit"
                data-nav
                aria-current={page?.id === "files" ? "page" : undefined}
                onClick={() => {
                  window.location.hash = "#/files";
                }}
              >
                <Icon id="files" />
                资料库
              </button>
              <button
                type="button"
                className="navish"
                data-nav
                aria-current={page?.id === "trash" ? "page" : undefined}
                onClick={() => {
                  window.location.hash = "#/trash";
                }}
              >
                <Icon id="trash" />
                垃圾箱
              </button>
              {settings ? (
                <a href={hrefFor(settings)} aria-current={linkCurrent(settings, page, hash) ? "page" : undefined}>
                  <Icon id={settings.id} />
                  {settings.label}
                </a>
              ) : null}
            </div>
          </nav>
          {narrow ? <div className={open ? "scrim is-on" : "scrim"} aria-hidden="true" /> : null}
          {narrow ? <div className="edge-grab" data-edge-grab aria-hidden="true" /> : null}
          <main id="content" tabIndex={-1}>
            <div ref={viewRef} className="view">
            {window.workbenchDesktop?.available ? <MirrorNotice bridge={window.workbenchDesktop} /> : null}
            <PageBoundary key={page?.id ?? "missing"}>
              <PageView
                page={page}
                hash={hash}
                accent={accent}
                accentReady={accentReady}
                accentFailed={accentFailed}
                onAccent={onAccent}
              />
            </PageBoundary>
            </div>
          </main>
        </div>
      </div>
    </PageProvider>
  );
}
