import { useEffect, useState } from "react";
import { EmptyState } from "../ui/empty-state";
import { authBadgeLabel, matchingEntries, useHtmlStand, type Stand } from "./html-stand-data";
import { StandReader } from "./html-stand-reader";

function StandList({ stand }: { stand: Stand }) {
  const [search, setSearch] = useState("");
  const [activeGroup, setActiveGroup] = useState("");
  const groups = [...new Set(stand.entries.map((entry) => entry.group))].filter((group) => group !== "").sort((a, b) => a.localeCompare(b));
  const visibleEntries = matchingEntries(stand.entries, activeGroup, search);
  return (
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

      {stand.loading ? (
        <p className="note loading" role="status">正在读取展台清单</p>
      ) : visibleEntries.length === 0 ? (
        <p className="note">还没有匹配的 HTML 项目</p>
      ) : (
        <ul className="html-stand-list" data-html-entry-list>
          {visibleEntries.map((entry) => {
            const isSelected = entry.id === stand.selected?.id;
            return (
              <li key={entry.id} data-entry-id={entry.id} data-favorite={entry.favorite ? "true" : "false"}>
                <button
                  type="button"
                  className={isSelected ? "html-stand-item is-selected" : "html-stand-item"}
                  aria-current={isSelected ? "true" : undefined}
                  onClick={() => stand.select(entry)}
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
                          className={stand.file === file ? "html-stand-subfile is-selected" : "html-stand-subfile"}
                          onClick={() => stand.openFile(file)}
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
  );
}

export function HtmlStandPage() {
  const stand = useHtmlStand();
  const { error, selected } = stand;
  const [fullscreen, setFullscreen] = useState(false);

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

  const registration = (
    <div className="html-stand-actions">
      <button type="button" className="primary hit" onClick={() => void stand.register("file")}>
        登记文件
      </button>
      <button type="button" className="ghost hit" onClick={() => void stand.register("directory")}>
        登记目录
      </button>
    </div>
  );

  if (!stand.entries.length) {
    return (
      <div className="page html-stand" data-html-stand>
        <h1>展台</h1>
        {error ? <p role="alert">{error} <button type="button" className="ghost hit" onClick={() => void stand.retry()}>重新读取</button></p> : null}
        {stand.loading ? <p className="note" role="status">正在读取展台清单</p> : (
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
        <StandList stand={stand} />
        <section className="html-stand-reader" aria-label="HTML 阅读区" data-fullscreen={fullscreen ? "true" : "false"}>
          {selected === null ? (
            <div className="html-stand-empty">
              <p className="note">登记一个本地 HTML 文件或目录后，就可以在这里直接阅读。</p>
            </div>
          ) : (
            <StandReader stand={stand} entry={selected} fullscreen={fullscreen} onFullscreen={setFullscreen} />
          )}
        </section>
      </div>
    </div>
  );
}
