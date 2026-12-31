import { useEffect, useState } from "react";
import { loadModules, type ModuleView } from "../api/settings";
import { RecentPages } from "../pages/sidebar-pages";

const DEMO_CARDS = [
  { title: "待整理的笔记", note: "先记下，再归类" },
  { title: "本周要看的材料", note: "还没开始" },
  { title: "想搞懂的一处", note: "先标出来" },
  { title: "稍后回看", note: "先放在这里" },
] as const;

/** 地址带 ?demo=1 时，首页显示示例卡片。 */
export function showDemoCards(): boolean {
  return new URLSearchParams(window.location.search).get("demo") === "1";
}

export function HomeBoard({ label }: { label: string }) {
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
