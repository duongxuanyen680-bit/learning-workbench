import { Component, useState, useEffect, useContext, useRef, Fragment, type ReactNode } from "react";
import {
  reviewSubjectFilter,
  pageFromHash,
  studyPages,
  desktopLabel,
  pages,
  hrefFor,
  personalPages,
  type ShellPage,
} from "./platform/nav";
import { loadModules, type ModuleView } from "./api/settings";
import { RecentPages, SidebarPages } from "./pages/sidebar-pages";
import { desktopBridge } from "./platform/desktop";
import { Dialog } from "./ui/dialog";
import { useKaoyanData, type KaoyanData } from "./kaoyan/kaoyan-data";
import { PersonalStart } from "./shell/personal-start";
import { LibraryPage } from "./library/library";
import { TrashView } from "./pages/trash";
import { FilesPage } from "./files/files";
import { HtmlStandPage } from "./files/html-stand";
import { KaoyanTodayPage, KaoyanTrendsPage, KaoyanWeaknessPage, KaoyanSkillsPage } from "./kaoyan/kaoyan-views";
import { SubjectLibrary, ReviewRows } from "./subjects/subjects";
import { Settings, MirrorNotice } from "./settings/settings";
import { useAppearance, SchemeContext } from "./ui/appearance";
import { useHash, linkCurrent } from "./shell/app-route";
import { useNarrow } from "./ui/narrow";
import type { StartupState } from "@workbench/desktop-contract";
import { RecoveryScreen } from "./settings/recovery";
import { useWorkbenchSearch } from "./shell/search";
import { foldPlace, useFoldGlide, useTrail, useLargeTitle, usePageMotion, useDrawerSwipe, type FoldPlace } from "./shell/chrome";
import { useSidebar } from "./shell/sidebar";
import { useAccent, type Accent } from "./settings/accent";
import { APP_NAME } from "@workbench/domain";
import { Icon, type IconId } from "./ui/icon";
import { PageProvider } from "./pages/page-store";
import { ParticleField } from "./shell/particles";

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

function PageView({
  data,
  page,
  hash,
  accent,
}: {
  data: KaoyanData;
  page: ShellPage | null;
  hash: string;
  accent: Accent;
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
    return <TrashView />;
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
  const [startupState, setStartupState] = useState<StartupState | null>(null);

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
  const bridge = desktopBridge();
  const desktop = bridge !== null;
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
  const accent = useAccent(scheme);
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
  const navLink = (id: ShellPage["id"] & IconId) => {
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
            {bridge ? <MirrorNotice bridge={bridge} /> : null}
            <PageBoundary key={page?.id ?? "missing"}>
              <PageView
                data={data}
                page={page}
                hash={hash}
                accent={accent}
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
