import { useEffect, useRef, useState } from "react";
import { listBacklinks, onPagesChanged } from "./api/pages";
import type { Backlink } from "@workbench/domain";
import { pageLabel } from "./page-tree";

function pageHref(id: string): string {
  return `#/library/${encodeURIComponent(id)}`;
}

export function Backlinks({ pageId }: { pageId: string }) {
  const [items, setItems] = useState<Backlink[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const seq = useRef(0);

  useEffect(() => {
    let alive = true;
    const ticket = ++seq.current;
    setFailed(false);
    const apply = (next: Backlink[]) => {
      if (!alive || ticket !== seq.current) {
        return;
      }
      setItems(next);
      setFailed(false);
    };
    const fail = () => {
      if (!alive || ticket !== seq.current) {
        return;
      }
      setFailed(true);
    };
    listBacklinks(pageId).then(apply, fail);
    const stop = onPagesChanged(() => {
      const refresh = ++seq.current;
      listBacklinks(pageId).then(
        (next) => {
          if (!alive || refresh !== seq.current) {
            return;
          }
          setItems(next);
          setFailed(false);
        },
        () => {
          if (!alive || refresh !== seq.current) {
            return;
          }
          setFailed(true);
        },
      );
    });
    return () => {
      alive = false;
      stop();
    };
  }, [pageId, attempt]);

  return (
    <section className="backlinks" aria-label="反向链接">
      <h2 className="backlink-title">反向链接</h2>
      {items === null && !failed ? <p role="status" className="loading">正在读取</p> : null}
      {failed ? (
        <p role="alert">
          没能读取反向链接。
          <button type="button" className="ghost" onClick={() => setAttempt((value) => value + 1)}>
            重试
          </button>
        </p>
      ) : null}
      {items !== null && items.length === 0 ? <p className="note">还没有页面提到这里</p> : null}
      {items !== null && items.length > 0 ? (
        <ul className="backlink-list">
          {items.map((item) => (
            <li key={item.pageId}>
              <a href={pageHref(item.pageId)}>{pageLabel(item.title)}</a>
              {item.snippet !== "" ? <p className="backlink-snippet">{item.snippet}</p> : null}
            </li>
          ))}
        </ul>
      ) : null}
    </section>
  );
}
