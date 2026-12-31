import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ApiError } from "../api/http";
import { onPagesChanged } from "../api/pages";
import { createSnapshot, listSnapshots, loadSnapshot, restoreSnapshot } from "../api/snapshots";
import type { PageBlock, SnapshotDetail, SnapshotHead } from "@workbench/domain";
import { PageIcon, pageIconLabel } from "./page-icon";
import { pageLabel, taipeiMinute } from "./page-tree";
import { DialogCancel, Modal } from "../ui/dialog";

function sourceLabel(source: SnapshotHead["source"]): string {
  switch (source) {
    case "auto":
      return "自动";
    case "manual":
      return "手动";
  }
}

function collectText(value: unknown): string {
  if (typeof value === "string") {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(collectText).join("");
  }
  if (typeof value !== "object" || value === null) {
    return "";
  }
  const record = value as Record<string, unknown>;
  if (record.type === "pageMention") {
    return "";
  }
  const text = typeof record.text === "string" ? record.text : "";
  return text + (record.content !== undefined ? collectText(record.content) : "");
}

function blockText(block: PageBlock): string {
  if (block.type === "databaseBlock") {
    return "数据库";
  }
  return collectText(block.content);
}

async function readSnapshot(pageId: string, snapshotId: string): Promise<SnapshotDetail> {
  const first = await loadSnapshot(pageId, snapshotId);
  const blocks = [...first.blocks];
  let cursor = first.nextCursor;
  for (let hop = 0; hop < 4 && cursor; hop += 1) {
    const page = await loadSnapshot(pageId, snapshotId, cursor);
    blocks.push(...page.blocks);
    cursor = page.nextCursor;
  }
  return { ...first, blocks, nextCursor: cursor };
}

function VersionPreview({ detail }: { detail: SnapshotDetail }) {
  return (
    <div className="history-preview">
      {detail.title === null ? (
        <p>这一版没有留下标题和图标</p>
      ) : (
        <p className="history-heading">
          <PageIcon name={detail.icon} />
          <span>{pageLabel(detail.title)}</span>
          <span className="history-icon-name">{pageIconLabel(detail.icon)}</span>
        </p>
      )}
      {detail.blocks.map((block) => (
        <p key={block.id}>{blockText(block)}</p>
      ))}
    </div>
  );
}

export function HistoryButton({
  pageId,
  onRestored,
  beforeRestore,
}: {
  pageId: string;
  onRestored: () => Promise<void>;
  beforeRestore?: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (wasOpen.current && !open) {
      buttonRef.current?.focus();
    }
    wasOpen.current = open;
  }, [open]);
  return (
    <>
      <button ref={buttonRef} type="button" className="ghost" onClick={() => setOpen(true)}>
        历史
      </button>
      {open ? createPortal(<HistoryDialog pageId={pageId} onClose={() => setOpen(false)} onRestored={onRestored} beforeRestore={beforeRestore} />, document.body) : null}
    </>
  );
}

function HistoryDialog({
  pageId,
  onClose,
  onRestored,
  beforeRestore,
}: {
  pageId: string;
  onClose: () => void;
  onRestored: () => Promise<void>;
  beforeRestore?: () => Promise<void>;
}) {
  const [rows, setRows] = useState<SnapshotHead[] | null>(null);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [failed, setFailed] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [preview, setPreview] = useState<SnapshotDetail | null>(null);
  const [confirm, setConfirm] = useState<SnapshotDetail | null>(null);
  const [busy, setBusy] = useState(false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const moreLock = useRef(false);
  const seq = useRef(0);

  useEffect(() => {
    let alive = true;
    setFailed(false);
    setNextCursor(null);
    const load = () => {
      const ticket = ++seq.current;
      listSnapshots(pageId).then(
        (next) => {
          if (alive && ticket === seq.current) {
            setRows(next.snapshots);
            setNextCursor(next.nextCursor);
            setFailed(false);
          }
        },
        () => {
          if (alive && ticket === seq.current) {
            setFailed(true);
          }
        },
      );
    };
    load();
    const stop = onPagesChanged(load);
    return () => {
      alive = false;
      stop();
    };
  }, [pageId, attempt]);

  async function save() {
    if (busy) {
      return;
    }
    setBusy(true);
    setNotice(null);
    setProblem(null);
    try {
      await beforeRestore?.();
      const saved = await createSnapshot(pageId, "manual");
      if (!saved.saved) {
        setNotice("没有新的改动");
      }
      const next = await listSnapshots(pageId);
      setRows(next.snapshots);
      setNextCursor(next.nextCursor);
    } catch {
      setProblem("没能保存版本");
    } finally {
      setBusy(false);
    }
  }

  async function older() {
    if (moreLock.current || nextCursor === null) {
      return;
    }
    moreLock.current = true;
    setLoadingOlder(true);
    setProblem(null);
    try {
      const next = await listSnapshots(pageId, nextCursor);
      setRows((current) => (current === null ? next.snapshots : [...current, ...next.snapshots]));
      setNextCursor(next.nextCursor);
    } catch {
      setProblem("没能读取更早的版本");
    } finally {
      moreLock.current = false;
      setLoadingOlder(false);
    }
  }

  async function show(id: string) {
    setProblem(null);
    try {
      setPreview(await readSnapshot(pageId, id));
    } catch {
      setProblem("没能读取这一版");
    }
  }

  async function askRestore(id: string) {
    setProblem(null);
    try {
      setConfirm(preview?.id === id ? preview : await readSnapshot(pageId, id));
    } catch {
      setProblem("没能读取这一版");
    }
  }

  async function restore(detail: SnapshotDetail) {
    if (busy) {
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      if (beforeRestore) {
        await beforeRestore();
      }
      await restoreSnapshot(pageId, detail.id);
      await onRestored();
      setConfirm(null);
      const next = await listSnapshots(pageId);
      setRows(next.snapshots);
      setNextCursor(next.nextCursor);
    } catch (error) {
      setProblem(error instanceof ApiError && error.status === 409 ? "内联库或附件与当前页面不一致，已暂停恢复。" : "没能恢复");
    } finally {
      setBusy(false);
    }
  }

  return (
    <Modal title="历史" onClose={onClose}>
      <div className="dialog-actions history-actions">
        <button type="button" className="ghost" disabled={busy} onClick={() => void save()}>
          保存版本
        </button>
      </div>
      {notice ? <p role="status">{notice}</p> : null}
      {problem ? <p role="alert">{problem}</p> : null}
      {rows === null && !failed ? <p role="status" className="loading">正在读取</p> : null}
      {failed ? (
        <p role="alert">
          没能读取历史。
          <button type="button" className="ghost" onClick={() => setAttempt((value) => value + 1)}>
            重试
          </button>
        </p>
      ) : null}
      {rows !== null && rows.length === 0 ? <p>还没有历史版本</p> : null}
      {rows !== null && rows.length > 0 ? (
        <ul className="history-list">
          {rows.map((row) => (
            <li key={row.id}>
              <span className="history-time">{taipeiMinute(row.createdAt)}</span>
              <span>{sourceLabel(row.source)}</span>
              <button type="button" className="ghost" onClick={() => void show(row.id)}>
                预览
              </button>
              <button type="button" className="ghost" disabled={busy} onClick={() => void askRestore(row.id)}>
                恢复这一版
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      {nextCursor ? (
        <div className="dialog-actions history-actions history-more">
          <button type="button" className="ghost hit" disabled={busy || loadingOlder} onClick={() => void older()}>
            更早的版本
          </button>
        </div>
      ) : null}
      {preview ? <VersionPreview detail={preview} /> : null}
      {confirm ? (
        <Modal title="恢复这一版" onClose={() => setConfirm(null)}>
          {confirm.title === null ? (
            <p>这一版没有留下标题和图标，恢复只会替换正文。</p>
          ) : (
            <>
              <div className="history-heading">
                <PageIcon name={confirm.icon} />
                <span>{pageLabel(confirm.title)}</span>
                <span className="history-icon-name">{pageIconLabel(confirm.icon)}</span>
              </div>
              <p>恢复会用这一版替换现在的标题、图标和正文</p>
            </>
          )}
          <div className="dialog-actions">
            <DialogCancel />
            <button type="button" className="ghost" disabled={busy} onClick={() => void restore(confirm)}>
              恢复
            </button>
          </div>
        </Modal>
      ) : null}
    </Modal>
  );
}
