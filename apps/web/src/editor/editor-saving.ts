// 正文保存：编辑后先存本机草稿，停下 0.8 秒再把有变化的块写到服务器，处理冲突、超限和断网。
// 编辑器只报告"改了"和"现在的正文"，不关心版本、草稿和重试。
import {
  MAX_LOCAL_BLOCK_OPS,
  MAX_RECORD_JSON_BYTES,
  REFUSALS,
  type PageBlock,
} from "@workbench/domain";
import { useEffect, useRef, useState } from "react";
import { loadPageBlocks, putBlockDiff, type BlockWrite } from "../api/blocks";
import { ApiError } from "../api/http";
import { createSnapshot } from "../api/snapshots";
import {
  baseline,
  diffRows,
  emptyUnsaved,
  recordBytes,
  rowsFromDocument,
  sameVisible,
  serverRows,
  userEdited,
  type EditorNode,
  type Snap,
} from "./editor-content";
import { registerEditor, removeDraft, requireSaved, undoDraft, writeDraft, type Draft } from "../pages/editor-save";

const OFFLINE = "没能保存正文。这段还在页面上，恢复网络后再试。";
const TOO_BIG = "这一块超过 32KB，没有写入。内容还在编辑器里。";
const TOO_MANY = "本次改动超过本地保存上限，内容仍在编辑器里。请分次修改或另存草稿。";
const CONFLICT = "没能保存。这一页在别处被改过。你输入的还在。";
const BAD_COLUMNS = "分栏要有两栏或三栏，栏里不能再放分栏";

/** databaseId：数据库已经建好，但还没写进这一页。 */
type SaveProblem = { text: string; databaseId?: string };

export function databaseNotSaved(databaseId: string): SaveProblem {
  return { text: "数据库已建，页面没保存", databaseId };
}

type Setup = {
  pageId: string;
  blocks: PageBlock[];
  draftKey: string;
  recovery: Draft<Snap[]> | null;
  read(): EditorNode[];
  /** 会改正文的后台工作，例如上传。保存前要等它们做完。 */
  background: { pending(): boolean; settled(): Promise<void> };
};

type EditorSaving = {
  state: "clean" | "dirty" | "saved";
  /** 本机草稿写好了没有，null 表示正在写。 */
  kept: boolean | null;
  problem: SaveProblem | null;
  setProblem(problem: SaveProblem | null): void;
  /** 每一块上次写到服务器的时间。 */
  times: ReadonlyMap<string, string>;
  /** 服务器上的正文，供比较。stale 表示没读到最新的，给的是打开页面时的。 */
  comparison: { blocks: PageBlock[]; stale: boolean } | null;
  compare(): Promise<void>;
  rows(): Snap[];
  /** 接下来的变化来自用户，不是编辑器自己补的格式。 */
  touch(): void;
  changed(): void;
  save(): Promise<boolean>;
  /** 只留本机草稿，允许离开。正在保存时不行，返回 false。 */
  setAside(): boolean;
};

/** 打开时服务器上已有的内容。编辑器会补默认属性，这种差别不算改动。 */
function openingRows(live: Snap[], server: Map<string, Snap>): Map<string, Snap> {
  const rows = new Map(server);
  for (const row of live) {
    const saved = server.get(row.id);
    if (saved ? !userEdited(saved, row) : emptyUnsaved(row, live)) {
      rows.set(row.id, row);
    }
  }
  return rows;
}

function refusal(error: unknown, upserts: BlockWrite[]): SaveProblem {
  const message = error instanceof ApiError ? error.message : "";
  if (message === REFUSALS.blockTooLarge) return { text: TOO_BIG };
  if (message === REFUSALS.blockDiffTooLarge) return { text: TOO_MANY };
  if (message === REFUSALS.columnLayout) return { text: BAD_COLUMNS };
  const created = upserts.find((item) => item.type === "databaseBlock" && item.baseVersion === null)?.props.databaseId;
  return typeof created === "string" ? databaseNotSaved(created) : { text: OFFLINE };
}

/** 参数里除 background 外，在组件存活期间不能变。 */
export function useEditorSaving(setup: Setup): EditorSaving {
  const { pageId, blocks, draftKey, recovery } = setup;
  const [state, setState] = useState<EditorSaving["state"]>(recovery ? "dirty" : "clean");
  const [kept, setKept] = useState<boolean | null>(recovery ? true : null);
  const [problem, setProblem] = useState<SaveProblem | null>(null);
  const [comparison, setComparison] = useState<EditorSaving["comparison"]>(null);
  const [times, setTimes] = useState<ReadonlyMap<string, string>>(() => new Map(blocks.map((block) => [block.id, block.updatedAt])));

  const latest = useRef(setup);
  latest.current = setup;
  const alive = useRef(false);
  const touched = useRef(false);
  const acknowledged = useRef<Map<string, Snap>>(new Map());
  // 每次改动加一。两者相等时没有要保存的内容。
  const revision = useRef(recovery?.revision ?? 0);
  const committed = useRef(0);
  const writing = useRef<Promise<boolean> | null>(null);
  const draftWrite = useRef(Promise.resolve(true));
  const aside = useRef(false);
  const timer = useRef(0);

  useEffect(() => {
    alive.current = true;
    const server = serverRows(blocks);
    const live = rowsFromDocument(latest.current.read(), server);
    acknowledged.current = recovery ? server : openingRows(live, server);
    if (recovery || hasChanges(diffRows(live, acknowledged.current))) {
      markDirty();
      void save();
    }
    const unregister = registerEditor({
      pending: () => latest.current.background.pending() || !!writing.current
        || (!aside.current && committed.current !== revision.current),
      async flush() {
        await latest.current.background.settled();
        if (writing.current) return writing.current;
        if (aside.current) return draftWrite.current;
        if (revision.current === committed.current) {
          await draftWrite.current;
          return true;
        }
        return save();
      },
    });
    return () => {
      unregister();
      alive.current = false;
      window.clearTimeout(timer.current);
    };
  }, [blocks]);

  useEffect(() => {
    const mark = (event: Event) => {
      const target = event.target;
      const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
      if (element?.closest(".bn-editor, .bn-ak-menu, .bn-suggestion-menu, .bn-side-menu, .bn-formatting-toolbar, .bn-source-block-popup")) {
        touched.current = true;
      }
    };
    const events = ["beforeinput", "keydown", "drop", "pointerdown"];
    for (const name of events) document.addEventListener(name, mark, true);
    return () => {
      for (const name of events) document.removeEventListener(name, mark, true);
    };
  }, []);

  function rows() {
    return rowsFromDocument(latest.current.read(), acknowledged.current);
  }

  function keepDraft(value = rows()) {
    const written = revision.current;
    setKept(null);
    const write = writeDraft({
      key: draftKey,
      schema: 1,
      revision: written,
      persistedAt: Date.now(),
      base: baseline(acknowledged.current),
      value,
    }).then(() => true, () => false);
    draftWrite.current = write;
    void write.then((ok) => {
      if (alive.current && draftWrite.current === write && written !== committed.current) setKept(ok);
    });
  }

  function markDirty(value = rows()) {
    revision.current += 1;
    aside.current = false;
    setState("dirty");
    keepDraft(value);
  }

  function settle() {
    setComparison(null);
    setProblem(null);
    setState("saved");
  }

  /** 写一次。返回 null 表示写成功，或冲突的内容其实一样；changed 表示结果已经过时，要重新判断。 */
  async function send(sent: Snap[], written: number): Promise<SaveProblem | "changed" | null> {
    const change = diffRows(sent, acknowledged.current);
    const count = change.upserts.length + change.deletes.length;
    if (count > MAX_LOCAL_BLOCK_OPS) return { text: TOO_MANY };
    if (change.upserts.some((item) => recordBytes(item.props, item.content) > MAX_RECORD_JSON_BYTES)) return { text: TOO_BIG };
    try {
      const stored = count ? await putBlockDiff(pageId, change) : [];
      const versions = new Map(stored.map((block) => [block.id, block.version]));
      setTimes((current) => new Map([...current, ...stored.filter((block) => block.updatedAt).map((block) => [block.id, block.updatedAt] as const)]));
      acknowledged.current = new Map(sent.map((row) => {
        const version = versions.get(row.id);
        return [row.id, version === undefined ? row : { ...row, version, loaded: true }];
      }));
      return null;
    } catch (error) {
      if (!alive.current) return "changed";
      if (error instanceof ApiError && error.status === 409) {
        const server = await loadPageBlocks(pageId);
        if (!sameVisible(server, sent) && !sameVisible(server, rows())) return { text: CONFLICT };
        acknowledged.current = serverRows(server);
        return null;
      }
      // 等待期间又改过，就用新的内容再试一次，不报这次的错。
      return written === revision.current ? refusal(error, change.upserts) : "changed";
    }
  }

  async function write(): Promise<boolean> {
    while (alive.current && revision.current !== committed.current) {
      const written = revision.current;
      aside.current = false;
      const result = await send(rows(), written);
      if (!alive.current) return false;
      if (result === "changed") continue;
      if (result) {
        setProblem(result);
        return false;
      }
      if (revision.current !== written) {
        // 新草稿要接在刚确认的版本上，不能被这次的结果清掉。
        keepDraft();
        continue;
      }
      await removeDraft(draftKey).catch(() => undefined);
      if (revision.current !== written) continue;
      committed.current = written;
      settle();
    }
    return revision.current === committed.current;
  }

  function save(): Promise<boolean> {
    window.clearTimeout(timer.current);
    if (writing.current) return writing.current;
    const run = write().catch(() => {
      if (alive.current) setProblem({ text: OFFLINE });
      return false;
    }).finally(() => {
      writing.current = null;
    });
    writing.current = run;
    return run;
  }

  function changed() {
    if (!alive.current || !touched.current) return;
    window.clearTimeout(timer.current);
    const value = rows();
    if (!writing.current && !hasChanges(diffRows(value, acknowledged.current))) {
      // 停下之前就撤销回了原样，不用保存。
      if (committed.current !== revision.current) {
        draftWrite.current = undoDraft(draftKey, revision.current).then(() => true, () => false);
        committed.current = ++revision.current;
        settle();
      }
      return;
    }
    markDirty(value);
    timer.current = window.setTimeout(() => void save(), 800);
  }

  async function compare() {
    try {
      setComparison({ blocks: await loadPageBlocks(pageId), stale: false });
    } catch {
      setComparison({ blocks, stale: true });
    }
  }

  function setAside(): boolean {
    if (writing.current) return false;
    window.clearTimeout(timer.current);
    aside.current = true;
    return true;
  }

  return {
    state,
    kept,
    problem,
    setProblem,
    times,
    comparison,
    compare,
    rows,
    touch: () => {
      touched.current = true;
    },
    changed,
    save,
    setAside,
  };
}

function hasChanges(change: { upserts: unknown[]; deletes: unknown[] }): boolean {
  return change.upserts.length + change.deletes.length > 0;
}

/** 编辑页开着时，每 10 分钟留一份历史版本。 */
export function useAutoSnapshot(pageId: string) {
  useEffect(() => {
    // shortcut: poll Date.now so a test can move the clock; a snapshot still waits 10 minutes
    let stopped = false;
    let flying = false;
    let last = Date.now();
    const clock = window.setInterval(() => {
      if (stopped || Date.now() - last < 10 * 60 * 1000) {
        return;
      }
      last = Date.now();
      if (flying) {
        return;
      }
      flying = true;
      void requireSaved().then(() => createSnapshot(pageId, "auto"))
        .catch(() => undefined)
        .finally(() => {
          flying = false;
        });
    }, 200);
    return () => {
      stopped = true;
      window.clearInterval(clock);
    };
  }, [pageId]);
}
