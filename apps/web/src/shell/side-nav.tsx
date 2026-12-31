import { Fragment, type RefObject } from "react";
import { SidebarPages } from "../pages/sidebar-pages";
import { desktopBridge } from "../platform/desktop";
import { desktopLabel, hrefFor, pages, type ShellPage } from "../platform/nav";
import { ErrorBoundary } from "../ui/error-boundary";
import { Icon, type IconId } from "../ui/icon";
import { linkCurrent } from "./app-route";
import type { Sidebar } from "./sidebar";

/** 桌面版的一个页面入口。侧栏和窄屏底部的快速切换都用它。 */
export function NavLink({ id, page, hash, sidebar }: { id: ShellPage["id"] & IconId; page: ShellPage | null; hash: string; sidebar: Sidebar }) {
  const item = pages.find((candidate) => candidate.id === id);
  if (!item) return null;
  const current = sidebar.rail || !sidebar.visible("tree") ? item.id === page?.id : linkCurrent(item, page, hash);
  return (
    <a
      href={hrefFor(item)}
      aria-current={current ? "page" : undefined}
      title={sidebar.rail ? desktopLabel(item) : undefined}
      aria-label={sidebar.rail || id === "html" ? desktopLabel(item) : undefined}
    >
      <Icon id={id} size={sidebar.rail ? 20 : 16} />
      {sidebar.rail ? null : id === "html" ? item.label : desktopLabel(item)}
    </a>
  );
}

export function SideNav({
  navRef,
  hash,
  page,
  sidebar,
  showHome,
  hidden,
  drawerOpen,
  onLeave,
  onSearch,
}: {
  navRef: RefObject<HTMLElement | null>;
  hash: string;
  page: ShellPage | null;
  sidebar: Sidebar;
  /** 还没连考研数据时，单独给首页一个入口。 */
  showHome: boolean;
  hidden: boolean;
  drawerOpen: boolean;
  onLeave: () => void;
  onSearch: () => void;
}) {
  const desktop = desktopBridge() !== null;
  const settings = pages.find((item) => item.id === "settings");
  const navLink = (id: ShellPage["id"] & IconId) => <NavLink key={id} id={id} page={page} hash={hash} sidebar={sidebar} />;
  return (
    <nav
      id="nav"
      className={drawerOpen ? "side is-open" : "side"}
      ref={navRef}
      aria-label="页面"
      aria-hidden={hidden || undefined}
      inert={hidden || undefined}
      onClick={(event) => {
        const target = event.target;
        if (!(target instanceof Element) || !target.closest("a, [data-nav]")) {
          return;
        }
        onLeave();
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) {
          return;
        }
        document.getElementById("content")?.focus({ preventScroll: true });
      }}
    >
      <span className="rule rule-y" data-rule="side" />
      {desktop ? (
        <div className="side-search">
          <button type="button" className="navish nav-search" aria-label="搜索笔记和文件" title={sidebar.rail ? "搜索（Ctrl K）" : undefined} onClick={onSearch}>
            <Icon id="search" size={sidebar.rail ? 20 : 16} />
            {sidebar.rail ? null : <>搜索<kbd>Ctrl K</kbd></>}
          </button>
        </div>
      ) : null}
      <div className="side-scroll">
        {desktop ? (
          <>
            {showHome ? navLink("home") : null}
            {sidebar.links("study", navLink)}
            {sidebar.links("personal", navLink)}
            <ErrorBoundary label="笔记目录出错了">
              <SidebarPages hash={hash} showTree={page?.id === "library"} renderGroup={sidebar.group} />
            </ErrorBoundary>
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
                <ErrorBoundary label="资料树出错了">
                  <SidebarPages hash={hash} />
                </ErrorBoundary>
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
  );
}
