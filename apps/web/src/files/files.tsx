import { desktopBridge } from "../platform/desktop";
import { EmptyState } from "../ui/empty-state";
import { useEffect, useRef, useState, type ChangeEvent, type DragEvent as ReactDragEvent } from "react";
import { deleteStoredFile, fileContentPath, loadAllFiles, type LibraryFile } from "../api/files";
import { ApiError } from "../api/http";
import { filesFileId } from "../platform/nav";
import { editedLabel } from "../pages/page-tree";
import { UploadJobList, fileKindLabel, filesFromTransfer, formatBytes, useUploadQueue } from "./uploads";
import { Dialog, DialogCancel } from "../ui/dialog";

export function FilesPage({ hash }: { hash: string }) {
  const currentId = filesFileId(hash);
  const [rows, setRows] = useState<LibraryFile[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [pending, setPending] = useState<LibraryFile | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const listGen = useRef(0);
  const now = Date.now();
  const queue = useUploadQueue(null, () => {
    void reload().catch(() => setFailed(true));
  });

  async function reload() {
    const gen = ++listGen.current;
    const next = await loadAllFiles();
    if (gen !== listGen.current) {
      return;
    }
    setRows(next);
    setFailed(false);
  }

  useEffect(() => {
    let alive = true;
    const gen = ++listGen.current;
    loadAllFiles().then(
      (next) => {
        if (alive && gen === listGen.current) {
          setRows(next);
          setFailed(false);
        }
      },
      () => {
        if (alive && gen === listGen.current) {
          setFailed(true);
        }
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    const onPaste = (event: ClipboardEvent) => {
      const target = event.target;
      if (target instanceof Element && target.closest("input, textarea, dialog, [contenteditable='true']")) {
        return;
      }
      const files = filesFromTransfer(event.clipboardData);
      if (files.length === 0) {
        return;
      }
      event.preventDefault();
      queue.enqueue(files);
    };
    document.addEventListener("paste", onPaste);
    return () => document.removeEventListener("paste", onPaste);
  }, [queue.enqueue]);

  function onDragOver(event: ReactDragEvent<HTMLDivElement>) {
    if (filesFromTransfer(event.dataTransfer).length === 0 && !event.dataTransfer.types.includes("Files")) {
      return;
    }
    event.preventDefault();
  }

  function onDrop(event: ReactDragEvent<HTMLDivElement>) {
    const files = filesFromTransfer(event.dataTransfer);
    if (files.length === 0) {
      return;
    }
    event.preventDefault();
    queue.enqueue(files);
  }

  function onPick(event: ChangeEvent<HTMLInputElement>) {
    const files = event.target.files;
    if (files && files.length > 0) {
      queue.enqueue(files);
    }
    event.target.value = "";
  }

  async function onDelete(file: LibraryFile) {
    setBusyId(file.id);
    setActionError(null);
    setPending(null);
    try {
      await deleteStoredFile(file.id);
    } catch (error) {
      setActionError(error instanceof ApiError && error.status === 409 ? "页面、历史版本或数据库仍在使用这个文件，已暂停删除。" : "没能删除");
      setBusyId(null);
      return;
    }
    setRows((current) => (current ? current.filter((row) => row.id !== file.id) : current));
    setBusyId(null);
    try {
      await reload();
    } catch {
      setFailed(true);
    }
  }

  const uploadButton = (
    <>
      <input ref={inputRef} type="file" multiple hidden onChange={onPick} />
      <button type="button" className="primary hit" onClick={() => inputRef.current?.click()}>
        上传
      </button>
    </>
  );

  return (
    <div className="sheet library-sheet" onDragOver={onDragOver} onDrop={onDrop}>
      <div className="library-head">
        <h1>{desktopBridge() ? "文件库" : "资料库"}</h1>
        {rows !== null && rows.length > 0 ? uploadButton : null}
      </div>
      <UploadJobList jobs={queue.jobs} />
      {rows === null && !failed ? <p role="status" className="loading">正在读取</p> : null}
      {failed ? (
        <p role="alert">
          没能读取资料库。
          <a
            href="#/files"
            onClick={(event) => {
              event.preventDefault();
              setFailed(false);
              setRows(null);
              void reload().catch(() => setFailed(true));
            }}
          >
            重试
          </a>
        </p>
      ) : null}
      {actionError ? <p role="alert">{actionError}</p> : null}
      {rows !== null && rows.length === 0 ? (
        <EmptyState icon="files" title="还没有文件" detail="把文件拖到这里，或上传 PDF、图片和文档。">
          {uploadButton}
        </EmptyState>
      ) : null}
      {failed && rows === null ? <div className="files-empty">{uploadButton}</div> : null}
      {rows !== null && rows.length > 0 ? (
        <table className="pages">
          <thead>
            <tr>
              <th scope="col">名称</th>
              <th scope="col">类型</th>
              <th scope="col" className="num">
                大小
              </th>
              <th scope="col" className="num">
                上次编辑时间
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((file) => (
              <tr key={file.id} aria-current={file.id === currentId ? "true" : undefined} className={file.id === currentId ? "is-current" : undefined}>
                <td>
                  <div className="name-cell file-name">
                    <span>{file.name}</span>
                    <span className="file-actions">
                      <a className="hit" href={fileContentPath(file.id)} download={file.name}>
                        下载
                      </a>
                      <button type="button" className="ghost hit" disabled={busyId === file.id} onClick={() => setPending(file)}>
                        删除
                      </button>
                    </span>
                  </div>
                </td>
                <td>{fileKindLabel(file.contentType)}</td>
                <td className="num">{formatBytes(file.byteCount)}</td>
                <td className="num">{editedLabel(file.updatedAt, now)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      ) : null}
      {pending ? (
        <ConfirmDelete name={pending.name} onCancel={() => setPending(null)} onConfirm={() => void onDelete(pending)} />
      ) : null}
    </div>
  );
}

function ConfirmDelete({ name, onCancel, onConfirm }: { name: string; onCancel: () => void; onConfirm: () => void }) {
  return (
    <Dialog aria-labelledby="delete-file-title" onDismiss={onCancel}>
      <h2 id="delete-file-title">删除文件</h2>
      <p>删除「{name}」后，资料库里不再显示。正在使用的文件会保留。</p>
      <div className="dialog-actions">
        <DialogCancel className="ghost hit" />
        <button type="button" className="ghost hit danger" onClick={onConfirm}>
          删除
        </button>
      </div>
    </Dialog>
  );
}
