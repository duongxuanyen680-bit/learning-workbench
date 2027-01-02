import { APP_NAME } from "@workbench/domain";
import type { StartupState } from "@workbench/desktop-contract";
import { useContext, useEffect, useRef, useState, type ReactNode } from "react";
import { useKaoyanData, type KaoyanData } from "./kaoyan/kaoyan-data";
import { PageProvider } from "./pages/page-store";
import { TrashView } from "./pages/trash";
import { desktopBridge } from "./platform/desktop";
import { desktopLabel, pageFromHash, reviewSubjectFilter, studyPages, type ShellPage } from "./platform/nav";
import { useAccent, type Accent } from "./settings/accent";
import { DataDirFirstLaunch } from "./settings/first-launch";
import { RecoveryScreen } from "./settings/recovery";
import { MirrorNotice, Settings } from "./settings/settings";
import { useHash } from "./shell/app-route";
import { foldPlace, useFoldGlide, useLargeTitle, usePageMotion, type FoldPlace } from "./shell/chrome";
import { HomeBoard, showDemoCards } from "./shell/home-board";
import { useNavDrawer } from "./shell/nav-drawer";
import { ParticleField } from "./shell/particles";
import { PersonalStart } from "./shell/personal-start";
import { useWorkbenchSearch } from "./shell/search";
import { NavLink, SideNav } from "./shell/side-nav";
import { sectionTitle, useSidebar } from "./shell/sidebar";
import { TopBar } from "./shell/top-bar";
import { ReviewRows, SubjectLibrary } from "./subjects/subjects";
import { SchemeContext, useAppearance } from "./ui/appearance";
import { ErrorBoundary } from "./ui/error-boundary";
import { Icon } from "./ui/icon";
import { deferred } from "./ui/deferred";
import { useNarrow } from "./ui/narrow";

// 首页用不到的页面单独成文件，打开时才读。
const kaoyanViews = () => import("./kaoyan/kaoyan-views");
const KaoyanTodayRoute = deferred(async () => (await kaoyanViews()).KaoyanTodayPage);
const KaoyanTrendsRoute = deferred(async () => (await kaoyanViews()).KaoyanTrendsPage);
const KaoyanWeaknessRoute = deferred(async () => (await kaoyanViews()).KaoyanWeaknessPage);
const KaoyanSkillsRoute = deferred(async () => (await kaoyanViews()).KaoyanSkillsPage);
const LibraryRoute = deferred(async () => (await import("./library/library")).LibraryPage);
const FilesRoute = deferred(async () => (await import("./files/files")).FilesPage);
const HtmlStandRoute = deferred(async () => (await import("./files/html-stand")).HtmlStandPage);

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
    return <HomeBoard label={page.label} />;
  }
  if (page.kind === "library") {
    return <LibraryRoute hash={hash} />;
  }
  if (page.kind === "trash") {
    return <TrashView />;
  }
  if (page.kind === "files") {
    return <FilesRoute hash={hash} />;
  }
  if (page.kind === "html") {
    return desktopBridge() ? <HtmlStandRoute /> : <MissingPage />;
  }
  if (page.kind === "empty") {
    if (desktopBridge()) {
      if (page.id === "today") return <KaoyanTodayRoute data={data} />;
      if (page.id === "trend") return <KaoyanTrendsRoute data={data} />;
      if (page.id === "weak") return <KaoyanWeaknessRoute data={data} hash={hash} />;
    }
    return <EmptyView page={page} />;
  }
  if (page.kind === "skills") {
    return desktopBridge() ? <KaoyanSkillsRoute data={data} hash={hash} /> : <MissingPage />;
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
      <AppShell onScheme={toggle} />
    </SchemeContext.Provider>
  );
}

function AppShell({ onScheme }: { onScheme: () => void }) {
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
  const accent = useAccent(scheme);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const viewRef = useRef<HTMLDivElement>(null);
  const placeBefore = useRef<FoldPlace | null>(null);
  const sidebar = useSidebar(desktop, narrow, () => {
    placeBefore.current = foldPlace(viewRef.current, navRef.current);
  });
  useFoldGlide(viewRef, navRef, sidebar.hidden ? "hidden" : sidebar.rail ? "rail" : "open", placeBefore);
  const drawer = useNavDrawer({ navRef, toggleRef, narrow, held: sidebar.editing });
  const navHidden = narrow ? !drawer.open : sidebar.hidden;
  const largeTitle = useLargeTitle(hash);
  usePageMotion(viewRef, hash);
  useEffect(() => {
    // 笔记页带着整个编辑器。首屏画完再备好，第一次点开笔记不用等。
    const timer = window.setTimeout(LibraryRoute.prepare, 500);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    document.title = title ? `${title} ${APP_NAME}` : APP_NAME;
  }, [title]);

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
      <div className={desktop ? (sidebar.rail ? "shell desktop is-rail" : "shell desktop") : "shell"} data-folded={sidebar.hidden ? "" : undefined} data-scrolled={largeTitle.scrolled ? "" : undefined}>
        <TopBar
          toggleRef={toggleRef}
          hash={hash}
          title={title}
          section={sectionTitle(page?.id)}
          largeTitle={largeTitle}
          narrow={narrow}
          sidebar={sidebar}
          navHidden={navHidden}
          drawerOpen={drawer.open}
          onToggleDrawer={drawer.toggle}
          onSearch={search.openSearch}
          onScheme={onScheme}
        >
          {desktop && study && data.load?.kind === "ready" ? (
            <>
              <span className="local-data"><Icon id="db" />{data.refreshing ? "正在刷新" : "本地数据"}</span>
              <button type="button" className="tool" aria-label="刷新考研题库" title="刷新考研题库" disabled={data.refreshing} onClick={() => void data.reload(true)}>
                <Icon id="refresh" size={18} />
              </button>
            </>
          ) : null}
        </TopBar>
        <div className="body">
          <SideNav
            navRef={navRef}
            hash={hash}
            page={page}
            sidebar={sidebar}
            showHome={personalHome}
            hidden={navHidden}
            drawerOpen={narrow && drawer.open}
            onLeave={drawer.dismiss}
            onSearch={search.openSearch}
          />
          {narrow ? <div className={drawer.open ? "scrim is-on" : "scrim"} aria-hidden="true" /> : null}
          {narrow ? <div className="edge-grab" data-edge-grab aria-hidden="true" /> : null}
          <main id="content" tabIndex={-1}>
            <div ref={viewRef} className="view">
              {bridge ? <MirrorNotice bridge={bridge} /> : null}
              <ErrorBoundary key={page?.id ?? "missing"}>
                <PageView data={data} page={page} hash={hash} accent={accent} />
              </ErrorBoundary>
            </div>
          </main>
          {narrow && desktop && data.load?.kind === "ready" && studyPages.some((id) => id === page?.id) ? (
            <nav className="study-dock" inert={drawer.open} aria-label="快速切换复习视图">
              {studyPages.map((id) => (
                <NavLink key={id} id={id} page={page} hash={hash} sidebar={sidebar} />
              ))}
            </nav>
          ) : null}
        </div>
      </div>
    </PageProvider>
  );
}
