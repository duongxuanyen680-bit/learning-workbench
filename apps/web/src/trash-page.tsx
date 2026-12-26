import { TRASH_RETENTION_MS, type TrashBlock, type TrashPage as TrashPageData } from "@workbench/domain";
import { useEffect, useRef, useState } from "react";
import { loadAllTrash, purgePage, purgeTrashBlock, restorePage, restoreTrashBlock } from "./api";
import { usePages } from "./page-store";
import { deletedClock, pageLabel, remainingDays } from "./page-tree";

type TrashEntry = {
  kind: "page" | "block";
  id: string;
  title: string;
  deletedAt: string;
  pageTitle: string;
};

function trashEntries(loaded: { pages: TrashPageData[]; blocks: TrashBlock[] }): TrashEntry[] {
  const pages = loaded.pages.map((page) => ({ kind: "page" as const, id: page.id, title: page.title, deletedAt: page.deletedAt, pageTitle: "" }));
  const blocks = loaded.blocks.map((block) => ({
    kind: "block" as const,
    id: block.id,
    title: block.title,
    deletedAt: block.deletedAt,
    pageTitle: block.pageTitle,
  }));
  return [...pages, ...blocks].sort((left, right) => {
    if (left.deletedAt !== right.deletedAt) {
      return left.deletedAt < right.deletedAt ? 1 : -1;
    }
    return left.id < right.id ? -1 : 1;
  });
}

export function TrashPage() {
  const store = usePages();
  const [rows, setRows] = useState<TrashEntry[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pending, setPending] = useState<TrashEntry | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const now = Date.now();

  async function reload() {
    const next = await loadAllTrash();
    setRows(trashEntries(next));
    setFailed(false);
  }

  useEffect(() => {
    let alive = true;
    loadAllTrash().then(
      (next) => {
        if (alive) {
          setRows(trashEntries(next));
        }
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
  }, []);

  async function onRestore(id: string) {
    setBusyId(id);
    setActionError(null);
    try {
      await (rows?.find((item) => item.id === id)?.kind === "block" ? restoreTrashBlock(id) : restorePage(id));
      await store.refresh();
      await reload();
    } catch {
      setActionError("没能恢复页面");
    } finally {
      setBusyId(null);
    }
  }

  async function onPurge(id: string) {
    setBusyId(id);
    setActionError(null);
    setPending(null);
    try {
      await (pending?.kind === "block" ? purgeTrashBlock(id) : purgePage(id));
      await reload();
    } catch {
      setActionError("没能彻底删除");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <div className="sheet library-sheet">
      <h1>垃圾箱</h1>
      <p className="note trash-note">超过 {TRASH_RETENTION_MS / (24 * 60 * 60 * 1000)} 天会自动彻底删除</p>
      {rows === null && !failed ? <p role="status">正在读取</p> : null}
      {failed ? <p role="alert">没能读取垃圾箱</p> : null}
      {actionError ? <p role="alert">{actionError}</p> : null}
      {rows !== null && rows.length === 0 ? <p className="note">垃圾箱是空的</p> : null}
      {rows !== null && rows.length > 0 ? (
        <table className="pages">
          <thead>
            <tr>
              <th scope="col">页面</th>
              <th scope="col">删除时间</th>
              <th scope="col">剩余天数</th>
              <th scope="col" className="row-actions">操作</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((page) => {
              const label = pageLabel(page.title);
              return (
                <tr key={`${page.kind}:${page.id}`}>
                  <td>
                    {label}
                    {page.kind === "block" && page.pageTitle !== "" ? <span className="when"> {pageLabel(page.pageTitle)}</span> : null}
                  </td>
                  <td className="when">{deletedClock(page.deletedAt)}</td>
                  <td className="when">{remainingDays(page.deletedAt, now)} 天</td>
                  <td className="row-actions">
                    <button type="button" className="ghost" disabled={busyId === page.id} onClick={() => void onRestore(page.id)}>
                      恢复
                    </button>
                    <button type="button" className="ghost" disabled={busyId === page.id} onClick={() => setPending(page)}>
                      彻底删除
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      ) : null}
      {pending ? (
        <ConfirmPurge
          label={pageLabel(pending.title)}
          withPages={pending.kind === "page"}
          onCancel={() => setPending(null)}
          onConfirm={() => void onPurge(pending.id)}
        />
      ) : null}
    </div>
  );
}

function ConfirmPurge({
  label,
  withPages,
  onCancel,
  onConfirm,
}: {
  label: string;
  withPages: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) {
      return;
    }
    dialog.showModal();
    return () => {
      dialog.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-labelledby="purge-title"
      onCancel={(event) => {
        event.preventDefault();
        onCancel();
      }}
    >
      <h2 id="purge-title">彻底删除</h2>
      <p>彻底删除「{label}」后不能恢复。{withPages ? "下面的页面会一起删掉。" : null}</p>
      <div className="dialog-actions">
        <button type="button" className="ghost" onClick={onCancel}>
          取消
        </button>
        <button type="button" className="ghost" onClick={onConfirm}>
          彻底删除
        </button>
      </div>
    </dialog>
  );
}

