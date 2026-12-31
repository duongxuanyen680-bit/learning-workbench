import { createExtension, insertOrUpdateBlockForSlashMenu } from "@blocknote/core";
import { sessionOf, bindEditorSession, remoteHistory, EditorPageContext } from "./block-session";
import { duplicateBlock, moveBlockTo } from "./block-actions";
import { PagePicker } from "./block-menu";
import { Plugin, TextSelection } from "prosemirror-state";
import { mathDollar, FORMULA_CAP, schema, PageListContext } from "./editor-schema";
import { Component, useContext, useState, useRef, useEffect, type ReactNode, type ChangeEvent } from "react";
import type { PageBlock, FileBlockType, LivePage } from "@workbench/domain";
import { removeDraft, downloadDraft, draftPrefix, readDrafts, type Draft } from "../pages/editor-save";
import { databaseNotSaved, useAutoSnapshot, useEditorSaving } from "./editor-saving";
import {
  toInitial,
  draftBlocks,
  blockTreeHasDatabase,
  serverRows,
  asBlocks,
  baseline,
  sameVisible,
  readable,
  type Snap,
} from "./editor-content";
import { Compare } from "./editor-compare";
import { useCreateBlockNote } from "@blocknote/react";
import { zh } from "@blocknote/core/locales";
import { SchemeContext } from "../ui/appearance";
import { EditorMenus } from "./editor-menus";
import { useUploadQueue, filesFromTransfer, fileAccept, UploadJobList, type ReadyUpload } from "../files/uploads";
import { createDatabase } from "../api/databases";
import { loadPageBlocks } from "../api/blocks";
import { pageLabel } from "../pages/page-tree";
import { BlockNoteView } from "@blocknote/ariakit";
import { Backlinks } from "../pages/backlinks";

const UNREADABLE = "这一页有一块读不出来，没有打开编辑器，也没有保存。";

const workbenchExtension = createExtension({
  key: "workbenchEditor",
  keyboardShortcuts: {
    "Alt-ArrowUp": ({ editor }) => {
      editor.moveBlocksUp();
      return true;
    },
    "Alt-ArrowDown": ({ editor }) => {
      editor.moveBlocksDown();
      return true;
    },
    "Mod-z": ({ editor }) => {
      const api = sessionOf(editor);
      if (api?.undo()) {
        return true;
      }
      return editor.undo();
    },
    "Mod-Shift-z": ({ editor }) => {
      const api = sessionOf(editor);
      if (api?.redo()) {
        return true;
      }
      return editor.redo();
    },
    "Mod-y": ({ editor }) => {
      const api = sessionOf(editor);
      if (api?.redo()) {
        return true;
      }
      return editor.redo();
    },
    "Mod-d": ({ editor }) => {
      const block = editor.getTextCursorPosition().block;
      if (!block) {
        return false;
      }
      duplicateBlock(editor, block.id);
      return true;
    },
    "Mod-Shift-p": ({ editor }) => {
      const api = sessionOf(editor);
      const block = editor.getTextCursorPosition().block;
      if (!api || !block) {
        return false;
      }
      api.move(block.id);
      return true;
    },
    ArrowDown: ({ editor }) => {
      const { block, nextBlock } = editor.getTextCursorPosition();
      if (block.type !== "mathBlock" || nextBlock) {
        return false;
      }
      const [paragraph] = editor.insertBlocks([{ type: "paragraph" }], block, "after");
      if (!paragraph) {
        return false;
      }
      editor.setTextCursorPosition(paragraph, "start");
      return true;
    },
  },
  prosemirrorPlugins: [
    new Plugin({
      key: mathDollar,
      props: {
        handleKeyDown(view, event) {
          if (event.key !== "Enter" || event.shiftKey || event.altKey || event.metaKey || event.ctrlKey) {
            return false;
          }
          const { selection } = view.state;
          if (selection.empty) {
            return false;
          }
          const node = view.state.doc.nodeAt(selection.from);
          if (!node || node.type.name !== "mathInline" || selection.from + node.nodeSize !== selection.to) {
            return false;
          }
          const dom = view.nodeDOM(selection.from);
          const preview = dom instanceof HTMLElement ? dom.querySelector(".math-inline-preview") : null;
          if (!(preview instanceof HTMLElement)) {
            return false;
          }
          preview.click();
          return true;
        },
      },
      appendTransaction(transactions, _old, state) {
        if (!transactions.some((transaction) => transaction.docChanged)) {
          return null;
        }
        if (transactions.some((transaction) => transaction.getMeta("mathDollar"))) {
          return null;
        }
        const { selection } = state;
        if (!selection.empty) {
          return null;
        }
        const parent = selection.$from.parent;
        if (!parent.isTextblock) {
          return null;
        }
        const parentName = parent.type.name;
        if (parentName === "mathInline" || parentName === "mathBlock" || parentName === "codeBlock") {
          return null;
        }
        const before = parent.textBetween(0, selection.$from.parentOffset, "\n", "\u0000");
        const match = /\$\$([^$\n\u0000]+)\$\$$/.exec(before);
        const latex = match?.[1];
        if (!match || !latex || latex.length > FORMULA_CAP) {
          return null;
        }
        const type = state.schema.nodes.mathInline;
        if (!type) {
          return null;
        }
        let node;
        try {
          node = type.create({ formula: latex });
        } catch {
          return null;
        }
        const from = selection.$from.pos - match[0].length;
        const tr = state.tr.replaceWith(from, selection.$from.pos, node);
        const after = tr.mapping.map(selection.$from.pos, 1);
        tr.setSelection(TextSelection.create(tr.doc, after));
        tr.setMeta("mathDollar", true);
        return tr;
      },
    }),
  ],
});

class EditorGuard extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return <p role="alert">{UNREADABLE}</p>;
    }
    return this.props.children;
  }
}

function paragraphIsSlashSlot(block: { type: string; content: unknown }): boolean {
  if (block.type !== "paragraph" || !Array.isArray(block.content)) {
    return false;
  }
  if (block.content.length === 0) {
    return true;
  }
  if (block.content.length !== 1) {
    return false;
  }
  const item = block.content[0] as { type?: string; text?: string };
  const text = item?.type === "text" ? item.text : undefined;
  return text === "/" || (text !== undefined && text.trim() === "");
}

function EditorSession({
  pageId,
  blocks,
  draftKey,
  recovery,
  onTemplate,
}: {
  pageId: string;
  blocks: PageBlock[];
  draftKey: string;
  recovery: Draft<Snap[]> | null;
  onTemplate?: (blockId: string) => void;
}) {
  const initial = toInitial(recovery ? draftBlocks(recovery.value) : blocks);
  const editor = useCreateBlockNote(
    {
      schema,
      dictionary: zh,
      animations: false,
      defaultStyles: false,
      autofocus: false,
      trailingBlock: true,
      tabBehavior: "prefer-navigate-ui",
      tables: { splitCells: false, cellBackgroundColor: false, cellTextColor: false, headers: false },
      extensions: [workbenchExtension],
      ...(initial.length > 0 ? { initialContent: initial as never } : {}),
    },
    [],
  );
  const scheme = useContext(SchemeContext);
  const [moveId, setMoveId] = useState<string | null>(null);
  const [menuNote, setMenuNote] = useState<string | null>(null);
  const creating = useRef<Promise<void> | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const pickRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<string | undefined>(undefined);
  const pickKind = useRef<FileBlockType>("fileBlock");
  const pages = useContext(PageListContext);

  const queue = useUploadQueue(pageId, placeFile);
  const enqueueRef = useRef(queue.enqueue);
  enqueueRef.current = queue.enqueue;
  const saving = useEditorSaving({
    pageId,
    blocks,
    draftKey,
    recovery,
    read: () => asBlocks(editor.document),
    background: {
      pending: () => queue.pending() || !!creating.current,
      async settled() {
        await creating.current;
        await queue.settled();
      },
    },
  });
  const { problem, setProblem, comparison } = saving;
  useAutoSnapshot(pageId);

  useEffect(
    () => bindEditorSession(editor, { ...remoteHistory(editor), move: setMoveId, copied: setMenuNote }),
    [editor],
  );

  function placeFile(saved: ReadyUpload, replaceId?: string) {
    saving.touch();
    const spec = {
      type: saved.blockType,
      props: { fileId: saved.id, name: saved.name, contentType: saved.contentType },
    };
    const target = replaceId ? editor.getBlock(replaceId) : undefined;
    if (target) {
      try {
        // The slash menu already removed the "/query". Replace only a paragraph that is still empty.
        // A paragraph that still has text, or that the user typed into while the upload ran, stays.
        if (replaceId && paragraphIsSlashSlot(target)) {
          editor.updateBlock(replaceId, spec);
        } else {
          editor.insertBlocks([spec], target, "after");
        }
        return;
      } catch {
        // The slash block can be gone by the time the bytes finish uploading.
      }
    }
    const doc = editor.document;
    const last = doc[doc.length - 1];
    if (!last) {
      return;
    }
    const content = last.content;
    const empty = last.type === "paragraph" && Array.isArray(content) && content.length === 0;
    editor.insertBlocks([spec], last, empty ? "before" : "after");
  }

  useEffect(() => {
    const root = rootRef.current;
    if (!root) {
      return;
    }
    const allow = (event: DragEvent) => {
      if (event.dataTransfer?.types.includes("Files")) {
        event.preventDefault();
      }
    };
    const take = (event: DragEvent | ClipboardEvent) => {
      const transfer = event instanceof DragEvent ? event.dataTransfer : event.clipboardData;
      const files = filesFromTransfer(transfer);
      if (files.length === 0) {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      saving.touch();
      enqueueRef.current(files);
    };
    root.addEventListener("dragover", allow, true);
    root.addEventListener("drop", take, true);
    root.addEventListener("paste", take, true);
    return () => {
      root.removeEventListener("dragover", allow, true);
      root.removeEventListener("drop", take, true);
      root.removeEventListener("paste", take, true);
    };
  }, []);

  function addInlineDatabase() {
    return creating.current ??= createInline().finally(() => { creating.current = null; });
  }

  async function createInline() {
    const replaceId = editor.getTextCursorPosition().block.id;
    setProblem(null);
    let databaseId = "";
    try {
      const created = await createDatabase(pageId, "inline");
      databaseId = created.id;
      saving.touch();
      const target = editor.getBlock(replaceId);
      if (target && paragraphIsSlashSlot(target)) {
        editor.updateBlock(replaceId, { type: "databaseBlock", props: { databaseId } } as never);
      } else {
        insertOrUpdateBlockForSlashMenu(editor, { type: "databaseBlock", props: { databaseId } } as never);
      }
      setProblem(null);
      void saving.save();
    } catch {
      if (databaseId) {
        setProblem(databaseNotSaved(databaseId));
        return;
      }
      setProblem({ text: "没能新建数据库" });
    }
  }

  function retryDatabase(databaseId: string) {
    saving.touch();
    if (!blockTreeHasDatabase(editor.document, databaseId)) {
      const last = editor.document.at(-1);
      if (!last) {
        return;
      }
      try {
        editor.insertBlocks([{ type: "databaseBlock", props: { databaseId } } as never], last, "after");
      } catch {
        return;
      }
    }
    setProblem(null);
    void saving.save();
  }

  function onAttach(blockType: FileBlockType) {
    const input = pickRef.current;
    if (!input) {
      return;
    }
    replaceRef.current = editor.getTextCursorPosition().block.id;
    pickKind.current = blockType;
    input.accept = fileAccept(blockType);
    input.value = "";
    input.click();
  }

  function onPicked(event: ChangeEvent<HTMLInputElement>) {
    const files = event.target.files ? Array.from(event.target.files) : [];
    const replaceId = replaceRef.current;
    const blockType = pickKind.current;
    event.target.value = "";
    if (files.length === 0) {
      return;
    }
    saving.touch();
    queue.enqueue(files, { replaceId, blockType });
  }

  const moveTargets = pages
    .filter((page) => page.id !== pageId)
    .map((page) => ({ id: page.id, label: pageLabel(page.title) }));

  return (
    <EditorPageContext.Provider value={{ pageId, times: saving.times }}>
    <div className="page-editor" ref={rootRef}>
      {menuNote ? <p role="status">{menuNote}</p> : null}
      {problem ? (
        <p role="alert">
          {problem.text}
          {problem.databaseId ? (
            <button type="button" className="ghost" onClick={() => problem.databaseId && retryDatabase(problem.databaseId)}>
              再试一次
            </button>
          ) : null}
        </p>
      ) : null}
      {saving.state === "dirty" ? <p role="status" className="note">未保存{saving.kept === null ? "" : saving.kept ? " · 已保留本地草稿" : " · 本地草稿写入失败"}</p> : null}
      {saving.state === "dirty" && problem ? (
        <div className="draft-actions">
          <button type="button" className="ghost" onClick={() => void saving.save()}>重试保存</button>
          <button type="button" className="ghost" onClick={() => void saving.compare()}>比较版本</button>
          <button type="button" className="ghost" onClick={() => downloadDraft(pageId, saving.rows())}>另存草稿</button>
          {saving.kept ? (
            <button
              type="button"
              className="ghost"
              onClick={() => {
                if (saving.setAside()) {
                  setMenuNote("草稿已保留。现在可以离开，下次打开此页时可恢复。");
                }
              }}
            >
              保留草稿并允许离开
            </button>
          ) : null}
        </div>
      ) : null}
      {comparison?.stale ? <p className="note">无法获取最新版本，以下为打开页面时的内容。</p> : null}
      {comparison ? <Compare saved={comparison.blocks} local={saving.rows()} /> : null}
      {saving.state === "saved" && !problem ? (
        <p role="status" className="note">
          已保存
        </p>
      ) : null}
      <UploadJobList jobs={queue.jobs} />
      <input ref={pickRef} type="file" hidden onChange={onPicked} />
      <BlockNoteView
        editor={editor}
        theme={scheme === "dark" ? "dark" : "light"}
        slashMenu={false}
        formattingToolbar={false}
        sideMenu={false}
        filePanel={false}
        emojiPicker={false}
        comments={false}
        attributionTooltip={false}
        onChange={saving.changed}
      >
        <EditorMenus editor={editor} onAttach={onAttach} onDatabase={() => void addInlineDatabase()} onTemplate={onTemplate} />
      </BlockNoteView>
      <Backlinks pageId={pageId} />
      {moveId ? (
        <PagePicker
          title="移动到"
          pages={moveTargets}
          onClose={() => setMoveId(null)}
          onPick={(targetId) => {
            const blockId = moveId;
            setMoveId(null);
            void moveBlockTo(editor, blockId, targetId).catch(() => setProblem({ text: "没能移动这块" }));
          }}
        />
      ) : null}
    </div>
    </EditorPageContext.Provider>
  );
}

function useEditorStyles(): boolean {
  const [ready, setReady] = useState(false);
  useEffect(() => {
    let live = true;
    (async () => {
      try {
        await import("@blocknote/ariakit/style.css");
        await import("katex/dist/katex.min.css");
        await import("./editor.css");
      } catch {
        // A missing stylesheet must not trap the page on 正在读取.
      }
      if (live) {
        setReady(true);
      }
    })();
    return () => {
      live = false;
    };
  }, []);
  return ready;
}

export function PageEditor({
  pageId,
  pages,
  onTemplate,
}: {
  pageId: string;
  pages: readonly LivePage[];
  onTemplate?: (blockId: string) => void;
}) {
  const cssReady = useEditorStyles();
  const [key, setKey] = useState("");
  const [recovery, setRecovery] = useState<Draft<Snap[]> | null>(null);
  const [drafts, setDrafts] = useState<Draft<Snap[]>[]>([]);
  const [compare, setCompare] = useState(false);
  const [state, setState] = useState<{ kind: "loading" | "error" | "bad" | "ready"; blocks: PageBlock[] }>({
    kind: "loading",
    blocks: [],
  });

  useEffect(() => {
    let alive = true;
    setState({ kind: "loading", blocks: [] });
    Promise.all([loadPageBlocks(pageId), draftPrefix(pageId, "body").then(async (prefix) => ({
      key: prefix + crypto.randomUUID(), drafts: await readDrafts<Snap[]>(prefix).catch(() => []),
    }))]).then(
      ([blocks, local]) => {
        if (!alive) return;
        setKey(local.key);
        setRecovery(null);
        setDrafts(local.drafts.filter((draft) => {
          if (!sameVisible(blocks, draft.value)) return true;
          void removeDraft(draft.key, draft).catch(() => undefined);
          return false;
        }));
        setState(readable(blocks) ? { kind: "ready", blocks } : { kind: "bad", blocks: [] });
      },
      () => {
        if (alive) {
          setState({ kind: "error", blocks: [] });
        }
      },
    );
    return () => {
      alive = false;
    };
  }, [pageId]);

  if (state.kind === "loading" || (state.kind === "ready" && !cssReady)) {
    return <p role="status" className="loading">正在读取</p>;
  }
  if (state.kind === "error") {
    return <p role="alert">没能读取正文。刷新后再试。</p>;
  }
  if (state.kind === "bad") {
    return <p role="alert">{UNREADABLE}</p>;
  }
  const draft = drafts[0];
  if (draft && !recovery) {
    const safe = draft.base === baseline(serverRows(state.blocks)) && readable(draftBlocks(draft.value));
    return (
      <section className="page-editor" aria-label="恢复草稿">
        <p role="status">发现未提交的本地草稿，最近写入时间 {new Date(draft.persistedAt).toLocaleString()}。</p>
        {!safe ? <p role="alert">资料库版本已变化。请比较版本或另存草稿，避免覆盖新内容。</p> : null}
        <div className="draft-actions">
          {safe ? <button type="button" className="primary" onClick={() => setRecovery(draft)}>恢复草稿</button> : null}
          <button type="button" className="ghost" onClick={() => setCompare(!compare)}>比较版本</button>
          <button type="button" className="ghost" onClick={() => downloadDraft(pageId, draft.value)}>另存草稿</button>
          <button type="button" className="ghost" onClick={() => setDrafts([])}>保留草稿，打开已保存版本</button>
          <button type="button" className="ghost" onClick={() => {
            if (window.confirm("确定丢弃这份本地草稿？")) {
              void removeDraft(draft.key, draft).then(() => setDrafts(drafts.slice(1)));
            }
          }}>丢弃草稿</button>
        </div>
        {compare ? <Compare saved={state.blocks} local={draft.value} /> : null}
      </section>
    );
  }
  return (
    <PageListContext.Provider value={pages}>
      <EditorGuard key={pageId}>
        <EditorSession pageId={pageId} draftKey={recovery?.key ?? key} recovery={recovery} blocks={state.blocks} onTemplate={onTemplate} />
      </EditorGuard>
    </PageListContext.Provider>
  );
}
