import { useContext, type ReactNode, type RefObject } from "react";
import { APP_NAME } from "@workbench/domain";
import { desktopBridge } from "../platform/desktop";
import { SchemeContext } from "../ui/appearance";
import { Icon } from "../ui/icon";
import { useTrail, type LargeTitle } from "./chrome";
import type { Sidebar } from "./sidebar";

/** 顶栏。children 放在右侧工具的最前面。 */
export function TopBar({
  toggleRef,
  hash,
  title,
  section,
  largeTitle,
  narrow,
  sidebar,
  navHidden,
  drawerOpen,
  onToggleDrawer,
  onSearch,
  onScheme,
  children,
}: {
  toggleRef: RefObject<HTMLButtonElement | null>;
  hash: string;
  title: string;
  section: string | null;
  largeTitle: LargeTitle;
  narrow: boolean;
  sidebar: Sidebar;
  navHidden: boolean;
  drawerOpen: boolean;
  onToggleDrawer: () => void;
  onSearch: () => void;
  onScheme: () => void;
  children?: ReactNode;
}) {
  const desktop = desktopBridge() !== null;
  const scheme = useContext(SchemeContext);
  const trail = useTrail(hash);
  const foldLabel = sidebar.compact ? "展开侧栏" : "收起侧栏";
  return (
    <header className="top">
      <span className="rule rule-x" data-rule="top" />
      <button
        ref={toggleRef}
        type="button"
        className="nav-toggle"
        hidden={!narrow}
        aria-expanded={drawerOpen}
        aria-label={drawerOpen ? "关闭侧栏" : "打开侧栏"}
        aria-controls="nav"
        onClick={onToggleDrawer}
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
        {children}
        {!desktop || navHidden ? (
          <button type="button" className="tool" aria-label="打开搜索" title="搜索（Ctrl K）" onClick={onSearch}>
            <Icon id="search" size={18} />
          </button>
        ) : null}
        <button type="button" className="tool" aria-label={scheme === "dark" ? "切换为浅色" : "切换为深色"} title={scheme === "dark" ? "切换为浅色" : "切换为深色"} onClick={onScheme}>
          <Icon id={scheme === "dark" ? "sun" : "moon"} size={18} />
        </button>
      </div>
    </header>
  );
}
