import { flushEditors, hasPendingEdits } from "./editor-save";
import { APP_NAME } from "@workbench/domain";
import { Component, Fragment, useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { ACCENT_PRESETS, paintAccent } from "./accent";
import { clearAccent, loadAccent, loadModules, saveAccent, setModuleEnabled, type ModuleView } from "./api";
import { QuickSetup, type SetupBridge } from "./quick-setup";
import { BackupPanel } from "./backup";
import { FilesPage } from "./files";
import { HtmlStandPage } from "./html-stand";
import { DiagnosticPreview, RecoveryScreen, type DesktopStartupState, type RecoveryDesktopBridge } from "./recovery";
import { LibraryPage, PageProvider, RecentPages, SidebarPages, TrashPage } from "./materials";
import { useKaoyanData, type KaoyanData, KaoyanSettingsCard, KaoyanSkillsPage, KaoyanTodayPage, KaoyanTrendsPage, KaoyanWeaknessPage } from "./kaoyan-views";
import { desktopLabel, hrefFor, libraryPageId, pageFromHash, pages, personalPages, reviewSubjectFilter, studyPages, type ShellPage } from "./nav";
import { GoalSettings, ReviewRows, SubjectLibrary } from "./subjects";
import { SchemeContext, useAppearance } from "./appearance";
import { foldPlace, useDrawerSwipe, useFoldGlide, useLargeTitle, usePageMotion, useTrail, type FoldPlace } from "./chrome";
import { Dialog } from "./dialog";
import { Icon } from "./icon";
import { ParticleField } from "./particles";
import { PersonalStart } from "./personal-start";
import { useWorkbenchSearch } from "./search";
import { useSidebar } from "./sidebar";

const DEMO_CARDS = [
  { title: "待整理的笔记", note: "先记下，再归类" },
  { title: "本周要看的材料", note: "还没开始" },
  { title: "想搞懂的一处", note: "先标出来" },
  { title: "稍后回看", note: "先放在这里" },
] as const;

function showDemoCards(): boolean {
  return new URLSearchParams(window.location.search).get("demo") === "1";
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

interface DesktopBridge extends RecoveryDesktopBridge, SetupBridge {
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
    // 选好目录之前不能关掉。
    <Dialog className="db-dialog data-dir-dialog" aria-labelledby="data-dir-first-title" onDismiss={() => undefined}>
      <h2 id="data-dir-first-title">选择数据目录</h2>
      <p className="note">推荐使用默认目录，工作台会自动备份。已有资料库可以选择其他目录。</p>
      {failed ? <p role="alert">{failed}</p> : null}
      <div className="dialog-actions">
        <button type="button" className="ghost hit" onClick={() => void pick()}>
          选择其他目录
        </button>
        <button type="button" className="primary hit" onClick={() => void useDefault()}>
          使用默认目录
        </button>
      </div>
    </Dialog>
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
      <details className="settings-more">
        <summary>诊断日志</summary>
        <p className="note">最近 40 条本地记录，仅包含时间、版本、操作编号、处理阶段、状态和错误码。</p>
        <div className="ky-settings-actions">
          <button className="ghost hit" type="button" disabled={loading} onClick={() => void preview()}>
            {loading ? "正在读取" : lines ? "刷新日志" : "预览日志"}
          </button>
          {lines ? <button className="ghost hit" type="button" onClick={() => setLines(null)}>收起</button> : null}
        </div>
        {failed ? <p role="alert">无法读取日志，请检查磁盘后重试。</p> : null}
        {lines ? <DiagnosticPreview lines={lines} /> : null}
      </details>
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
      <details className="settings-more" data-dir-details open={hasMirrorIssues || undefined}>
        <summary>管理目录和镜像</summary>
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
      </details>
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
      {window.workbenchDesktop?.quickSetup && <QuickSetup bridge={window.workbenchDesktop} />}
      {desktopBridge() ? <KaoyanSettingsCard /> : null}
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
      </div>
    </div>
  );
}

function PageView({
  data,
  page,
  hash,
  accent,
  accentReady,
  accentFailed,
  onAccent,
}: {
  data: KaoyanData;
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
    if (desktopBridge() && !showDemoCards()) return <PersonalStart />;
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
      if (page.id === "today") return <KaoyanTodayPage data={data} />;
      if (page.id === "trend") return <KaoyanTrendsPage data={data} />;
      if (page.id === "weak") return <KaoyanWeaknessPage data={data} hash={hash} />;
    }
    return <EmptyView page={page} />;
  }
  if (page.kind === "skills") {
    return desktopBridge() ? <KaoyanSkillsPage data={data} hash={hash} /> : <MissingPage />;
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
  const { scheme, toggle } = useAppearance();
  return (
    <SchemeContext.Provider value={scheme}>
      <Workspace onScheme={toggle} />
    </SchemeContext.Provider>
  );
}

function Workspace({ onScheme }: { onScheme: () => void }) {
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

  return <WorkbenchShell hash={hash} onScheme={onScheme} />;
}

function WorkbenchShell({ hash, onScheme }: { hash: string; onScheme: () => void }) {
  const scheme = useContext(SchemeContext);
  const route = pageFromHash(hash);
  const desktop = desktopBridge() !== null;
  const landing = desktop && route?.id === "home" && !showDemoCards();
  const study = landing || studyPages.some((id) => id === route?.id);
  const data = useKaoyanData(desktop && study && route ? route.id : null);
  // 连上考研数据后，打开工作台直接看今天。
  const page = landing && data.load?.kind !== "unconfigured" ? pageFromHash("#/today") : route;
  const title = page ? (desktop ? desktopLabel(page) : page.label) : "";
  const [personalHome, setPersonalHome] = useState(false);
  useEffect(() => {
    if (data.load) setPersonalHome(data.load.kind === "unconfigured");
  }, [data.load]);
  const search = useWorkbenchSearch(desktop);
  const narrow = useNarrow();
  const [open, setOpen] = useState(false);
  const [accent, setAccent] = useState<string | null>(null);
  const [accentReady, setAccentReady] = useState(false);
  const [accentFailed, setAccentFailed] = useState(false);
  const menuRef = useRef<HTMLButtonElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const placeBefore = useRef<FoldPlace | null>(null);
  const sidebar = useSidebar(desktop, narrow, () => {
    placeBefore.current = foldPlace(viewRef.current, navRef.current);
  });
  const folded = sidebar.hidden;
  useFoldGlide(viewRef, navRef, folded ? "hidden" : sidebar.rail ? "rail" : "open", placeBefore);
  const trail = useTrail(hash);
  const largeTitle = useLargeTitle(hash);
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
    paintAccent(accent);
  }, [accent, accentReady, accentFailed, scheme]);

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
    document.title = title ? `${title} ${APP_NAME}` : APP_NAME;
  }, [title]);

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
      // 可选入口可能全部隐藏，所以链接和按钮都算。焦点已经在里面时不动它。
      if (!nav || nav.contains(document.activeElement)) {
        return;
      }
      nav.querySelector<HTMLElement>("a:not([hidden]), button:not([hidden])")?.focus();
    });
  };

  useEffect(() => {
    if (!open || sidebar.editing) {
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
  }, [open, sidebar.editing]);

  useEffect(() => {
    if (!open || !narrow || sidebar.editing) {
      return;
    }
    const nav = navRef.current;
    if (!nav) {
      return;
    }
    const onFocusOut = (event: FocusEvent) => {
      const next = event.relatedTarget;
      if (next instanceof Element && next.closest(".sidebar-dialog")) {
        return;
      }
      if (next instanceof Node && (nav.contains(next) || menuRef.current?.contains(next))) {
        return;
      }
      setOpen(false);
    };
    nav.addEventListener("focusout", onFocusOut);
    return () => nav.removeEventListener("focusout", onFocusOut);
  }, [open, narrow, sidebar.editing]);

  useDrawerSwipe({ navRef, enabled: narrow && !sidebar.editing, open, onOpen: openSidebar, onClose: closeSidebar });

  const settings = pages.find((item) => item.id === "settings");
  const navLink = (id: ShellPage["id"]) => {
    const item = pages.find((candidate) => candidate.id === id);
    if (!item) return null;
    const current = sidebar.rail || !sidebar.visible("tree") ? item.id === page?.id : linkCurrent(item, page, hash);
    return (
      <a
        key={id}
        href={hrefFor(item)}
        aria-current={current ? "page" : undefined}
        title={sidebar.rail ? desktopLabel(item) : undefined}
        aria-label={sidebar.rail || id === "html" ? desktopLabel(item) : undefined}
      >
        <Icon id={id} size={sidebar.rail ? 20 : 16} />
        {sidebar.rail ? null : id === "html" ? item.label : desktopLabel(item)}
      </a>
    );
  };
  const hideSide = narrow ? !open : folded;
  const foldLabel = sidebar.compact ? "展开侧栏" : "收起侧栏";
  const section = studyPages.some((id) => id === page?.id) ? "考研复习" : personalPages.some((id) => id === page?.id) ? "个人空间" : null;

  return (
    <PageProvider>
      {search.dialog}
      {sidebar.dialog}
      <DataDirFirstLaunch />
      {!desktop && page?.kind === "board" ? <ParticleField /> : null}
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
      <div className={desktop ? (sidebar.rail ? "shell desktop is-rail" : "shell desktop") : "shell"} data-folded={folded ? "" : undefined} data-scrolled={largeTitle.scrolled ? "" : undefined}>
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
            <button
              id="sidebar-toggle"
              type="button"
              className="tool"
              aria-label={foldLabel}
              title={foldLabel + "（Ctrl \\）"}
              aria-keyshortcuts={"Control+\\"}
              aria-expanded={!sidebar.compact}
              aria-controls="nav"
              onClick={sidebar.toggleSidebar}
            >
              <Icon id="sidebar" size={18} />
            </button>
          )}
          {desktop ? <a className="brand" href="#/" aria-label="返回工作台首页">{APP_NAME}</a> : <p className="brand">{APP_NAME}</p>}
          <div className="top-trail">
            <button type="button" className="tool" aria-label="后退" title="后退" disabled={!trail.canBack} onClick={trail.back}>
              <Icon id="back" size={18} />
            </button>
            <button type="button" className="tool" aria-label="前进" title="前进" disabled={!trail.canForward} onClick={trail.forward}>
              <Icon id="forward" size={18} />
            </button>
          </div>
          {desktop && !narrow && title !== "" ? (
            <span className={largeTitle.shown ? "bar-path is-off" : "bar-path"}>
              {section ? <>{section}<Icon id="right" size={14} /></> : null}{title}
            </span>
          ) : null}
          <span className={largeTitle.shown ? "top-title is-on" : "top-title"} data-label={largeTitle.text} aria-hidden="true" />
          <div className="top-tools">
            {desktop && study && data.load?.kind === "ready" ? (
              <>
                <span className="local-data"><Icon id="db" />{data.refreshing ? "正在刷新" : "本地数据"}</span>
                <button type="button" className="tool" aria-label="刷新考研数据" title="刷新考研数据" disabled={data.refreshing} onClick={() => void data.reload(true)}>
                  <Icon id="refresh" size={18} />
                </button>
              </>
            ) : null}
            {!desktop || hideSide ? (
              <button type="button" className="tool" aria-label="打开搜索" title="搜索（Ctrl K）" onClick={search.openSearch}>
                <Icon id="search" size={18} />
              </button>
            ) : null}
            <button type="button" className="tool" aria-label={scheme === "dark" ? "切换为浅色" : "切换为深色"} title={scheme === "dark" ? "切换为浅色" : "切换为深色"} onClick={onScheme}>
              <Icon id={scheme === "dark" ? "sun" : "moon"} size={18} />
            </button>
          </div>
        </header>
        <div className="body">
          <nav
            id="nav"
            className={narrow && open ? "side is-open" : "side"}
            ref={navRef}
            aria-label="页面"
            aria-hidden={hideSide || undefined}
            inert={hideSide || undefined}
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
            {desktop ? (
              <div className="side-search">
                <button type="button" className="navish nav-search" aria-label="搜索笔记和文件" title={sidebar.rail ? "搜索（Ctrl K）" : undefined} onClick={search.openSearch}>
                  <Icon id="search" size={sidebar.rail ? 20 : 16} />
                  {sidebar.rail ? null : <>搜索<kbd>Ctrl K</kbd></>}
                </button>
              </div>
            ) : null}
            <div className="side-scroll">
            {desktop ? (
              <>
                {personalHome ? navLink("home") : null}
                {sidebar.links("study", navLink)}
                {sidebar.links("personal", navLink)}
                <PageBoundary label="笔记目录出错了">
                  <SidebarPages hash={hash} showTree={page?.id === "library"} renderGroup={sidebar.group} />
                </PageBoundary>
              </>
            ) : pages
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
            </div>
            <div className="side-foot">
              {desktop ? (
                <>
                  {sidebar.visible("subjects") ? navLink("subjects") : null}
                  {sidebar.visible("trash") ? navLink("trash") : null}
                  <div className="side-controls">
                    {navLink("settings")}
                    <button type="button" className="navish" aria-label="自定义侧栏" title="自定义侧栏" aria-haspopup="dialog" onClick={sidebar.customize}>
                      <Icon id="sliders" size={sidebar.rail ? 20 : 16} />
                      {sidebar.rail ? null : <span>自定义</span>}
                    </button>
                  </div>
                  {sidebar.temporary ? <p className="side-note" role="status">侧栏偏好仅本次有效</p> : null}
                </>
              ) : (
                <>
                  {(["subjects", "files", "trash"] as const).map((id) => (
                    <button
                      key={id}
                      type="button"
                      className={id === "files" ? "navish hit" : "navish"}
                      data-nav
                      aria-current={page?.id === id ? "page" : undefined}
                      onClick={() => {
                        window.location.hash = "#/" + id;
                      }}
                    >
                      <Icon id={id} />
                      {pages.find((item) => item.id === id)?.label}
                    </button>
                  ))}
                  {settings ? (
                    <a href={hrefFor(settings)} aria-current={linkCurrent(settings, page, hash) ? "page" : undefined}>
                      <Icon id={settings.id} />
                      {settings.label}
                    </a>
                  ) : null}
                </>
              )}
            </div>
          </nav>
          {narrow ? <div className={open ? "scrim is-on" : "scrim"} aria-hidden="true" /> : null}
          {narrow ? <div className="edge-grab" data-edge-grab aria-hidden="true" /> : null}
          <main id="content" tabIndex={-1}>
            <div ref={viewRef} className="view">
            {window.workbenchDesktop?.available ? <MirrorNotice bridge={window.workbenchDesktop} /> : null}
            <PageBoundary key={page?.id ?? "missing"}>
              <PageView
                data={data}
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
          {narrow && desktop && data.load?.kind === "ready" && studyPages.some((id) => id === page?.id) ? (
            <nav className="study-dock" inert={open} aria-label="快速切换复习视图">
              {studyPages.map(navLink)}
            </nav>
          ) : null}
        </div>
      </div>
    </PageProvider>
  );
}
