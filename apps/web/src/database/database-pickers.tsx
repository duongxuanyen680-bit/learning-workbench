// 给单元格选值的对话框，以及导入 CSV。
import type { DatabaseProperty, PublicCell } from "@workbench/domain";
import { useState, useEffect, useRef } from "react";
import { loadDatabaseRows, importDatabaseCsv } from "../api/databases";
import { pageLabel } from "../pages/page-tree";
import { Modal, DialogCancel } from "../ui/dialog";
import { GROUP_LABEL } from "./database-columns";
import { loadAllFiles, type LibraryFile } from "../api/files";
import { useCreate } from "../api/intents";

export function RelationDialog({
  property,
  value,
  onClose,
  onSave,
}: {
  property: DatabaseProperty;
  value: PublicCell | null;
  onClose: () => void;
  onSave: (ids: string[]) => Promise<void>;
}) {
  const targetId = property.relation?.targetDatabaseId ?? "";
  const [items, setItems] = useState<{ id: string; title: string }[] | null>(null);
  const [more, setMore] = useState(false);
  const [initialOrder] = useState(() => {
    const ids: string[] = [];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === "object" && "pageId" in item && typeof item.pageId === "string") {
          ids.push(item.pageId);
        }
      }
    }
    return ids;
  });
  const [picked, setPicked] = useState<Set<string>>(() => new Set(initialOrder));
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (targetId === "") {
      setFailed("没能读取行");
      return;
    }
    let alive = true;
    async function load() {
      const collected: { id: string; title: string }[] = [];
      let cursor: string | null = null;
      let extra = false;
      for (let hop = 0; hop < 6 && collected.length < 200; hop += 1) {
        const page = await loadDatabaseRows(targetId, cursor, true);
        for (const item of page.rows) {
          if (collected.length >= 200) {
            break;
          }
          collected.push({ id: item.id, title: pageLabel(item.title) });
        }
        if (!page.nextCursor || collected.length >= 200) {
          extra = page.nextCursor !== null && collected.length >= 200;
          break;
        }
        cursor = page.nextCursor;
      }
      if (!alive) {
        return;
      }
      setItems(collected);
      setMore(extra);
    }
    load().catch(() => {
      if (alive) {
        setFailed("没能读取行");
      }
    });
    return () => {
      alive = false;
    };
  }, [targetId]);

  async function save() {
    if (!items) {
      return;
    }
    setBusy(true);
    setFailed(null);
    try {
      const kept = initialOrder.filter((id) => picked.has(id));
      const keptSet = new Set(kept);
      const added = items.filter((item) => picked.has(item.id) && !keptSet.has(item.id)).map((item) => item.id);
      await onSave([...kept, ...added]);
    } catch {
      setFailed("没能保存关联");
      setBusy(false);
    }
  }

  return (
    <Modal title={property.name} onClose={onClose}>
      {failed ? <p role="alert">{failed}</p> : null}
      <p className="note">勾上要连上的行。</p>
      {items === null && !failed ? <p className="note loading">正在读取</p> : null}
      {items && items.length === 0 ? <p className="note">还没有行</p> : null}
      <div className="db-choices">
        {items?.map((item) => (
          <label key={item.id} className="db-choice">
            <input
              className="db-check"
              type="checkbox"
              checked={picked.has(item.id)}
              onChange={(event) => {
                const on = event.currentTarget.checked;
                setPicked((current) => {
                  const next = new Set(current);
                  if (on) {
                    next.add(item.id);
                  } else {
                    next.delete(item.id);
                  }
                  return next;
                });
              }}
            />
            {item.title}
          </label>
        ))}
      </div>
      {more ? <p className="note">还有更多，这里先显示 200 行</p> : null}
      <div className="dialog-actions">
        <DialogCancel />
        <button type="button" className="ghost" disabled={busy || items === null} onClick={() => void save()}>
          保存
        </button>
      </div>
    </Modal>
  );
}

export function ChoiceDialog({
  property,
  value,
  onClose,
  onSave,
}: {
  property: DatabaseProperty;
  value: PublicCell | null;
  onClose: () => void;
  onSave: (value: string | string[] | null) => Promise<void>;
}) {
  const initial = Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  const [picked, setPicked] = useState<string[]>(initial);
  const [single, setSingle] = useState(typeof value === "string" ? value : "");
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const multi = property.type === "multi_select";

  async function save(next: string | string[] | null) {
    setBusy(true);
    setFailed(false);
    try {
      await onSave(next);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <Modal title={property.name} onClose={onClose}>
      {failed ? <p role="alert">没能保存这一格</p> : null}
      <div className="db-choices">
        {property.options.map((option) => (
          <label key={option.id} className="db-choice">
            <input
              type={multi ? "checkbox" : "radio"}
              name={property.id}
              checked={multi ? picked.includes(option.id) : single === option.id}
              onChange={() => {
                if (multi) {
                  setPicked((current) => (current.includes(option.id) ? current.filter((id) => id !== option.id) : [...current, option.id]));
                  return;
                }
                setSingle(option.id);
              }}
            />
            <span className="db-badge">{option.name}</span>
            {option.group ? <span>{GROUP_LABEL[option.group]}</span> : null}
          </label>
        ))}
      </div>
      <div className="dialog-actions">
        <DialogCancel />
        <button type="button" className="ghost" disabled={busy} onClick={() => void save(null)}>
          清空
        </button>
        <button type="button" className="ghost" disabled={busy} onClick={() => void save(multi ? picked : single === "" ? null : single)}>
          保存
        </button>
      </div>
    </Modal>
  );
}

export function FileDialog({ onClose, onSave }: { onClose: () => void; onSave: (fileId: string | null) => Promise<void> }) {
  const [files, setFiles] = useState<LibraryFile[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    loadAllFiles().then(
      (next) => {
        if (alive) {
          setFiles(next);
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

  async function save(fileId: string | null) {
    setBusy(true);
    setFailed(false);
    try {
      await onSave(fileId);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <Modal title="选择文件" onClose={onClose}>
      {failed ? <p role="alert">没能读取资料库</p> : null}
      {files === null && !failed ? <p role="status" className="loading">正在读取</p> : null}
      {files !== null && files.length === 0 ? <p className="note">资料库里还没有文件</p> : null}
      <div className="db-choices">
        {files?.map((file) => (
          <button key={file.id} type="button" className="ghost" disabled={busy} onClick={() => void save(file.id)}>
            {file.name}
          </button>
        ))}
      </div>
      <div className="dialog-actions">
        <DialogCancel />
        <button type="button" className="ghost" disabled={busy} onClick={() => void save(null)}>
          清空
        </button>
      </div>
    </Modal>
  );
}

export function CsvImportDialog({
  databaseId,
  onClose,
  onImported,
}: {
  databaseId: string;
  onClose: () => void;
  onImported: () => Promise<void>;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [paste, setPaste] = useState("");
  const { busy, create } = useCreate();
  const [failed, setFailed] = useState<string | null>(null);

  function submit() {
    return create(
      { id: `import-csv:${databaseId}`, waiting: "正在导入，稍等一下", failed: "没能导入", report: setFailed },
      async (key) => {
        const picked = fileRef.current?.files?.[0];
        await importDatabaseCsv(databaseId, picked ? await picked.text() : paste, key);
        await onImported();
      },
    );
  }

  return (
    <Modal title="导入 CSV" onClose={onClose}>
      <label className="db-field">
        CSV 文件
        <input ref={fileRef} type="file" accept=".csv,text/csv,text/plain" />
      </label>
      <label className="db-field">
        粘贴 CSV
        <textarea value={paste} onChange={(event) => setPaste(event.currentTarget.value)} />
      </label>
      {failed ? <p role="alert">{failed}</p> : null}
      <div className="dialog-actions">
        <button type="button" className="ghost hit" disabled={busy} onClick={() => void submit()}>
          导入
        </button>
      </div>
    </Modal>
  );
}
