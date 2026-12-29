import { APP_NAME } from "@workbench/domain";
import { Component, Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { ACCENT_PRESETS, paintAccent } from "./accent";
import { clearAccent, loadAccent, loadModules, saveAccent, setModuleEnabled, type ModuleView } from "./api";
import { FilesPage } from "./files";
import { HtmlStandPage } from "./html-stand";
import { LibraryPage, PageProvider, SidebarPages, TrashPage } from "./materials";
import { SchemeContext, useAppearance } from "./appearance";
import { Icon } from "./icon";
import { PersonalStart } from "./personal-start";
import { useKaoyanData, type KaoyanData, KaoyanSettingsCard, KaoyanSkillsPage, KaoyanTodayPage, KaoyanTrendsPage, KaoyanWeaknessPage } from "./kaoyan-views";
import { desktopLabel, studyPages, personalPages, hrefFor, libraryPageId, pageFromHash, pages, reviewSubjectFilter, type ShellPage } from "./nav";
import { GoalSettings, ReviewRows, SubjectLibrary } from "./subjects";
import { ParticleField } from "./particles";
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
    const onChange = () => setHash(window.location.hash);
    window.addEventListener("hashchange", onChange);
    return () => window.removeEventListener("hashchange", onChange);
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
        {!demo && modules === null && !failed ? <p role="status">正在读取</p> : null}
        {!demo && failed ? <p role="alert">没能读取模块</p> : null}
        {!demo && modules !== null && !enabled ? (
          <section className="card">
            <p>暂无记录</p>
            <a className="primary" href="#/settings">去设置开启模块</a>
          </section>
        ) : null}
        {!demo && modules !== null && enabled ? (
          <section className="card">
            <p>暂无记录</p>
          </section>
        ) : null}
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

type DesktopRevealHtmlResult =
  | { status: "revealed"; path: string }
  | { status: "not-found" };

interface DesktopBridge {
  available: true;
  getDataDir(): Promise<DesktopDataDirState>;
  confirmDefaultDataDir(): Promise<DesktopDataDirState>;
  pickDataDir(options?: { migrate?: boolean }): Promise<DesktopPickResult>;
  pickHtmlFile(): Promise<DesktopPickHtmlResult>;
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
      ref={ref}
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

function DataDirSettings() {
  const bridge = desktopBridge();
  const [dataDir, setDataDir] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!bridge) {
      return;
    }
    let alive = true;
    bridge.getDataDir().then(
      (state) => {
        if (alive) setDataDir(state.dataDir);
      },
      () => {
        if (alive) setFailed("没能读取数据目录");
      },
    );
    return () => {
      alive = false;
    };
  }, [bridge]);

  if (!bridge) {
    return null;
  }

  async function change(migrate: boolean) {
    if (!bridge || busy) return;
    setFailed(null);
    setBusy(true);
    try {
      const result = migrate ? await bridge.pickDataDir({ migrate: true }) : await bridge.pickDataDir();
      if (result.status === "switched") {
        setDataDir(result.dataDir);
      } else if (result.status === "rejected") {
        setFailed(result.message);
      }
    } catch {
      setFailed(migrate ? "没能迁移数据目录" : "没能更换数据目录");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="card data-dir" data-desktop-data-dir>
      <h2>数据目录</h2>
      {dataDir !== null ? <p className="data-dir-path">{dataDir}</p> : null}
      {failed ? <p role="alert">{failed}</p> : null}
      <div className="ky-settings-actions">
        <button type="button" className="ghost hit" disabled={busy} onClick={() => void change(false)}>
          更换目录
        </button>
        <button type="button" className="ghost hit" disabled={busy} onClick={() => void change(true)}>
          迁移并更换目录
        </button>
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
  const [busyId, setBusyId] = useState<string | null>(null);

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

  async function onToggle(mod: ModuleView, next: boolean) {
    setSaveFailed(false);
    setBusyId(mod.id);
    try {
      const enabled = await setModuleEnabled(mod.id, next);
      setModules((current) => current?.map((item) => (item.id === mod.id ? { ...item, enabled } : item)) ?? current);
    } catch {
      setSaveFailed(true);
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="sheet settings-sheet">
      <h1>{label}</h1>
      <div className="stack">
      {modules === null && !loadFailed ? <p role="status">正在读取</p> : null}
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
                    disabled={busyId === mod.id}
                    onChange={(event) => {
                      void onToggle(mod, event.currentTarget.checked);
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
      {desktopBridge() ? <KaoyanSettingsCard /> : null}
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
  const hash = useHash();
  const route = pageFromHash(hash);
  const desktop = desktopBridge() !== null;
  const landing = desktop && route?.id === "home" && !showDemoCards();
  const study = studyPages.some((id) => id === route?.id);
  const data = useKaoyanData(desktop && route && (landing || study) ? route.id : null);
  const page = landing && data.load?.kind !== "unconfigured"
    ? pageFromHash("#/today")
    : route;
  const title = page ? (desktop ? desktopLabel(page) : page.label) : "";
  const { scheme, toggle } = useAppearance();
  const search = useWorkbenchSearch(desktop);
  const [personalHome, setPersonalHome] = useState(false);
  useEffect(() => {
    if (data.load) setPersonalHome(data.load.kind === "unconfigured");
  }, [data.load]);
  const narrow = useNarrow();
  const sidebar = useSidebar(desktop, narrow);
  const [open, setOpen] = useState(false);
  const [accent, setAccent] = useState<string | null>(null);
  const [accentReady, setAccentReady] = useState(false);
  const [accentFailed, setAccentFailed] = useState(false);
  const menuRef = useRef<HTMLButtonElement>(null);
  const navRef = useRef<HTMLElement>(null);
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
    if (desktop && !hash.startsWith("#/weak?")) {
      window.scrollTo(0, 0);
      document.getElementById("content")?.scrollTo(0, 0);
    }
  }, [desktop, hash]);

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
      // Keep focus inside the menu even if all optional links have been hidden.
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
      if (next instanceof Element && next.closest(".sidebar-dialog")) return;
      if (next instanceof Node && (nav.contains(next) || menuRef.current?.contains(next))) {
        return;
      }
      setOpen(false);
    };
    nav.addEventListener("focusout", onFocusOut);
    return () => nav.removeEventListener("focusout", onFocusOut);
  }, [open, narrow, sidebar.editing]);

  const settings = pages.find((item) => item.id === "settings");
  const navLink = (id: ShellPage["id"]) => {
    const item = pages.find((candidate) => candidate.id === id);
    if (!item) return null;
    const current = sidebar.rail || !sidebar.visible("tree") ? item.id === page?.id : linkCurrent(item, page, hash);
    return (
      <a key={id} href={hrefFor(item)} aria-current={current ? "page" : undefined}
        title={sidebar.rail ? desktopLabel(item) : undefined}
        aria-label={sidebar.rail || id === "html" ? desktopLabel(item) : undefined}>
        <Icon id={id} size={sidebar.rail ? 20 : 16} />
        {!sidebar.rail ? (id === "html" ? item.label : desktopLabel(item)) : null}
      </a>
    );
  };
  const hideSide = narrow ? !open : sidebar.hidden;
  const toggleLabel = sidebar.compact ? "展开侧栏" : "收起侧栏";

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
      <div className={desktop ? "shell desktop" + (sidebar.hidden ? " is-collapsed" : sidebar.rail ? " is-rail" : "") : "shell"}>
        <header className="top">
          <span className="rule rule-x" data-rule="top" />
          <button
            ref={menuRef}
            type="button"
            className="nav-toggle"
            hidden={!narrow}
            aria-expanded={open}
            aria-controls="nav"
            onClick={() => (open ? closeSidebar() : openSidebar())}
          >
            {desktop ? <Icon id={open ? "close" : "menu"} size={20} /> : null}
            <span className={desktop ? "sr-only" : undefined}>{open ? "关闭侧栏" : "打开侧栏"}</span>
          </button>
          {desktop ? (
            <a className="brand" href="#/" aria-label="返回工作台首页"><Icon id="book" size={24} />{sidebar.rail ? null : APP_NAME}</a>
          ) : <p className="brand">{APP_NAME}</p>}
          {desktop ? (
            <>
              {!narrow ? (
                <button id="sidebar-toggle" type="button" className="bar-tool" aria-label={toggleLabel}
                  title={toggleLabel + " (Ctrl + \\)"} aria-keyshortcuts={"Control+\\"}
                  aria-expanded={!sidebar.compact} aria-controls="nav" onClick={sidebar.toggleSidebar}>
                  <Icon id="panel" size={18} />
                </button>
              ) : null}
              <span className="bar-path">
                {studyPages.some((id) => id === page?.id) ? "考研复习" : personalPages.some((id) => id === page?.id) ? "个人空间" : APP_NAME}
                <Icon id="right" size={14} />{title}
              </span>
              <span className="local-data"><Icon id="db" />本地数据</span>
              {hideSide ? (
                <button type="button" className="bar-tool" aria-label="打开快速搜索" onClick={search.openSearch}>
                  <Icon id="search" size={18} />
                </button>
              ) : null}
              {data.load?.kind === "ready" && (landing || study) ? (
                <button type="button" className="bar-tool" title="刷新考研数据" aria-label="刷新考研数据"
                  disabled={data.refreshing} onClick={() => void data.reload(true)}>
                  <Icon id="refresh" size={18} />
                </button>
              ) : null}
              <button type="button" className="bar-tool" aria-label={scheme === "dark" ? "切换为浅色" : "切换为深色"} onClick={toggle}>
                <Icon id={scheme === "dark" ? "sun" : "moon"} size={18} />
              </button>
            </>
          ) : null}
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
              document.getElementById("content")?.focus();
            }}
          >
            <span className="rule rule-y" data-rule="side" />
            {desktop ? (
              <>
                <button type="button" className="navish nav-search" aria-label="搜索笔记和文件"
                  title={sidebar.rail ? "搜索 (Ctrl K)" : undefined} onClick={search.openSearch}>
                  <Icon id="search" size={sidebar.rail ? 20 : 16} />
                  {!sidebar.rail ? <>搜索<kbd>Ctrl K</kbd></> : null}
                </button>
                <div className="side-scroll">
                  {personalHome ? navLink("home") : null}
                  {sidebar.links("study", navLink)}
                  {sidebar.links("personal", navLink)}
                  <PageBoundary label="笔记目录出错了">
                    <SidebarPages hash={hash} showTree={page?.id === "library"} renderGroup={sidebar.group} />
                  </PageBoundary>
                </div>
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
            <div className="side-foot">
              {desktop ? (
                <>
                  {sidebar.visible("subjects") ? navLink("subjects") : null}
                  {sidebar.visible("trash") ? navLink("trash") : null}
                  <div className="side-controls">
                    {navLink("settings")}
                    <button className="navish" aria-label="自定义侧栏" title="自定义侧栏" type="button"
                      aria-haspopup="dialog" onClick={sidebar.customize}>
                      <Icon id="sliders" size={sidebar.rail ? 20 : 16} />
                      {!sidebar.rail ? <span>自定义</span> : null}
                    </button>
                  </div>
                  {sidebar.temporary ? <p className="side-note" role="status">侧栏偏好仅本次有效</p> : null}
                </>
              ) : (
                <>
                  {(["subjects", "files", "trash"] as const).map((id) => (
                    <button key={id} type="button" className={id === "files" ? "navish hit" : "navish"} data-nav
                      aria-current={page?.id === id ? "page" : undefined}
                      onClick={() => { window.location.hash = "#/" + id; }}>
                      <Icon id={id} />{pages.find((item) => item.id === id)?.label}
                    </button>
                  ))}
                  {settings ? (
                    <a href={hrefFor(settings)} aria-current={linkCurrent(settings, page, hash) ? "page" : undefined}>
                      <Icon id={settings.id} />{settings.label}
                    </a>
                  ) : null}
                </>
              )}
            </div>
          </nav>
          <main id="content" tabIndex={-1}>
            <PageBoundary key={page?.id ?? "missing"}>
              <SchemeContext.Provider value={scheme}>
                <PageView
                  data={data}
                  page={page}
                  hash={hash}
                  accent={accent}
                  accentReady={accentReady}
                  accentFailed={accentFailed}
                  onAccent={onAccent}
                />
              </SchemeContext.Provider>
            </PageBoundary>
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
