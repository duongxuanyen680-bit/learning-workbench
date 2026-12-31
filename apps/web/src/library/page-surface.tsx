import { REFUSALS, type LivePage, type PageDatabaseLink } from "@workbench/domain";
import { useEffect, useState } from "react";
import { loadPageBlocks } from "../api/blocks";
import { createDatabase, loadPageDatabaseLink } from "../api/databases";
import { ApiError } from "../api/http";
import { DatabaseTable } from "../database/database-table";
import { PageEditor } from "../editor/editor";
import { requireSaved } from "../pages/editor-save";
import { pageHref } from "../platform/nav";

/** 标题下面的内容：整页数据库、表里的一行，或普通正文。 */
export function PageSurface({
  page,
  pages,
  onTemplate,
}: {
  page: LivePage;
  pages: LivePage[];
  onTemplate?: (blockId: string) => void;
}) {
  const [link, setLink] = useState<PageDatabaseLink | null | undefined>(undefined);
  const [blockCount, setBlockCount] = useState<number | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    let alive = true;
    setLink(undefined);
    setBlockCount(null);
    setFailed(false);
    setProblem(null);
    Promise.all([loadPageDatabaseLink(page.id), loadPageBlocks(page.id)]).then(
      ([nextLink, blocks]) => {
        if (!alive) {
          return;
        }
        setLink(nextLink);
        setBlockCount(blocks.length);
      },
      () => {
        if (alive) {
          setFailed(true);
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [page.id, attempt]);

  async function convert() {
    if (busy) {
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      await requireSaved();
      const created = await createDatabase(page.id, "page");
      setLink({ role: "host", id: created.id, pageId: created.pageId, placement: "page" });
    } catch (error) {
      setProblem(error instanceof ApiError && error.message === REFUSALS.pageNotEmpty ? "这一页已经有内容，不能变成数据库" : "没能变成数据库");
    } finally {
      setBusy(false);
    }
  }

  if (failed) {
    return (
      <p role="alert">
        没能读取这一页。
        <button type="button" className="ghost" onClick={() => setAttempt((value) => value + 1)}>
          重试
        </button>
      </p>
    );
  }
  if (link === undefined || blockCount === null) {
    return <p role="status" className="loading">正在读取</p>;
  }
  if (link?.role === "host") {
    return <DatabaseTable databaseId={link.id} variant="page" />;
  }
  if (link?.role === "row") {
    return (
      <>
        <p className="note">
          <a href={pageHref(link.hostPageId)}>返回表格</a>
        </p>
        <PageEditor pageId={page.id} pages={pages} onTemplate={onTemplate} />
      </>
    );
  }
  if (link?.role === "inline") {
    return <PageEditor pageId={page.id} pages={pages} onTemplate={onTemplate} />;
  }
  return (
    <>
      {problem ? <p role="alert">{problem}</p> : null}
      {blockCount === 0 ? (
        <p className="note">
          <button type="button" className="ghost" disabled={busy} onClick={() => void convert()}>
            变成数据库
          </button>
        </p>
      ) : null}
      <PageEditor pageId={page.id} pages={pages} onTemplate={onTemplate} />
    </>
  );
}
