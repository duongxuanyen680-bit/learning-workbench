// 一个数据库的字段、行和视图设置：读取、分批加载、保存。界面只用这里给出的状态和操作，不自己请求这些接口。
import type { DatabaseDetail, DatabaseProperty, DatabaseQueryRow, PublicCell, ViewConfig } from "@workbench/domain";
import { useEffect, useRef, useState } from "react";
import {
  createDatabaseProperty,
  createDatabaseRow,
  deleteDatabaseProperty,
  deleteDatabaseRow,
  loadDatabase,
  loadDatabaseRows,
  saveDatabaseCell,
  saveDatabaseView,
  type PropertyWrite,
} from "../api/databases";
import { claimRowCreateKey, releaseRowCreateKey } from "./row-claim";
import { queryKeyOf, viewOf, withView } from "./view-config";

// shortcut: 客户端最多累积 2000 行，再多就要改成只保留窗口附近的游标页。
export const CLIENT_ROW_CAP = 2000;

export type DatabaseSheet = {
  detail: DatabaseDetail;
  rows: DatabaseQueryRow[];
  /** 行数超过上限，后面的没有显示。 */
  capped: boolean;
  /** 整批换行的次数。变化时列表应回到开头。 */
  batch: number;
  notice: string | null;
  setNotice(message: string | null): void;
  addingRow: boolean;
  addRow(): Promise<void>;
  deleteRow(rowId: string): Promise<void>;
  loadMore(): Promise<void>;
  /** 重新读第一批行，例如导入之后。 */
  reloadRows(): Promise<void>;
  /** 重新读字段和第一批行，例如改了公式之后。 */
  refresh(): Promise<void>;
  addColumn(input: PropertyWrite): Promise<void>;
  deleteColumn(propertyId: string): Promise<void>;
  /** 保存输入框里的文字，空文字清空这一格。 */
  saveText(row: DatabaseQueryRow, property: DatabaseProperty, text: string): Promise<void>;
  /** 保存一格。失败时显示提示，恢复原值，并让调用方知道。 */
  saveValue(row: DatabaseQueryRow, property: DatabaseProperty, value: unknown): Promise<void>;
  /** 保存关联。它会改变汇总和对侧字段，所以整表重读。 */
  saveRelation(rowId: string, propertyId: string, rowIds: string[]): Promise<void>;
  /** 界面马上按新设置显示，保存按先后顺序进行，失败时退回最后一次保存成功的设置。 */
  saveView(patch: Partial<ViewConfig>): Promise<void>;
};

type SheetState = { phase: "loading" } | { phase: "error"; retry(): void } | { phase: "ready"; sheet: DatabaseSheet };

type RowPage = { rows: DatabaseQueryRow[]; nextCursor: string | null };
type Tail = { cursor: string | null; loading: boolean };

/** 单选、状态、日期和勾选的值和服务器存的一样，不等保存完就能显示。 */
function shownEarly(type: DatabaseProperty["type"], value: unknown): value is string | boolean | null {
  if (type === "checkbox") {
    return typeof value === "boolean";
  }
  return (type === "select" || type === "status" || type === "date") && (typeof value === "string" || value === null);
}

/** databaseId 在组件存活期间不能变，换数据库时用 key 重建组件。 */
export function useDatabaseSheet(databaseId: string): SheetState {
  const [phase, setPhase] = useState<SheetState["phase"]>("loading");
  const [attempt, setAttempt] = useState(0);
  const [detail, setDetail] = useState<DatabaseDetail | null>(null);
  const [rows, setRows] = useState<DatabaseQueryRow[]>([]);
  const [capped, setCapped] = useState(false);
  const [batch, setBatch] = useState(0);
  const [notice, setNotice] = useState<string | null>(null);
  const [addingRow, setAddingRow] = useState(false);

  // 每次整表读取加一，旧读取的结果因此作废。
  const load = useRef(0);
  // 每次改视图加一，只有最后一次改动的结果会显示。
  const viewChange = useRef(0);
  const viewQueue = useRef<Promise<void>>(Promise.resolve());
  const wanted = useRef<ViewConfig | null>(null);
  const saved = useRef<ViewConfig | null>(null);
  const shownQuery = useRef("");

  // 和 rows 是同一份。异步操作完成时要接着最新的行改，不能用发起时的那份。
  const latest = useRef<DatabaseQueryRow[]>([]);
  // 下一页从哪里接。每次换行都换一个新对象，等待中的读取据此知道自己还接不接得上。
  const tail = useRef<Tail>({ cursor: null, loading: false });
  const adding = useRef(false);

  function putRows(next: DatabaseQueryRow[]) {
    latest.current = next;
    setRows(next);
  }

  function showRows(page: RowPage) {
    const full = page.rows.length >= CLIENT_ROW_CAP;
    tail.current = { cursor: full ? null : page.nextCursor, loading: false };
    putRows(page.rows.slice(0, CLIENT_ROW_CAP));
    setCapped(full && (page.nextCursor !== null || page.rows.length > CLIENT_ROW_CAP));
  }

  function showFirstRows(page: RowPage) {
    showRows(page);
    setBatch((value) => value + 1);
  }

  function changeRow(rowId: string, change: (row: DatabaseQueryRow) => DatabaseQueryRow) {
    putRows(latest.current.map((row) => (row.id === rowId ? change(row) : row)));
  }

  useEffect(() => {
    const ticket = (load.current += 1);
    viewChange.current += 1;
    tail.current = { cursor: null, loading: false };
    setPhase("loading");
    setNotice(null);
    void (async () => {
      try {
        const nextDetail = await loadDatabase(databaseId);
        const page = await loadDatabaseRows(databaseId, null);
        if (ticket !== load.current) {
          return;
        }
        const config = viewOf(nextDetail);
        wanted.current = config;
        saved.current = config;
        shownQuery.current = queryKeyOf(config);
        setDetail(nextDetail);
        showFirstRows(page);
        setPhase("ready");
      } catch {
        if (ticket !== load.current) {
          return;
        }
        setPhase("error");
      }
      setAddingRow(false);
    })();
    return () => {
      load.current += 1;
      tail.current = { cursor: null, loading: false };
    };
  }, [databaseId, attempt]);

  // 看板、画廊和日历没有滚动加载，要用到全部行。
  const needsAllRows = phase === "ready" && detail !== null && detail.type !== "table";
  useEffect(() => {
    if (needsAllRows) {
      void readRows(true);
    }
  }, [needsAllRows, detail, batch, rows.length]);

  /** 接着往下读。读到底时只在最后换一次行，不让界面每读一批就整个重画。 */
  async function readRows(toEnd: boolean) {
    const from = tail.current;
    if (from.loading || from.cursor === null) {
      return;
    }
    from.loading = true;
    const added: DatabaseQueryRow[] = [];
    let cursor: string | null = from.cursor;
    let failed = false;
    do {
      try {
        const page: RowPage = await loadDatabaseRows(databaseId, cursor);
        added.push(...page.rows);
        cursor = page.nextCursor;
      } catch {
        failed = true;
      }
      if (tail.current !== from) {
        return;
      }
    } while (toEnd && !failed && cursor !== null && latest.current.length + added.length < CLIENT_ROW_CAP);
    const known = new Set(latest.current.map((row) => row.id));
    // 读的时候别处改了排序，同一行可能在两批里都出现。
    const fresh = added.filter((row) => !known.has(row.id) && known.add(row.id));
    // 读到一半断了就先显示读到的，行数一变会从断处再读一次。一行都没多出来才算读不下去。
    if (failed && fresh.length === 0) {
      from.loading = false;
      setNotice("没能读取更多行");
      return;
    }
    showRows({ rows: latest.current.concat(fresh), nextCursor: cursor });
  }

  async function reloadRows() {
    const ticket = load.current;
    const page = await loadDatabaseRows(databaseId, null);
    if (ticket === load.current) {
      showFirstRows(page);
    }
  }

  async function refresh() {
    const ticket = load.current;
    const nextDetail = await loadDatabase(databaseId);
    const page = await loadDatabaseRows(databaseId, null);
    if (ticket === load.current) {
      setDetail(nextDetail);
      showFirstRows(page);
    }
  }

  async function addRow() {
    if (adding.current) {
      return;
    }
    adding.current = true;
    setAddingRow(true);
    setNotice(null);
    try {
      const key = await claimRowCreateKey(databaseId);
      await createDatabaseRow(databaseId, "", key);
      try {
        await releaseRowCreateKey(databaseId, key);
      } catch {
        // 行已经写上。锁释放失败时键还在，下一次点击重放这一行。
      }
      setAttempt((value) => value + 1);
    } catch {
      setNotice("没能新建行");
      setAddingRow(false);
    } finally {
      adding.current = false;
    }
  }

  async function deleteRow(rowId: string) {
    try {
      await deleteDatabaseRow(databaseId, rowId);
      putRows(latest.current.filter((row) => row.id !== rowId));
    } catch {
      setNotice("没能删除行");
    }
  }

  async function addColumn(input: PropertyWrite) {
    await createDatabaseProperty(databaseId, input);
    await refresh();
  }

  async function deleteColumn(propertyId: string) {
    try {
      await deleteDatabaseProperty(databaseId, propertyId);
      setDetail(await loadDatabase(databaseId));
    } catch {
      setNotice("没能删除列");
    }
  }

  async function saveText(row: DatabaseQueryRow, property: DatabaseProperty, text: string) {
    const value = text === "" ? null : property.type === "number" ? Number(text) : text;
    if (typeof value === "number" && !Number.isFinite(value)) {
      setNotice("这一格要填数字");
      return;
    }
    setNotice(null);
    try {
      const next = await saveDatabaseCell(databaseId, row.id, property.id, value);
      changeRow(next.id, () => next);
    } catch {
      setNotice("没能保存这一格");
    }
  }

  async function saveValue(row: DatabaseQueryRow, property: DatabaseProperty, value: unknown) {
    const show = (cell: PublicCell | null) => (current: DatabaseQueryRow) => ({ ...current, cells: { ...current.cells, [property.id]: cell } });
    const early = shownEarly(property.type, value);
    const previous = row.cells[property.id] ?? null;
    setNotice(null);
    if (early) {
      changeRow(row.id, show(value));
    }
    try {
      const next = await saveDatabaseCell(databaseId, row.id, property.id, value);
      changeRow(next.id, () => next);
    } catch (error) {
      if (early) {
        // 等待期间这一格又改过，就保留新的值。
        changeRow(row.id, (current) => (current.cells[property.id] === value ? show(previous)(current) : current));
      }
      setNotice("没能保存这一格");
      throw error;
    }
  }

  async function saveRelation(rowId: string, propertyId: string, rowIds: string[]) {
    await saveDatabaseCell(databaseId, rowId, propertyId, rowIds);
    await refresh();
  }

  function saveView(patch: Partial<ViewConfig>): Promise<void> {
    const base = wanted.current;
    if (!base || (Object.keys(patch).length === 1 && patch.type === base.type)) {
      return Promise.resolve();
    }
    const next = withView(base, patch);
    const ticket = (viewChange.current += 1);
    wanted.current = next;
    setNotice(null);
    setDetail((current) => current && withView(current, next));

    /** 按已保存的设置显示，读行的条件变了就重新读行。 */
    async function settle(config: ViewConfig) {
      wanted.current = config;
      setDetail((current) => current && withView(current, config));
      const key = queryKeyOf(config);
      if (key === shownQuery.current) {
        return;
      }
      try {
        const loaded = load.current;
        const page = await loadDatabaseRows(databaseId, null);
        if (ticket === viewChange.current && loaded === load.current) {
          showFirstRows(page);
        }
      } catch {
        if (ticket === viewChange.current) {
          setNotice("没能读取表格");
        }
      }
      if (ticket === viewChange.current) {
        shownQuery.current = key;
      }
    }

    const run = viewQueue.current.then(async () => {
      if (ticket !== viewChange.current) {
        return;
      }
      try {
        const answer = withView(next, viewOf(await saveDatabaseView(databaseId, next)));
        saved.current = answer;
        if (ticket === viewChange.current) {
          await settle(answer);
        }
      } catch {
        if (ticket !== viewChange.current) {
          return;
        }
        if (saved.current) {
          await settle(saved.current);
        }
        if (ticket !== viewChange.current) {
          return;
        }
        setNotice("没能保存视图");
        throw new Error("view");
      }
    });
    viewQueue.current = run.catch(() => undefined);
    return run;
  }

  if (phase === "error") {
    return { phase, retry: () => setAttempt((value) => value + 1) };
  }
  if (phase === "loading" || !detail) {
    return { phase: "loading" };
  }
  return {
    phase,
    sheet: {
      detail,
      rows,
      capped,
      batch,
      notice,
      setNotice,
      addingRow,
      addRow,
      deleteRow,
      loadMore: () => readRows(false),
      reloadRows,
      refresh,
      addColumn,
      deleteColumn,
      saveText,
      saveValue,
      saveRelation,
      saveView,
    },
  };
}
