import {
  propertyWritable,
  type DatabaseDetail,
  type DatabaseProperty,
  type DatabaseQueryRow,
  type PropertyType,
  type PublicCell,
  type ViewConfig,
} from "@workbench/domain";
import { useEffect, useId, useRef, useState, type UIEvent } from "react";
import {
  createDatabaseProperty,
  createDatabaseRow,
  deleteDatabaseProperty,
  deleteDatabaseRow,
  downloadText,
  loadDatabase,
  loadDatabaseCsv,
  loadDatabaseRows,
  saveDatabaseCell,
  saveDatabaseView,
} from "./api";
import {
  AnchorMenu,
  ChoiceDialog,
  ColumnDialog,
  CsvImportDialog,
  FileDialog,
  GROUP_LABEL,
  PropertyEditDialog,
  RelationDialog,
  cellText,
  optionOf,
  shownValue,
} from "./database-dialogs";
import { RecordViews, ViewBar, applyView, mergeConfig, viewPayload } from "./database-views";
import { Modal } from "./modal";
import { pageHref } from "./nav";
import { pageLabel } from "./page-tree";
import { FilterControls } from "./view-filters";

// shortcut: 客户端最多累积 2000 行，再多就要改成只保留窗口附近的游标页。
const CLIENT_ROW_CAP = 2000;

function boardGroupHint(detail: DatabaseDetail): string | undefined {
  if (detail.type !== "board") {
    return undefined;
  }
  const property = detail.properties.find((item) => item.id === detail.groupPropertyId);
  if (property && (property.type === "select" || property.type === "status")) {
    return undefined;
  }
  return "board-group-note";
}

function rowCreateStorageKey(databaseId: string): string {
  return `wb:row-create:${databaseId}`;
}

async function withRowCreateLock<T>(databaseId: string, run: () => T): Promise<T> {
  const name = rowCreateStorageKey(databaseId);
  if (navigator.locks) {
    return navigator.locks.request(name, run);
  }
  return run();
}

async function claimRowCreateKey(databaseId: string): Promise<string> {
  return withRowCreateLock(databaseId, () => {
    const storageKey = rowCreateStorageKey(databaseId);
    try {
      const existing = localStorage.getItem(storageKey);
      if (existing) {
        return existing;
      }
      const created = crypto.randomUUID();
      localStorage.setItem(storageKey, created);
      return created;
    } catch {
      // shortcut: localStorage 不可用时这次点击用一次性键，两个窗口不再共用，存储恢复后改回读写同一个键。
      return crypto.randomUUID();
    }
  });
}

async function releaseRowCreateKey(databaseId: string, key: string): Promise<void> {
  await withRowCreateLock(databaseId, () => {
    try {
      if (localStorage.getItem(rowCreateStorageKey(databaseId)) === key) {
        localStorage.removeItem(rowCreateStorageKey(databaseId));
      }
    } catch {
      // 删不掉就留着这个键。下一次点击会重放已写上的行。
    }
  });
}
const WINDOW_ROWS = 30;
const OVERSCAN = 4;


type Phase = "loading" | "error" | "ready";

function rowPxNow(): number {
  return window.matchMedia("(max-width: 560px)").matches ? 44 : 40;
}

function isNumeric(type: PropertyType): boolean {
  return type === "number" || type === "date" || type === "created_time" || type === "edited_time";
}


function viewQueryKey(config: ViewConfig): string {
  return JSON.stringify({ filters: config.filters, sorts: config.sorts, filter: config.filter ?? null });
}

function capRows(rows: DatabaseQueryRow[], nextCursor: string | null): { rows: DatabaseQueryRow[]; nextCursor: string | null; capped: boolean } {
  if (rows.length < CLIENT_ROW_CAP) {
    return { rows, nextCursor, capped: false };
  }
  return { rows: rows.slice(0, CLIENT_ROW_CAP), nextCursor: null, capped: nextCursor !== null || rows.length > CLIENT_ROW_CAP };
}


function RowGrip() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <circle cx="9" cy="7" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="15" cy="7" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="9" cy="12" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="15" cy="12" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="9" cy="17" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="15" cy="17" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}


function columnWidth(type: PropertyType): number {
  if (type === "checkbox") {
    return 88;
  }
  if (type === "number") {
    return 120;
  }
  if (type === "date" || type === "created_time" || type === "edited_time") {
    return 140;
  }
  return 160;
}

const NAME_COLUMN_MIN = 160;

function CellEditor({
  label,
  property,
  value,
  onCommit,
  onCancel,
}: {
  label: string;
  property: DatabaseProperty;
  value: PublicCell | null;
  onCommit: (text: string) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const shown = value === null || value === undefined ? "" : typeof value === "string" || typeof value === "number" ? String(value) : "";
  return (
    <input
      ref={ref}
      aria-label={label}
      type={property.type === "date" ? "date" : "text"}
      inputMode={property.type === "number" ? "decimal" : property.type === "phone" ? "tel" : property.type === "email" ? "email" : undefined}
      defaultValue={shown}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          cancelled.current = true;
          onCancel();
        }
        if (event.key === "Enter") {
          event.preventDefault();
          cancelled.current = true;
          onCommit(event.currentTarget.value);
        }
      }}
      onBlur={(event) => {
        if (!cancelled.current) {
          onCommit(event.currentTarget.value);
        }
      }}
    />
  );
}


export function DatabaseTable({ databaseId, variant }: { databaseId: string; variant: "page" | "inline" }) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [attempt, setAttempt] = useState(0);
  const [detail, setDetail] = useState<DatabaseDetail | null>(null);
  const [rows, setRows] = useState<DatabaseQueryRow[]>([]);
  const [capped, setCapped] = useState(false);
  const [scrollIndex, setScrollIndex] = useState(0);
  const [rowPx, setRowPx] = useState(40);
  const [notice, setNotice] = useState<string | null>(null);
  const [csvOpen, setCsvOpen] = useState(false);
  const [imported, setImported] = useState<string | null>(null);
  const [rowBusy, setRowBusy] = useState(false);
  const rowGate = useRef(false);
  const [dialog, setDialog] = useState<
    | null
    | { kind: "column" }
    | { kind: "delete-row"; row: DatabaseQueryRow }
    | { kind: "delete-column"; property: DatabaseProperty }
    | { kind: "choice"; row: DatabaseQueryRow; property: DatabaseProperty }
    | { kind: "file"; row: DatabaseQueryRow; property: DatabaseProperty }
    | { kind: "edit"; property: DatabaseProperty }
    | { kind: "relation"; row: DatabaseQueryRow; property: DatabaseProperty }
  >(null);
  const [edit, setEdit] = useState<{ rowId: string; propertyId: string } | null>(null);
  const [menu, setMenu] = useState<{ kind: "row" | "column"; id: string; label: string; top: number; left: number } | null>(null);
  const [columnsOverflow, setColumnsOverflow] = useState(false);
  const scrollHintId = useId();
  const returnFocusRef = useRef<string | null>(null);
  const moreRef = useRef<string | null>(null);
  const booted = useRef(false);
  const flight = useRef(false);
  const generation = useRef(0);
  const desiredRef = useRef<ViewConfig | null>(null);
  const ackedRef = useRef<ViewConfig | null>(null);
  const ticketRef = useRef(0);
  const tailRef = useRef<Promise<void>>(Promise.resolve());
  const rowsKeyRef = useRef("");
  const dbRef = useRef(databaseId);
  const rowsRef = useRef<DatabaseQueryRow[]>([]);
  const scroller = useRef<HTMLDivElement>(null);
  const loadMoreRef = useRef<() => void>(() => {});

  useEffect(() => {
    const media = window.matchMedia("(max-width: 560px)");
    const apply = () => setRowPx(media.matches ? 44 : 40);
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, []);

  useEffect(() => {
    const ticket = generation.current + 1;
    generation.current = ticket;
    ticketRef.current += 1;
    dbRef.current = databaseId;
    let alive = true;
    booted.current = false;
    moreRef.current = null;
    flight.current = false;
    rowsRef.current = [];
    setPhase("loading");
    setNotice(null);
    setImported(null);
    setCsvOpen(false);
    setEdit(null);
    setDialog(null);
    setMenu(null);
    setScrollIndex(0);
    loadDatabase(databaseId)
      .then(async (nextDetail) => {
        const page = await loadDatabaseRows(databaseId, null);
        if (!alive || generation.current !== ticket) {
          return;
        }
        const cappedPage = capRows(page.rows, page.nextCursor);
        moreRef.current = cappedPage.nextCursor;
        booted.current = true;
        rowsRef.current = cappedPage.rows;
        const config = viewPayload(nextDetail);
        desiredRef.current = config;
        ackedRef.current = config;
        rowsKeyRef.current = viewQueryKey(config);
        setDetail(nextDetail);
        setRows(cappedPage.rows);
        setCapped(cappedPage.capped);
        setRowBusy(false);
        setPhase("ready");
      })
      .catch(() => {
        if (alive) {
          setRowBusy(false);
          setPhase("error");
        }
      });
    return () => {
      alive = false;
    };
  }, [databaseId, attempt]);

  useEffect(() => {
    const el = scroller.current;
    if (!el || phase !== "ready") {
      return;
    }
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - rowPx * 12) {
      loadMoreRef.current();
    }
  }, [rows.length, phase, rowPx]);

  useEffect(() => {
    if (phase !== "ready" || detail?.type === "table" || !detail) {
      return;
    }
    loadMoreRef.current();
  }, [phase, detail, rows.length]);

  async function loadMore() {
    if (!booted.current || flight.current || moreRef.current === null) {
      return;
    }
    const ticket = generation.current;
    const cursor = moreRef.current;
    flight.current = true;
    try {
      const page = await loadDatabaseRows(databaseId, cursor);
      if (ticket !== generation.current) {
        return;
      }
      const seen = new Set(rowsRef.current.map((row) => row.id));
      const combined = rowsRef.current.concat(page.rows.filter((row) => !seen.has(row.id)));
      const cappedPage = capRows(combined, page.nextCursor);
      moreRef.current = cappedPage.nextCursor;
      rowsRef.current = cappedPage.rows;
      setRows(cappedPage.rows);
      setCapped(cappedPage.capped);
    } catch {
      if (ticket === generation.current) {
        setNotice("没能读取更多行");
      }
    } finally {
      if (ticket === generation.current) {
        flight.current = false;
      }
    }
  }

  loadMoreRef.current = () => {
    void loadMore();
  };

  async function reload() {
    setAttempt((value) => value + 1);
  }

  async function refreshSheet() {
    const id = databaseId;
    const ticket = generation.current;
    const nextDetail = await loadDatabase(id);
    const page = await loadDatabaseRows(id, null);
    if (ticket !== generation.current || dbRef.current !== id) {
      return;
    }
    const cappedPage = capRows(page.rows, page.nextCursor);
    moreRef.current = cappedPage.nextCursor;
    rowsRef.current = cappedPage.rows;
    setDetail(nextDetail);
    setRows(cappedPage.rows);
    setCapped(cappedPage.capped);
    setScrollIndex(0);
    if (scroller.current) {
      scroller.current.scrollTop = 0;
    }
  }

  function onScroll(event: UIEvent<HTMLDivElement>) {
    const el = event.currentTarget;
    const index = Math.floor(el.scrollTop / rowPxNow());
    setScrollIndex((prev) => (prev === index ? prev : index));
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - rowPxNow() * 12) {
      void loadMore();
    }
  }

  function focusBack() {
    const id = returnFocusRef.current;
    returnFocusRef.current = null;
    window.setTimeout(() => {
      const node = id ? document.getElementById(id) : null;
      if (node instanceof HTMLElement) {
        node.focus();
        return;
      }
      scroller.current?.focus();
    }, 0);
  }

  function placeMenu(kind: "row" | "column", id: string, label: string, anchor: HTMLElement) {
    const rect = anchor.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - 168));
    const top = rect.bottom;
    setMenu((current) => (current?.kind === kind && current.id === id ? null : { kind, id, label, top, left }));
  }

  useEffect(() => {
    if (!menu) {
      return;
    }
    const kind = menu.kind;
    const id = menu.id;
    const anchorId = kind === "row" ? `db-row-menu-${id}` : `db-col-menu-${id}`;
    const scrollerEl = scroller.current;
    function place() {
      const button = document.getElementById(anchorId);
      const scrollBox = scroller.current;
      const rect = button instanceof HTMLElement ? button.getBoundingClientRect() : null;
      const box = scrollBox?.getBoundingClientRect();
      const outside =
        rect && box ? rect.bottom <= box.top || rect.top >= box.bottom || rect.right <= box.left || rect.left >= box.right : true;
      if (!(button instanceof HTMLElement) || !scrollBox || !rect || outside) {
        setMenu(null);
        window.setTimeout(() => {
          const node = document.getElementById(anchorId);
          if (node instanceof HTMLElement) {
            node.focus();
            return;
          }
          scroller.current?.focus();
        }, 0);
        return;
      }
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - 168));
      const top = rect.bottom;
      setMenu((current) => {
        if (!current || current.kind !== kind || current.id !== id || (current.top === top && current.left === left)) {
          return current;
        }
        return { ...current, top, left };
      });
    }
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    scrollerEl?.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      scrollerEl?.removeEventListener("scroll", place, true);
    };
  }, [menu?.id, menu?.kind, scrollIndex, detail?.type]);

  useEffect(() => {
    const el = scroller.current;
    if (!el || phase !== "ready" || detail?.type !== "table") {
      setColumnsOverflow(false);
      return;
    }
    const update = () => {
      const next = el.scrollWidth > el.clientWidth + 1;
      setColumnsOverflow((current) => (current === next ? current : next));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    const table = el.querySelector("table");
    if (table) {
      observer.observe(table);
    }
    return () => observer.disconnect();
  }, [phase, detail, rows.length]);

  function closeMenu(restore: boolean) {
    const current = menu;
    setMenu(null);
    if (!restore || !current) {
      return;
    }
    const id = current.kind === "row" ? `db-row-menu-${current.id}` : `db-col-menu-${current.id}`;
    window.setTimeout(() => document.getElementById(id)?.focus(), 0);
  }

  function deleteFromMenu() {
    if (!menu || !detail) {
      return;
    }
    if (menu.kind === "row") {
      const row = rowsRef.current.find((item) => item.id === menu.id);
      if (!row) {
        setMenu(null);
        return;
      }
      returnFocusRef.current = `db-row-menu-${row.id}`;
      setMenu(null);
      setDialog({ kind: "delete-row", row });
      return;
    }
    const property = detail.properties.find((item) => item.id === menu.id);
    if (!property) {
      setMenu(null);
      return;
    }
    returnFocusRef.current = `db-col-menu-${property.id}`;
    setMenu(null);
    setDialog({ kind: "delete-column", property });
  }

  async function addRow() {
    if (rowGate.current) {
      return;
    }
    rowGate.current = true;
    setRowBusy(true);
    setNotice(null);
    try {
      const key = await claimRowCreateKey(databaseId);
      await createDatabaseRow(databaseId, "", key);
      try {
        await releaseRowCreateKey(databaseId, key);
      } catch {
        // 行已经写上。锁释放失败时键还在，下一次点击重放这一行。
      }
      await reload();
    } catch {
      setNotice("没能新建行");
      setRowBusy(false);
    } finally {
      rowGate.current = false;
    }
  }

  async function commitCell(row: DatabaseQueryRow, property: DatabaseProperty, text: string) {
    setEdit(null);
    let value: unknown = text;
    if (text === "") {
      value = null;
    } else if (property.type === "number") {
      const parsed = Number(text);
      if (!Number.isFinite(parsed)) {
        setNotice("这一格要填数字");
        return;
      }
      value = parsed;
    }
    setNotice(null);
    try {
      const saved = await saveDatabaseCell(databaseId, row.id, property.id, value);
      setRows((current) => {
        const next = current.map((item) => (item.id === saved.id ? saved : item));
        rowsRef.current = next;
        return next;
      });
    } catch {
      setNotice("没能保存这一格");
    }
  }

  async function commitValue(row: DatabaseQueryRow, property: DatabaseProperty, value: unknown) {
    setNotice(null);
    try {
      const saved = await saveDatabaseCell(databaseId, row.id, property.id, value);
      setRows((current) => {
        const next = current.map((item) => (item.id === saved.id ? saved : item));
        rowsRef.current = next;
        return next;
      });
      setDialog(null);
    } catch (error) {
      setNotice("没能保存这一格");
      throw error;
    }
  }

  function focusCell(rowId: string, propertyId: string) {
    const node = document.getElementById(`cell-${rowId}-${propertyId}`);
    node?.focus();
  }

  if (phase === "loading") {
    return <p role="status">正在读取</p>;
  }
  if (phase === "error" || !detail) {
    return (
      <p role="alert">
        没能读取表格。
        <button type="button" className="ghost" onClick={() => setAttempt((value) => value + 1)}>
          重试
        </button>
      </p>
    );
  }

  const start = Math.max(0, scrollIndex - OVERSCAN);
  const end = Math.min(rows.length, start + WINDOW_ROWS);
  const visible = rows.slice(start, end);
  const top = start * rowPx;
  const bottom = Math.max(0, rows.length - end) * rowPx;
  const columnWidths = detail.properties.map((property) => columnWidth(property.type));
  const tableMin = NAME_COLUMN_MIN + columnWidths.reduce((sum, width) => sum + width, 0);
  const createClass = variant === "page" ? "primary" : "ghost";
  const createButton = (
    <button type="button" className={createClass} disabled={rowBusy} onClick={() => void addRow()}>
      新建
    </button>
  );

  async function reloadRows(id: string, ticket: number) {
    const gen = generation.current;
    try {
      const page = await loadDatabaseRows(id, null);
      if (ticket !== ticketRef.current || gen !== generation.current || dbRef.current !== id) {
        return;
      }
      const cappedPage = capRows(page.rows, page.nextCursor);
      moreRef.current = cappedPage.nextCursor;
      rowsRef.current = cappedPage.rows;
      setRows(cappedPage.rows);
      setCapped(cappedPage.capped);
      setScrollIndex(0);
    } catch {
      if (ticket === ticketRef.current && dbRef.current === id) {
        setNotice("没能读取表格");
      }
    }
  }

  async function persistView(patch: Partial<ViewConfig>): Promise<void> {
    const id = databaseId;
    const base = desiredRef.current;
    if (!base || dbRef.current !== id) {
      return;
    }
    if (patch.type !== undefined && Object.keys(patch).length === 1 && patch.type === base.type) {
      return;
    }
    const next = mergeConfig(base, patch);
    desiredRef.current = next;
    const ticket = (ticketRef.current += 1);
    setNotice(null);
    setMenu(null);
    setDetail((current) => (current && current.id === id ? applyView(current, next) : current));
    const run = tailRef.current.then(async () => {
      if (ticket !== ticketRef.current || dbRef.current !== id) {
        return;
      }
      const snapshot = desiredRef.current;
      if (!snapshot) {
        return;
      }
      try {
        const saved = await saveDatabaseView(id, snapshot);
        if (dbRef.current !== id) {
          return;
        }
        const acked = mergeConfig(snapshot, saved);
        ackedRef.current = acked;
        if (ticket !== ticketRef.current) {
          return;
        }
        desiredRef.current = acked;
        setDetail((current) => (current && current.id === id ? applyView(current, acked) : current));
        const key = viewQueryKey(acked);
        if (key !== rowsKeyRef.current) {
          await reloadRows(id, ticket);
          if (ticket === ticketRef.current && dbRef.current === id) {
            rowsKeyRef.current = key;
          }
        }
      } catch {
        if (ticket !== ticketRef.current || dbRef.current !== id) {
          return;
        }
        const acked = ackedRef.current;
        if (acked) {
          desiredRef.current = acked;
          setDetail((current) => (current && current.id === id ? applyView(current, acked) : current));
          const key = viewQueryKey(acked);
          if (key !== rowsKeyRef.current) {
            await reloadRows(id, ticket);
            if (ticket !== ticketRef.current || dbRef.current !== id) {
              return;
            }
            rowsKeyRef.current = key;
          }
        }
        setNotice("没能保存视图");
        throw new Error("view");
      }
    });
    tailRef.current = run.then(
      () => undefined,
      () => undefined,
    );
    return run;
  }

  return (
    <div
      className="db-block"
      onKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest("[data-db-drag]")) {
          return;
        }
        event.stopPropagation();
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
    >
      {imported ? <p role="status">{imported}</p> : null}
      {notice ? <p role="alert">{notice}</p> : null}
      {csvOpen ? (
        <CsvImportDialog
          databaseId={databaseId}
          onClose={() => setCsvOpen(false)}
          onImported={async () => {
            const page = await loadDatabaseRows(databaseId, null);
            const cappedPage = capRows(page.rows, page.nextCursor);
            moreRef.current = cappedPage.nextCursor;
            rowsRef.current = cappedPage.rows;
            setRows(cappedPage.rows);
            setCapped(cappedPage.capped);
            setCsvOpen(false);
            setImported("已追加到这个库");
          }}
        />
      ) : null}
      {capped ? <p role="status">还有更多，这里先显示 2000 行</p> : null}
      <FilterControls
        detail={detail}
        onSave={async (patch) => {
          await persistView(patch);
        }}
        leading={
          <ViewBar
            detail={detail}
            groupDescribedBy={boardGroupHint(detail)}
            onPatch={(patch) => {
              void persistView(patch);
            }}
          />
        }
        trailing={
          <>
            <button
              type="button"
              className="ghost"
              onClick={() => {
                void loadDatabaseCsv(databaseId).then(
                  (stored) => downloadText("数据库.csv", stored.csv, "text/csv;charset=utf-8"),
                  () => setNotice("没能导出"),
                );
              }}
            >
              导出 CSV
            </button>
            <button type="button" className="ghost" onClick={() => setCsvOpen(true)}>
              导入 CSV
            </button>
            <button type="button" className="ghost" onClick={() => setDialog({ kind: "column" })}>
              新列
            </button>
            {rows.length > 0 ? createButton : null}
          </>
        }
      />
      {rows.length === 0 ? (
        <div className="db-empty">
          <p className="note">还没有行</p>
          {createButton}
        </div>
      ) : null}
      {detail.type === "table" ? (
      <>
      {columnsOverflow ? (
        <p className="db-label" id={scrollHintId}>
          左右滑动查看其余列
        </p>
      ) : null}
      <div
        ref={scroller}
        className="db-scroll"
        role="region"
        aria-label="表格"
        aria-describedby={columnsOverflow ? scrollHintId : undefined}
        tabIndex={0}
        data-row-count={rows.length}
        onScroll={onScroll}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) {
            return;
          }
          const el = event.currentTarget;
          if (event.key === "PageDown") {
            el.scrollTop += el.clientHeight;
            event.preventDefault();
          } else if (event.key === "PageUp") {
            el.scrollTop -= el.clientHeight;
            event.preventDefault();
          } else if (event.key === "Home") {
            el.scrollTop = 0;
            event.preventDefault();
          } else if (event.key === "End") {
            el.scrollTop = el.scrollHeight;
            event.preventDefault();
          } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            el.scrollLeft += event.key === "ArrowRight" ? 80 : -80;
            event.preventDefault();
          }
        }}
      >
          <table className="db-table" style={{ minWidth: tableMin }}>
            <colgroup>
              <col />
              {detail.properties.map((property, index) => (
                <col key={property.id} style={{ width: columnWidths[index] }} />
              ))}
            </colgroup>
            <thead>
              <tr>
                <th scope="col" className="db-sticky">
                  <span className="db-head-label">名称</span>
                </th>
                {detail.properties.map((property) => {
                  const open = menu?.kind === "column" && menu.id === property.id;
                  return (
                    <th key={property.id} scope="col" className={isNumeric(property.type) ? "num" : undefined}>
                      <button
                        type="button"
                        id={`db-col-menu-${property.id}`}
                        className="db-col-btn"
                        aria-haspopup="menu"
                        aria-expanded={open}
                        aria-controls={open ? "db-menu" : undefined}
                        onClick={(event) => placeMenu("column", property.id, `${property.name}的列菜单`, event.currentTarget)}
                      >
                        {property.name}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {top > 0 ? (
                <tr aria-hidden="true">
                  <td colSpan={detail.properties.length + 1} style={{ height: top, padding: 0, border: 0 }} />
                </tr>
              ) : null}
              {visible.map((row) => {
                const label = pageLabel(row.title);
                return (
                  <tr key={row.id} data-db-row="" style={{ height: rowPx }}>
                    <td className="db-sticky">
                      <div className="db-name-row">
                        <button
                          type="button"
                          id={`db-row-menu-${row.id}`}
                          className="db-row-handle"
                          aria-label={`${label}的行菜单`}
                          aria-haspopup="menu"
                          aria-expanded={menu?.kind === "row" && menu.id === row.id}
                          aria-controls={menu?.kind === "row" && menu.id === row.id ? "db-menu" : undefined}
                          onClick={(event) => placeMenu("row", row.id, `${label}的行菜单`, event.currentTarget)}
                        >
                          <RowGrip />
                        </button>
                        <a className="db-name" href={pageHref(row.id)}>
                          {label}
                        </a>
                      </div>
                    </td>
                    {detail.properties.map((property) => {
                      const value = shownValue(row, property);
                      const numeric = isNumeric(property.type) || typeof value === "number";
                      const editing = edit?.rowId === row.id && edit.propertyId === property.id;
                      if (property.type === "relation") {
                        const shown = cellText(property, value);
                        const visible = shown === "" ? "选择要关联的行" : shown;
                        return (
                          <td key={property.id}>
                            <button
                              type="button"
                              id={`cell-${row.id}-${property.id}`}
                              className="db-cell"
                              aria-label={`${property.name} ${label} ${visible}`}
                              onClick={() => setDialog({ kind: "relation", row, property })}
                            >
                              {visible}
                            </button>
                          </td>
                        );
                      }
                      if (!propertyWritable(property.type)) {
                        return (
                          <td key={property.id} className={numeric ? "num" : undefined}>
                            <span className="db-read">{cellText(property, value)}</span>
                          </td>
                        );
                      }
                      if (property.type === "checkbox") {
                        return (
                          <td key={property.id}>
                            <label className="db-check-hit">
                            <input
                              className="db-check"
                              type="checkbox"
                              aria-label={`${property.name} ${label}`}
                              checked={value === true}
                              onChange={(event) => {
                                const checked = event.currentTarget.checked;
                                const previous = value === true;
                                setRows((current) => {
                                  const next = current.map((item) =>
                                    item.id === row.id ? { ...item, cells: { ...item.cells, [property.id]: checked } } : item,
                                  );
                                  rowsRef.current = next;
                                  return next;
                                });
                                void commitValue(row, property, checked).catch(() => {
                                  setRows((current) => {
                                    const next = current.map((item) =>
                                      item.id === row.id ? { ...item, cells: { ...item.cells, [property.id]: previous } } : item,
                                    );
                                    rowsRef.current = next;
                                    return next;
                                  });
                                });
                              }}
                            />
                            </label>
                          </td>
                        );
                      }
                      if (editing && (property.type === "text" || property.type === "number" || property.type === "url" || property.type === "email" || property.type === "phone" || property.type === "date")) {
                        return (
                          <td key={property.id} className={numeric ? "num" : undefined}>
                            <CellEditor
                              label={`${property.name} ${label}`}
                              property={property}
                              value={value}
                              onCancel={() => {
                                setEdit(null);
                                window.setTimeout(() => focusCell(row.id, property.id), 0);
                              }}
                              onCommit={(text) => void commitCell(row, property, text)}
                            />
                          </td>
                        );
                      }
                      return (
                        <td key={property.id} className={numeric ? "num" : undefined}>
                          <button
                            type="button"
                            id={`cell-${row.id}-${property.id}`}
                            className="db-cell"
                            aria-label={`${property.name} ${label}`}
                            onClick={() => {
                              if (property.type === "select" || property.type === "multi_select" || property.type === "status") {
                                setDialog({ kind: "choice", row, property });
                                return;
                              }
                              if (property.type === "file") {
                                setDialog({ kind: "file", row, property });
                                return;
                              }
                              setEdit({ rowId: row.id, propertyId: property.id });
                            }}
                          >
                            {property.type === "status" && typeof value === "string" ? (
                              <>
                                <span className="db-badge">{optionOf(property, value)?.name ?? ""}</span>
                                <span>{optionOf(property, value)?.group ? GROUP_LABEL[optionOf(property, value)!.group!] : ""}</span>
                              </>
                            ) : (
                              cellText(property, value)
                            )}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
              {bottom > 0 ? (
                <tr aria-hidden="true">
                  <td colSpan={detail.properties.length + 1} style={{ height: bottom, padding: 0, border: 0 }} />
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </>
      ) : (
        <RecordViews
          detail={detail}
          rows={rows}
          onCommit={commitValue}
          onEditGroup={(row, property) => setDialog({ kind: "choice", row, property })}
          onPatch={(patch) => {
            void persistView(patch);
          }}
        />
      )}
      {dialog?.kind === "column" ? (
        <ColumnDialog
          databaseId={databaseId}
          properties={detail.properties}
          previewRow={rows[0] ?? null}
          onClose={() => setDialog(null)}
          onCreate={async (input) => {
            await createDatabaseProperty(databaseId, input);
            await refreshSheet();
            setDialog(null);
          }}
        />
      ) : null}
      {menu ? (
        <AnchorMenu
          label={menu.label}
          top={menu.top}
          left={menu.left}
          onDismiss={() => closeMenu(false)}
          onEscape={() => closeMenu(true)}
          onDelete={deleteFromMenu}
          onEdit={
            menu.kind === "column" &&
            detail.properties.some((item) => item.id === menu.id && (item.type === "relation" || item.type === "rollup" || item.type === "formula"))
              ? () => {
                  const property = detail.properties.find((item) => item.id === menu.id);
                  if (!property) {
                    return;
                  }
                  returnFocusRef.current = `db-col-menu-${property.id}`;
                  setMenu(null);
                  setDialog({ kind: "edit", property });
                }
              : undefined
          }
        />
      ) : null}
      {dialog?.kind === "edit" ? (
        <PropertyEditDialog
          databaseId={databaseId}
          property={dialog.property}
          properties={detail.properties}
          previewRow={rows[0] ?? null}
          onClose={() => {
            setDialog(null);
            focusBack();
          }}
          onSaved={async () => {
            await refreshSheet();
            setDialog(null);
            focusBack();
          }}
        />
      ) : null}
      {dialog?.kind === "relation" ? (
        <RelationDialog
          property={dialog.property}
          value={shownValue(dialog.row, dialog.property)}
          onClose={() => {
            const rowId = dialog.row.id;
            const propertyId = dialog.property.id;
            setDialog(null);
            window.setTimeout(() => focusCell(rowId, propertyId), 0);
          }}
          onSave={async (ids) => {
            const rowId = dialog.row.id;
            const propertyId = dialog.property.id;
            await saveDatabaseCell(databaseId, rowId, propertyId, ids);
            await refreshSheet();
            setDialog(null);
            window.setTimeout(() => focusCell(rowId, propertyId), 0);
          }}
        />
      ) : null}
      {dialog?.kind === "delete-row" ? (
        <Modal title="删除行" onClose={() => { setDialog(null); focusBack(); }}>
          <p>把「{pageLabel(dialog.row.title)}」放进垃圾箱。</p>
          <div className="dialog-actions">
            <button type="button" className="ghost" onClick={() => { setDialog(null); focusBack(); }}>
              取消
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => {
                const row = dialog.row;
                setDialog(null);
                returnFocusRef.current = null;
                window.setTimeout(() => scroller.current?.focus(), 0);
                void deleteDatabaseRow(databaseId, row.id)
                  .then(() =>
                    setRows((current) => {
                      const next = current.filter((item) => item.id !== row.id);
                      rowsRef.current = next;
                      return next;
                    }),
                  )
                  .catch(() => setNotice("没能删除行"));
              }}
            >
              删除
            </button>
          </div>
        </Modal>
      ) : null}
      {dialog?.kind === "delete-column" ? (
        <Modal title="删除列" onClose={() => { setDialog(null); focusBack(); }}>
          <p>删除列「{dialog.property.name}」。这一列的格子会一起去掉。</p>
          <div className="dialog-actions">
            <button type="button" className="ghost" onClick={() => { setDialog(null); focusBack(); }}>
              取消
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => {
                const property = dialog.property;
                setDialog(null);
                returnFocusRef.current = null;
                window.setTimeout(() => scroller.current?.focus(), 0);
                void deleteDatabaseProperty(databaseId, property.id)
                  .then(async () => {
                    const next = await loadDatabase(databaseId);
                    setDetail(next);
                  })
                  .catch(() => setNotice("没能删除列"));
              }}
            >
              删除
            </button>
          </div>
        </Modal>
      ) : null}
      {dialog?.kind === "choice" ? (
        <ChoiceDialog
          property={dialog.property}
          value={shownValue(dialog.row, dialog.property)}
          onClose={() => {
            const rowId = dialog.row.id;
            const propertyId = dialog.property.id;
            setDialog(null);
            window.setTimeout(() => focusCell(rowId, propertyId), 0);
          }}
          onSave={async (value) => {
            const rowId = dialog.row.id;
            const propertyId = dialog.property.id;
            await commitValue(dialog.row, dialog.property, value);
            window.setTimeout(() => focusCell(rowId, propertyId), 0);
          }}
        />
      ) : null}
      {dialog?.kind === "file" ? (
        <FileDialog
          onClose={() => {
            const rowId = dialog.row.id;
            const propertyId = dialog.property.id;
            setDialog(null);
            window.setTimeout(() => focusCell(rowId, propertyId), 0);
          }}
          onSave={async (fileId) => {
            const rowId = dialog.row.id;
            const propertyId = dialog.property.id;
            await commitValue(dialog.row, dialog.property, fileId);
            window.setTimeout(() => focusCell(rowId, propertyId), 0);
          }}
        />
      ) : null}
    </div>
  );
}

