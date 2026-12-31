import { useState } from "react";
import { desktopBridge } from "../platform/desktop";
import { Icon, type IconId } from "../ui/icon";
import { RecentPages } from "../pages/sidebar-pages";
import { usePages } from "../pages/page-store";
import { pageHref, type ShellPage } from "../platform/nav";

export function PersonalStart() {
  const store = usePages();
  const [state, setState] = useState<"idle" | "creating" | "failed">("idle");

  async function createNote() {
    setState("creating");
    try {
      const page = await store.create(null, true);
      window.location.hash = pageHref(page.id);
    } catch {
      setState("failed");
    }
  }

  const routes: [ShellPage["id"] & IconId, string, string][] = [
    ["files", "文件库", "上传文件或阅读 PDF"],
    ["html", "网页展台", "打开本地 HTML 资料"],
    ["today", "连接考研题库", "连接后，直接从今天的复习任务开始"],
  ];
  if (desktopBridge()) routes.push(["settings", "快速设置", "一键检查备份和题库，或连接 AI 助手"]);

  return (
    <div className="sheet personal-start">
      <h1>开始使用</h1>
      <section className="study-hero">
        <div>
          <div className="study-kicker"><Icon id="library" />个人空间</div>
          <h2>写一页笔记</h2>
          <div className="study-actions">
            <button type="button" className="primary hit" onClick={() => void createNote()} disabled={state === "creating"}>
              {state === "creating" ? "正在新建" : "新建笔记"} <Icon id="arrow" />
            </button>
            <a className="ghost hit" href="#/library">查看笔记</a>
          </div>
          {state === "failed" ? <p role="alert">没能新建笔记，请重试</p> : null}
        </div>
      </section>
      {routes.map(([route, label, detail]) => (
        <a className="study-row" key={route} href={"#/" + route}>
          <Icon id={route} size={20} />
          <span>{label}<small>{detail}</small></span>
          <Icon id="right" />
        </a>
      ))}
      <RecentPages empty={null} />
    </div>
  );
}
