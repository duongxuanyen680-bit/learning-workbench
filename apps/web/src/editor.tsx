import { SchemeContext } from "./appearance";
import {
  BLOCK_TYPES,
  MAX_LOCAL_BLOCK_OPS,
  MAX_RECORD_JSON_BYTES,
  ROW_ID_PATTERN,
  sortKeyBetween,
  type LivePage,
} from "@workbench/domain";
import {
  BlockNoteSchema,
  createExtension,
  createHeadingBlockSpec,
  defaultBlockSpecs,
  defaultInlineContentSpecs,
  defaultStyleSpecs,
  filterSuggestionItems,
  getDefaultSlashMenuItems,
  insertOrUpdateBlockForSlashMenu,
  type BlockNoteEditor,
} from "@blocknote/core";
import { zh } from "@blocknote/core/locales";
import {
  BasicTextStyleButton,
  BlockTypeSelect,
  CreateLinkButton,
  FormattingToolbar,
  FormattingToolbarController,
  SideMenu,
  SideMenuController,
  SuggestionMenuController,
  createReactBlockSpec,
  createReactInlineContentSpec,
  SourceBlockWithPreview,
  useCreateBlockNote,
  type SideMenuProps,
} from "@blocknote/react";
import { BlockNoteView } from "@blocknote/ariakit";
import katex from "katex";
import { redoDepth, undoDepth } from "prosemirror-history";
import { Plugin, PluginKey, TextSelection } from "prosemirror-state";
import { Component, createContext, useContext, useEffect, useLayoutEffect, useRef, useState, type ChangeEvent, type ReactNode } from "react";
import { BlockSaveError, createDatabase, createSnapshot, loadPageBlocks, putBlockDiff, type ServerBlock } from "./api";
import { downloadDraft, draftPrefix, readDrafts, registerEditor, removeDraft, requireSaved, undoDraft, writeDraft, type Draft } from "./editor-save";
import { Backlinks } from "./backlinks";
import { bindEditorSession, BlockDragHandle, duplicateBlock, EditorPageContext, moveBlockTo, PagePicker, sessionOf } from "./block-menu";
import { DatabaseTable } from "./database-table";
import { StoredFileBlock } from "./file-block";
import { pageLabel } from "./page-tree";
import { filesFromTransfer, UploadJobList, useUploadQueue, type FileBlockType, type ReadyUpload } from "./uploads";

const UNREADABLE = "这一页有一块读不出来，没有打开编辑器，也没有保存。";
const OFFLINE = "没能保存正文。这段还在页面上，恢复网络后再试。";
const TOO_BIG = "这一块超过 32KB，没有写入。内容还在编辑器里。";
const TOO_MANY = "本次改动超过本地保存上限，内容仍在编辑器里。请分次修改或另存草稿。";
const CONFLICT = "没能保存。这一页在别处被改过。你输入的还在。";
const FORMULA_CAP = 4000;

type ExtraEntry = {
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  at?: number;
};
const BLOCK_TYPES_SET = new Set<string>(BLOCK_TYPES);
const INLINE_TYPES = new Set([
  "paragraph",
  "heading",
  "bulletListItem",
  "numberedListItem",
  "checkListItem",
  "toggleListItem",
  "quote",
  "callout",
]);
const PLAIN_TYPES = new Set(["codeBlock", "mathBlock"]);
const NONE_TYPES = new Set(["divider", "databaseBlock", "columnList", "column"]);
const FILE_TYPES = new Set(["imageBlock", "fileBlock", "pdfBlock"]);
const FILE_ACCEPT: Record<FileBlockType, string> = {
  imageBlock: ".png,.jpg,.jpeg,.gif,.webp,image/png,image/jpeg,image/gif,image/webp",
  pdfBlock: ".pdf,application/pdf",
  fileBlock: ".png,.jpg,.jpeg,.gif,.webp,.pdf,.docx,.pptx,.xlsx,.md,.markdown,.txt",
};
const STYLE_KEYS = new Set(["bold", "italic", "underline", "strike", "code"]);
const SLASH_KEYS = new Set([
  "paragraph",
  "heading",
  "heading_2",
  "heading_3",
  "quote",
  "numbered_list",
  "bullet_list",
  "check_list",
  "toggle_list",
  "code_block",
  "table",
  "divider",
]);

const PageListContext = createContext<readonly LivePage[]>([]);

type EditorNode = {
  id: string;
  type: string;
  props: Record<string, unknown>;
  content?: unknown;
  children?: EditorNode[];
};

type Snap = {
  id: string;
  parentBlockId: string | null;
  sortKey: string;
  type: string;
  props: Record<string, unknown>;
  content: unknown;
  version: number | null;
  loaded: boolean;
};

function renderMath(source: string, displayMode: boolean): { html: string } | { error: true } | { empty: true } {
  if (source.trim() === "") {
    return { empty: true };
  }
  if (source.length > FORMULA_CAP) {
    return { error: true };
  }
  try {
    return {
      html: katex.renderToString(source, {
        throwOnError: true,
        displayMode,
        trust: false,
        maxExpand: 100,
        maxSize: 10,
        output: "htmlAndMathml",
      }),
    };
  } catch {
    return { error: true };
  }
}

function MathHtml({ source, displayMode }: { source: string; displayMode: boolean }) {
  const rendered = renderMath(source, displayMode);
  if (!("html" in rendered)) {
    return null;
  }
  return <span className={displayMode ? "math-display" : "math-inline"} dangerouslySetInnerHTML={{ __html: rendered.html }} />;
}

function FormulaError() {
  return (
    <span className="math-error" role="alert">
      公式有误
    </span>
  );
}

function MathInlineView(props: {
  inlineContent: { props: { formula: string } };
  updateInlineContent: (update: { type: "mathInline"; props: { formula: string } }) => void;
}) {
  const formula = props.inlineContent.props.formula ?? "";
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState(formula);
  const inputRef = useRef<HTMLInputElement>(null);
  const done = useRef(false);
  const rendered = renderMath(formula, false);

  useLayoutEffect(() => {
    if (editing) {
      inputRef.current?.focus();
    }
  }, [editing]);

  function open() {
    done.current = false;
    setDraft(formula);
    setEditing(true);
  }

  function commit(next: string) {
    if (done.current) {
      return;
    }
    done.current = true;
    setEditing(false);
    if (next !== formula) {
      props.updateInlineContent({ type: "mathInline", props: { formula: next } });
    }
  }

  if (editing) {
    return (
      <span className="math-inline-edit" contentEditable={false}>
        <input
          ref={inputRef}
          aria-label="公式源码"
          className="math-inline-source"
          value={draft}
          spellCheck={false}
          onChange={(event) => setDraft(event.target.value)}
          onMouseDownCapture={(event) => event.stopPropagation()}
          onBeforeInputCapture={(event) => event.stopPropagation()}
          onKeyDownCapture={(event) => {
            event.stopPropagation();
            if (event.key === "Enter") {
              event.preventDefault();
              commit(event.currentTarget.value);
            } else if (event.key === "Escape") {
              event.preventDefault();
              done.current = true;
              setDraft(formula);
              setEditing(false);
            }
          }}
          onBlur={(event) => commit(event.currentTarget.value)}
        />
      </span>
    );
  }

  return (
    <span
      className="bn-preview-container math-inline-preview"
      role="button"
      tabIndex={0}
      contentEditable={false}
      onMouseDownCapture={(event) => event.preventDefault()}
      onClick={open}
      onKeyDown={(event) => {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          event.stopPropagation();
          open();
        }
      }}
    >
      {"html" in rendered ? <MathHtml source={formula} displayMode={false} /> : "error" in rendered ? <FormulaError /> : <span className="bn-preview-placeholder-text">添加公式</span>}
    </span>
  );
}

// Atom so the caret cannot enter the formula. Text typed after $$ stays in the paragraph.
const mathInlineSpec = createReactInlineContentSpec(
  {
    type: "mathInline",
    content: "none",
    propSchema: {
      formula: { default: "" },
    },
  },
  {
    render: MathInlineView,
  },
);

const mathBlockSpec = createReactBlockSpec(
  {
    type: "mathBlock",
    content: "plain",
    propSchema: {},
  },
  {
    meta: { hasPreview: true },
    render: (props) => {
      const source = plainToString(props.block.content);
      const rendered = renderMath(source, true);
      return (
        <SourceBlockWithPreview
          block={props.block}
          editor={props.editor}
          contentRef={props.contentRef}
          source={source}
          preview={"html" in rendered ? <MathHtml source={source} displayMode /> : undefined}
          error={"error" in rendered ? <FormulaError /> : undefined}
          errorPreview={<FormulaError />}
          emptySourcePlaceholder="添加公式"
          sourcePlaceholder="公式源码"
        />
      );
    },
  },
)();

const calloutSpec = createReactBlockSpec(
  {
    type: "callout",
    content: "inline",
    propSchema: {},
  },
  {
    render: (props) => (
      <div className="callout">
        <span className="callout-label">提示</span>
        <div ref={props.contentRef} />
      </div>
    ),
  },
)();

const pageMentionSpec = createReactInlineContentSpec(
  {
    type: "pageMention",
    content: "none",
    propSchema: {
      pageId: { default: "" },
    },
  },
  {
    render: (props) => {
      const pages = useContext(PageListContext);
      const pageId = props.inlineContent.props.pageId;
      const title = pages.find((page) => page.id === pageId)?.title ?? "";
      return (
        <span className="page-mention" data-page-id={pageId}>
          {pageLabel(title)}
        </span>
      );
    },
  },
);

function storedFileSpec(type: FileBlockType) {
  return createReactBlockSpec(
    {
      type,
      content: "none",
      propSchema: {
        fileId: { default: "" },
        name: { default: "" },
        contentType: { default: "" },
      },
    },
    {
      render: (props) => <StoredFileBlock blockType={type} fileId={props.block.props.fileId} name={props.block.props.name} />,
    },
  )();
}

const imageBlockSpec = storedFileSpec("imageBlock");
const pdfBlockSpec = storedFileSpec("pdfBlock");
const fileBlockSpec = storedFileSpec("fileBlock");

function keepColumnKey(event: { stopPropagation: () => void }) {
  event.stopPropagation();
}

function keepColumnPointer(event: { stopPropagation: () => void; preventDefault: () => void }) {
  event.preventDefault();
  event.stopPropagation();
}

type ColumnNode = { id: string; type: string; children?: readonly ColumnNode[] };

function columnTotal(editor: { document: readonly ColumnNode[] }, blockId: string): number {
  function walk(nodes: readonly ColumnNode[], parent: ColumnNode | null): number | null {
    for (const node of nodes) {
      if (node.id === blockId) {
        if (!parent || parent.type !== "columnList") {
          return 0;
        }
        return parent.children?.filter((child) => child.type === "column").length ?? 0;
      }
      const nested = walk(node.children ?? [], node);
      if (nested !== null) {
        return nested;
      }
    }
    return null;
  }
  return walk(editor.document, null) ?? 0;
}

const columnListSpec = createReactBlockSpec(
  {
    type: "columnList",
    content: "none",
    propSchema: {},
    layoutOnly: true,
    children: { allow: ["column"], min: 2, dissolve: false },
  },
  {
    renderFrame: (props) => {
      const count = props.block.children.filter((child) => child.type === "column").length;
      return (
        <div className="column-list">
          <div ref={props.slotRef} />
          <div className="column-actions" contentEditable={false} onKeyDown={keepColumnKey} onMouseDown={keepColumnPointer} onPointerDown={keepColumnPointer}>
            <button
              type="button"
              className="column-btn"
              disabled={count >= 3}
              onKeyDown={keepColumnKey}
              onClick={(event) => {
                event.stopPropagation();
                if (count >= 3) {
                  return;
                }
                props.editor.insertBlocks([{ type: "column", children: [{ type: "paragraph" }] }] as never, props.block, "last-child");
              }}
            >
              加一栏
            </button>
          </div>
        </div>
      );
    },
  },
)();

const columnSpec = createReactBlockSpec(
  {
    type: "column",
    content: "none",
    propSchema: {},
    layoutOnly: true,
    placeable: "namedOnly",
    children: { allow: "blocks", exclude: ["columnList"] },
  },
  {
    renderFrame: (props) => {
      const count = columnTotal(props.editor, props.block.id);
      return (
        <div className="column" data-column="">
          <div ref={props.slotRef} />
          {count > 2 ? (
            <button
              type="button"
              className="column-btn"
              contentEditable={false}
              onKeyDown={keepColumnKey}
              onMouseDown={keepColumnPointer}
              onPointerDown={keepColumnPointer}
              onClick={(event) => {
                event.stopPropagation();
                props.editor.removeBlocks([props.block]);
              }}
            >
              去掉这一栏
            </button>
          ) : null}
        </div>
      );
    },
  },
)();

const databaseBlockSpec = createReactBlockSpec(
  {
    type: "databaseBlock",
    content: "none",
    propSchema: {
      databaseId: { default: "" },
    },
  },
  {
    render: (props) => {
      const databaseId = props.block.props.databaseId;
      if (!databaseId) {
        return <div className="db-embed" contentEditable={false} />;
      }
      return (
        <div
          className="db-embed"
          contentEditable={false}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => event.stopPropagation()}
          onKeyDown={(event) => {
            if (event.target instanceof Element && event.target.closest("[data-db-drag]")) {
              return;
            }
            event.stopPropagation();
          }}
        >
          <DatabaseTable databaseId={databaseId} variant="inline" />
        </div>
      );
    },
  },
)();

const { audio: _audio, file: _file, image: _image, video: _video, heading: _heading, ...builtinBlocks } = defaultBlockSpecs;
const { textColor: _textColor, backgroundColor: _backgroundColor, ...styleSpecs } = defaultStyleSpecs;

const schema = BlockNoteSchema.create({
  blockSpecs: {
    ...builtinBlocks,
    heading: createHeadingBlockSpec({ levels: [1, 2, 3], allowToggleHeadings: false }),
    callout: calloutSpec,
    mathBlock: mathBlockSpec,
    imageBlock: imageBlockSpec,
    pdfBlock: pdfBlockSpec,
    fileBlock: fileBlockSpec,
    databaseBlock: databaseBlockSpec,
    columnList: columnListSpec,
    column: columnSpec,
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    mathInline: mathInlineSpec,
    pageMention: pageMentionSpec,
  },
  styleSpecs,
});

const mathDollar = new PluginKey("mathDollar");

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

function plainToString(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  let text = "";
  for (const item of content) {
    if (typeof item === "string") {
      text += item;
    } else if (item && typeof item === "object" && "text" in item && typeof item.text === "string") {
      text += item.text;
    }
  }
  return text;
}

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalize);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) {
        out[key] = normalize(item);
      }
    }
    return out;
  }
  return value;
}

function canon(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function canonicalInline(content: unknown): unknown {
  if (!Array.isArray(content)) {
    return content ?? [];
  }
  return content.map((item) => {
    if (!item || typeof item !== "object") {
      return item;
    }
    const node = item as Record<string, unknown>;
    if (node.type === "mathInline") {
      const props = node.props && typeof node.props === "object" ? (node.props as Record<string, unknown>) : {};
      const formula = typeof props.formula === "string" ? props.formula : plainToString(node.content);
      return { type: "mathInline", props: { formula } };
    }
    if (node.type === "link") {
      return { ...normalize(node) as Record<string, unknown>, content: canonicalInline(node.content ?? []) };
    }
    return normalize(node);
  });
}

function storedProps(type: string, props: Record<string, unknown>): Record<string, unknown> {
  if (type === "columnList" || type === "column") {
    return {};
  }
  if (type === "databaseBlock") {
    return { databaseId: typeof props.databaseId === "string" ? props.databaseId : "" };
  }
  if (!FILE_TYPES.has(type)) {
    return props;
  }
  return {
    fileId: typeof props.fileId === "string" ? props.fileId : "",
    name: typeof props.name === "string" ? props.name : "",
    contentType: typeof props.contentType === "string" ? props.contentType : "",
  };
}

function canonicalContent(type: string, content: unknown): unknown {
  if (PLAIN_TYPES.has(type)) {
    return plainToString(content);
  }
  if (NONE_TYPES.has(type) || FILE_TYPES.has(type)) {
    return null;
  }
  if (INLINE_TYPES.has(type)) {
    return content == null ? [] : canonicalInline(content);
  }
  return content == null ? null : normalize(content);
}

function stylesOk(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return Object.keys(value).every((key) => STYLE_KEYS.has(key));
}

function inlineOk(value: unknown): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  for (const item of value) {
    if (!item || typeof item !== "object") {
      return false;
    }
    const node = item as Record<string, unknown>;
    if (node.type === "text") {
      if (typeof node.text !== "string" || (node.styles != null && !stylesOk(node.styles))) {
        return false;
      }
    } else if (node.type === "link") {
      const props = node.props;
      const href = node.href ?? (props && typeof props === "object" ? (props as Record<string, unknown>).href : undefined);
      if (typeof href !== "string" || !inlineOk(node.content ?? [])) {
        return false;
      }
    } else if (node.type === "mathInline") {
      const props = node.props;
      const formula = props && typeof props === "object" && !Array.isArray(props) ? (props as Record<string, unknown>).formula : undefined;
      const legacy = typeof node.content === "string" || Array.isArray(node.content);
      if (typeof formula !== "string" && !legacy && formula != null) {
        return false;
      }
      if (props != null && (typeof props !== "object" || Array.isArray(props))) {
        return false;
      }
    } else if (node.type === "pageMention") {
      const props = node.props;
      if (!props || typeof props !== "object" || typeof (props as Record<string, unknown>).pageId !== "string") {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function contentShapeOk(block: ServerBlock): boolean {
  if (block.type === "heading" && "level" in block.props) {
    const level = block.props.level;
    if (level !== 1 && level !== 2 && level !== 3) {
      return false;
    }
  }
  if (INLINE_TYPES.has(block.type)) {
    return block.content == null || inlineOk(block.content);
  }
  if (PLAIN_TYPES.has(block.type)) {
    return block.content == null || typeof block.content === "string" || Array.isArray(block.content);
  }
  if (block.type === "databaseBlock") {
    return block.content == null && Object.keys(block.props).length === 1 && typeof block.props.databaseId === "string" && block.props.databaseId.length > 0;
  }
  if (block.type === "columnList" || block.type === "column") {
    return block.content == null && Object.keys(block.props).length === 0;
  }
  if (NONE_TYPES.has(block.type)) {
    return block.content == null;
  }
  if (FILE_TYPES.has(block.type)) {
    if (block.content != null) {
      return false;
    }
    const keys = Object.keys(block.props);
    return keys.length === 3 && typeof block.props.fileId === "string" && typeof block.props.name === "string" && typeof block.props.contentType === "string";
  }
  if (block.type === "table") {
    return block.content == null || (typeof block.content === "object" && !Array.isArray(block.content));
  }
  return false;
}

function readable(blocks: readonly ServerBlock[]): boolean {
  const ids = new Set<string>();
  for (const block of blocks) {
    if (!ROW_ID_PATTERN.test(block.id) || ids.has(block.id) || !BLOCK_TYPES_SET.has(block.type)) {
      return false;
    }
    ids.add(block.id);
  }
  const parentOf = new Map(blocks.map((block) => [block.id, block.parentBlockId]));
  for (const parent of parentOf.values()) {
    if (parent !== null && !ids.has(parent)) {
      return false;
    }
  }
  const mark = new Map<string, number>();
  function visit(id: string): boolean {
    const state = mark.get(id) ?? 0;
    if (state === 1) {
      return true;
    }
    if (state === 2) {
      return false;
    }
    mark.set(id, 1);
    const parent = parentOf.get(id);
    if (parent && visit(parent)) {
      return true;
    }
    mark.set(id, 2);
    return false;
  }
  for (const id of ids) {
    if (visit(id)) {
      return false;
    }
  }
  return blocks.every(contentShapeOk);
}

function canKeep(key: string, prev: string | null): boolean {
  if (prev !== null && key <= prev) {
    return false;
  }
  try {
    sortKeyBetween(key, null);
    return true;
  } catch {
    return false;
  }
}

function assignKeys(nodes: readonly { id: string }[], previous: ReadonlyMap<string, Snap>): string[] {
  const assigned: string[] = [];
  let prev: string | null = null;
  for (let index = 0; index < nodes.length; index += 1) {
    const existing = previous.get(nodes[index]!.id)?.sortKey;
    if (existing && canKeep(existing, prev)) {
      assigned.push(existing);
      prev = existing;
      continue;
    }
    let upper: string | null = null;
    for (let next = index + 1; next < nodes.length; next += 1) {
      const candidate = previous.get(nodes[next]!.id)?.sortKey;
      if (candidate && canKeep(candidate, prev)) {
        upper = candidate;
        break;
      }
    }
    const key = sortKeyBetween(prev, upper);
    assigned.push(key);
    prev = key;
  }
  return assigned;
}

function asBlocks(value: unknown): EditorNode[] {
  return Array.isArray(value) ? (value as EditorNode[]) : [];
}

function serverRows(blocks: readonly ServerBlock[]): Map<string, Snap> {
  const map = new Map<string, Snap>();
  for (const block of blocks) {
    map.set(block.id, {
      id: block.id,
      parentBlockId: block.parentBlockId,
      sortKey: block.sortKey,
      type: block.type,
      props: storedProps(block.type, (normalize(block.props) as Record<string, unknown>) ?? {}),
      content: canonicalContent(block.type, block.content),
      version: block.version,
      loaded: true,
    });
  }
  return map;
}

function rowsFromDocument(nodes: readonly EditorNode[], previous: ReadonlyMap<string, Snap>): Snap[] {
  const out: Snap[] = [];
  function walk(children: readonly EditorNode[], parent: string | null) {
    const keys = assignKeys(children, previous);
    children.forEach((node, index) => {
      const prev = previous.get(node.id);
      out.push({
        id: node.id,
        parentBlockId: parent,
        sortKey: keys[index] ?? sortKeyBetween(null, null),
        type: node.type,
        props: storedProps(node.type, (normalize(node.props) as Record<string, unknown>) ?? {}),
        content: canonicalContent(node.type, node.content),
        version: prev?.version ?? null,
        loaded: prev?.loaded ?? false,
      });
      walk(node.children ?? [], node.id);
    });
  }
  walk(nodes, null);
  return out;
}

function baseline(rows: ReadonlyMap<string, Snap>) {
  return JSON.stringify([...rows.values()].filter((row) => row.loaded).map((row) => [row.id, row.version]).sort());
}

function draftBlocks(rows: Snap[]): ServerBlock[] {
  return rows.map((row) => ({ ...row, version: row.version ?? 0, updatedAt: "" }));
}

function Compare({ saved, local }: { saved: ServerBlock[]; local: Snap[] }) {
  const render = (rows: ServerBlock[]) => orderServer(rows).map((row) => {
    const text = plainToString(row.content);
    return text || JSON.stringify([row.type, row.props, row.content]);
  }).join("\n");
  return (
    <div className="draft-comparison">
      <div>资料库中的版本<pre>{render(saved)}</pre></div>
      <div>本地草稿<pre>{render(draftBlocks(local))}</pre></div>
    </div>
  );
}

function emptyUnsaved(row: Snap, rows: readonly Snap[]): boolean {
  if (row.loaded || row.type !== "paragraph" || rows.some((item) => item.parentBlockId === row.id)) {
    return false;
  }
  return row.content == null || row.content === "" || (Array.isArray(row.content) && row.content.length === 0);
}

function userEdited(saved: Snap, row: Snap): boolean {
  return saved.parentBlockId !== row.parentBlockId
    || saved.sortKey !== row.sortKey
    || saved.type !== row.type
    || canon(saved.content) !== canon(row.content);
}

function orderServer(blocks: readonly ServerBlock[]): ServerBlock[] {
  const groups = new Map<string | null, ServerBlock[]>();
  for (const block of blocks) {
    const list = groups.get(block.parentBlockId) ?? [];
    list.push(block);
    groups.set(block.parentBlockId, list);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.id < b.id ? -1 : 1));
  }
  const out: ServerBlock[] = [];
  function walk(parent: string | null) {
    for (const block of groups.get(parent) ?? []) {
      out.push(block);
      walk(block.id);
    }
  }
  walk(null);
  return out;
}

function visibleProps(type: string, props: Record<string, unknown>) {
  // BlockNote materializes defaults on undo, even when older server rows omit them.
  const spec = schema.blockSchema[type as keyof typeof schema.blockSchema];
  const result = { ...props };
  for (const [name, property] of Object.entries(spec?.propSchema ?? {})) {
    if (result[name] === property.default) delete result[name];
  }
  return canon(result);
}

function sameVisible(server: readonly ServerBlock[], local: readonly Snap[]): boolean {
  const filtered = local.filter((row) => !emptyUnsaved(row, local));
  const ordered = orderServer(server);
  if (ordered.length !== filtered.length) {
    return false;
  }
  for (let index = 0; index < ordered.length; index += 1) {
    const left = ordered[index]!;
    const right = filtered[index]!;
    if (left.id !== right.id || left.parentBlockId !== right.parentBlockId || left.type !== right.type) {
      return false;
    }
    if (visibleProps(left.type, left.props) !== visibleProps(right.type, right.props)
      || canon(canonicalContent(left.type, left.content)) !== canon(right.content)) {
      return false;
    }
  }
  return true;
}

type DiffRow = {
  id: string;
  parentBlockId: string | null;
  sortKey: string;
  type: string;
  props: Record<string, unknown>;
  content: unknown;
  baseVersion: number | null;
};

function diffRows(current: readonly Snap[], previous: ReadonlyMap<string, Snap>): { upserts: DiffRow[]; deletes: { id: string; baseVersion: number }[] } {
  const upserts: DiffRow[] = [];
  const seen = new Set<string>();
  for (const row of current) {
    seen.add(row.id);
    const prev = previous.get(row.id);
    const changed = !prev || prev.parentBlockId !== row.parentBlockId || prev.sortKey !== row.sortKey || prev.type !== row.type || canon(prev.props) !== canon(row.props) || canon(prev.content) !== canon(row.content);
    if (!changed) {
      continue;
    }
    upserts.push({
      id: row.id,
      parentBlockId: row.parentBlockId,
      sortKey: row.sortKey,
      type: row.type,
      props: row.props,
      content: row.content === undefined ? null : row.content,
      baseVersion: prev?.version ?? null,
    });
  }
  const deletes: { id: string; baseVersion: number }[] = [];
  for (const [id, prev] of previous) {
    if (prev.loaded && !seen.has(id) && prev.version !== null) {
      deletes.push({ id, baseVersion: prev.version });
    }
  }
  return { upserts, deletes };
}

function recordBytes(props: unknown, content: unknown): number {
  return new TextEncoder().encode(JSON.stringify({ props, content })).length;
}

function toInitial(blocks: readonly ServerBlock[]): EditorNode[] {
  const groups = new Map<string | null, ServerBlock[]>();
  for (const block of blocks) {
    const list = groups.get(block.parentBlockId) ?? [];
    list.push(block);
    groups.set(block.parentBlockId, list);
  }
  for (const list of groups.values()) {
    list.sort((a, b) => (a.sortKey < b.sortKey ? -1 : a.sortKey > b.sortKey ? 1 : a.id < b.id ? -1 : 1));
  }
  function contentOf(block: ServerBlock): unknown {
    if (PLAIN_TYPES.has(block.type)) {
      return plainToString(block.content);
    }
    if (NONE_TYPES.has(block.type) || FILE_TYPES.has(block.type)) {
      return undefined;
    }
    if (block.content == null && INLINE_TYPES.has(block.type)) {
      return [];
    }
    return block.content;
  }
  function walk(parent: string | null): EditorNode[] {
    return (groups.get(parent) ?? []).map((block) => {
      const node: EditorNode = {
        id: block.id,
        type: block.type,
        props: block.props,
        children: walk(block.id),
      };
      const content = contentOf(block);
      if (content !== undefined) {
        node.content = content;
      }
      return node;
    });
  }
  return walk(null);
}

function blockTreeHasDatabase(value: unknown, databaseId: string): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  for (const item of value) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const block = item as { type?: string; props?: { databaseId?: unknown }; children?: unknown };
    if (block.type === "databaseBlock" && block.props?.databaseId === databaseId) {
      return true;
    }
    if (blockTreeHasDatabase(block.children, databaseId)) {
      return true;
    }
  }
  return false;
}

function stripSlashQuery(content: unknown): unknown[] | null {
  if (!Array.isArray(content)) {
    return null;
  }
  const next = content.map((item) => {
    if (typeof item === "object" && item !== null) {
      return { ...(item as Record<string, unknown>) };
    }
    return item;
  });
  for (let index = next.length - 1; index >= 0; index -= 1) {
    const item = next[index] as { type?: string; text?: string };
    if (item?.type === "text" && typeof item.text === "string") {
      const at = item.text.lastIndexOf("/");
      if (at >= 0) {
        item.text = item.text.slice(0, at);
      }
      break;
    }
  }
  return next.filter((item) => {
    const text = item as { type?: string; text?: string };
    return !(text?.type === "text" && text.text === "");
  });
}

function slashItems(
  editor: BlockNoteEditor<any, any, any>,
  query: string,
  onAttach: (blockType: FileBlockType) => void,
  onDatabase: () => void,
  onTemplate?: (blockId: string) => void,
) {
  const defaults = getDefaultSlashMenuItems(editor).filter((item) => SLASH_KEYS.has(String(item.key)));
  const extras = [
    {
      title: "提示",
      aliases: ["callout", "提示"],
      subtext: "浅灰提示",
      onItemClick: () => {
        insertOrUpdateBlockForSlashMenu(editor, { type: "callout" } as never);
      },
    },
    {
      title: "公式",
      aliases: ["math", "公式"],
      subtext: "公式块",
      onItemClick: () => {
        insertOrUpdateBlockForSlashMenu(editor, { type: "mathBlock" } as never);
      },
    },
    {
      title: "行内公式",
      aliases: ["math", "行内"],
      subtext: "插入行内公式",
      onItemClick: () => {
        editor.insertInlineContent([{ type: "mathInline", props: { formula: "" } }] as never);
      },
    },
    {
      title: "图片",
      aliases: ["image", "图片", "png"],
      subtext: "上传图片",
      onItemClick: () => onAttach("imageBlock"),
    },
    {
      title: "文件",
      aliases: ["file", "文件"],
      subtext: "上传文件",
      onItemClick: () => onAttach("fileBlock"),
    },
    {
      title: "PDF",
      aliases: ["pdf", "PDF"],
      subtext: "上传 PDF",
      onItemClick: () => onAttach("pdfBlock"),
    },
    {
      title: "数据库",
      aliases: ["database", "数据库"],
      subtext: "内联数据库",
      onItemClick: () => onDatabase(),
    },
    {
      title: "分栏",
      aliases: ["columns", "分栏", "两栏"],
      subtext: "两栏并排",
      onItemClick: () => {
        insertOrUpdateBlockForSlashMenu(editor, {
          type: "columnList",
          children: [
            { type: "column", children: [{ type: "paragraph" }] },
            { type: "column", children: [{ type: "paragraph" }] },
          ],
        } as never);
      },
    },
  ];
  if (onTemplate) {
    extras.push({
      title: "模板",
      aliases: ["template", "模板"],
      subtext: "插入模板",
      onItemClick: () => {
        const block = editor.getTextCursorPosition().block;
        const content = stripSlashQuery(block.content);
        if (content) {
          editor.updateBlock(block.id, { content } as never);
        }
        onTemplate(block.id);
      },
    });
  }
  return filterSuggestionItems([...defaults, ...extras], query);
}

function mentionItems(editor: BlockNoteEditor<any, any, any>, pages: readonly LivePage[], query: string) {
  const items = pages.map((page) => ({
    title: pageLabel(page.title),
    aliases: [page.title, page.id],
    onItemClick: () => {
      editor.insertInlineContent([{ type: "pageMention", props: { pageId: page.id } }] as never);
    },
  }));
  return filterSuggestionItems(items, query);
}

function EditorSideMenu(props: SideMenuProps) {
  return (
    <SideMenu {...props}>
      <BlockDragHandle />
    </SideMenu>
  );
}

function EditorMenus({
  editor,
  onAttach,
  onDatabase,
  onTemplate,
}: {
  editor: BlockNoteEditor<any, any, any>;
  onAttach: (blockType: FileBlockType) => void;
  onDatabase: () => void;
  onTemplate?: (blockId: string) => void;
}) {
  const pages = useContext(PageListContext);
  return (
    <>
      <FormattingToolbarController
        formattingToolbar={() => (
          <FormattingToolbar>
            <BlockTypeSelect />
            <BasicTextStyleButton basicTextStyle="bold" />
            <BasicTextStyleButton basicTextStyle="italic" />
            <BasicTextStyleButton basicTextStyle="underline" />
            <BasicTextStyleButton basicTextStyle="strike" />
            <BasicTextStyleButton basicTextStyle="code" />
            <CreateLinkButton />
          </FormattingToolbar>
        )}
      />
      <SuggestionMenuController triggerCharacter="/" getItems={async (query) => slashItems(editor, query, onAttach, onDatabase, onTemplate)} />
      <SuggestionMenuController triggerCharacter="@" getItems={async (query) => mentionItems(editor, pages, query)} />
      <SideMenuController sideMenu={EditorSideMenu} />
    </>
  );
}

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
  blocks: ServerBlock[];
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
  const [alert, setAlert] = useState<string | null>(null);
  const [attach, setAttach] = useState<{ databaseId: string } | null>(null);
  const [saved, setSaved] = useState(false);
  const [moveId, setMoveId] = useState<string | null>(null);
  const [menuNote, setMenuNote] = useState<string | null>(null);
  const [times, setTimes] = useState<ReadonlyMap<string, string>>(() => new Map(blocks.map((block) => [block.id, block.updatedAt])));
  const extraUndo = useRef<ExtraEntry[]>([]);
  const extraRedo = useRef<ExtraEntry[]>([]);
  const acknowledged = useRef<Map<string, Snap>>(new Map());
  const ready = useRef(false);
  const userChanged = useRef(false);
  const alive = useRef(true);
  const timer = useRef(0);
  const revision = useRef(recovery?.revision ?? 0);
  const committed = useRef(0);
  const writing = useRef<Promise<boolean> | null>(null);
  const creating = useRef<Promise<void> | null>(null);
  const draftWrite = useRef(Promise.resolve(true));
  const leaveWithDraft = useRef(false);
  const [durable, setDurable] = useState<boolean | null>(recovery ? true : null);
  const [dirty, setDirty] = useState(Boolean(recovery));
  const [comparison, setComparison] = useState<ServerBlock[] | null>(null);
  const [cached, setCached] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const pickRef = useRef<HTMLInputElement>(null);
  const replaceRef = useRef<string | undefined>(undefined);
  const pickKind = useRef<FileBlockType>("fileBlock");
  const pages = useContext(PageListContext);

  useEffect(() => {
    return bindEditorSession(editor, {
      undo() {
        const entry = extraUndo.current[extraUndo.current.length - 1];
        if (!entry) {
          return false;
        }
        if (entry.at !== undefined && undoDepth(editor.prosemirrorState) !== entry.at) {
          return false;
        }
        extraUndo.current.pop();
        void entry.undo().then(
          () => {
            extraRedo.current.push(entry);
          },
          () => {
            extraUndo.current.push(entry);
          },
        );
        return true;
      },
      redo() {
        const entry = extraRedo.current[extraRedo.current.length - 1];
        if (!entry) {
          return false;
        }
        if (entry.at !== undefined && redoDepth(editor.prosemirrorState) === 0) {
          return false;
        }
        extraRedo.current.pop();
        void entry.redo().then(
          () => {
            extraUndo.current.push(entry);
          },
          () => {
            extraRedo.current.push(entry);
          },
        );
        return true;
      },
      push(entry) {
        extraUndo.current.push(entry);
        extraRedo.current = [];
      },
      duplicate(blockId) {
        duplicateBlock(editor, blockId);
      },
      move(blockId) {
        setMoveId(blockId);
      },
      copied(message) {
        setMenuNote(message);
      },
    });
  }, [editor]);

  function placeFile(saved: ReadyUpload, replaceId?: string) {
    userChanged.current = true;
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

  const queue = useUploadQueue(pageId, (saved, replaceId) => {
    placeFile(saved, replaceId);
  });
  const enqueueRef = useRef(queue.enqueue);
  enqueueRef.current = queue.enqueue;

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
      userChanged.current = true;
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
    setAlert(null);
    let databaseId = "";
    try {
      const created = await createDatabase(pageId, "inline");
      databaseId = created.id;
      userChanged.current = true;
      const target = editor.getBlock(replaceId);
      if (target && paragraphIsSlashSlot(target)) {
        editor.updateBlock(replaceId, { type: "databaseBlock", props: { databaseId } } as never);
      } else {
        insertOrUpdateBlockForSlashMenu(editor, { type: "databaseBlock", props: { databaseId } } as never);
      }
      setAttach(null);
      enqueue();
    } catch {
      if (databaseId) {
        setAttach({ databaseId });
        setAlert("数据库已建，页面没保存");
        return;
      }
      setAlert("没能新建数据库");
    }
  }

  function retryDatabase() {
    if (!attach) {
      return;
    }
    userChanged.current = true;
    if (!blockTreeHasDatabase(editor.document, attach.databaseId)) {
      const doc = editor.document;
      const last = doc[doc.length - 1];
      if (!last) {
        setAlert("数据库已建，页面没保存");
        return;
      }
      try {
        editor.insertBlocks([{ type: "databaseBlock", props: { databaseId: attach.databaseId } } as never], last, "after");
      } catch {
        setAlert("数据库已建，页面没保存");
        return;
      }
    }
    setAttach(null);
    setAlert(null);
    enqueue();
  }

  function onAttach(blockType: FileBlockType) {
    const input = pickRef.current;
    if (!input) {
      return;
    }
    replaceRef.current = editor.getTextCursorPosition().block.id;
    pickKind.current = blockType;
    input.accept = FILE_ACCEPT[blockType];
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
    userChanged.current = true;
    queue.enqueue(files, { replaceId, blockType });
  }

  useEffect(() => {
    alive.current = true;
    const server = serverRows(blocks);
    const live = rowsFromDocument(asBlocks(editor.document), server);
    const baseline = new Map<string, Snap>();
    const seen = new Set<string>();
    for (const row of live) {
      seen.add(row.id);
      const saved = server.get(row.id);
      if (!saved) {
        if (emptyUnsaved(row, live)) {
          baseline.set(row.id, row);
        }
        continue;
      }
      baseline.set(row.id, userEdited(saved, row) ? saved : row);
    }
    for (const [id, saved] of server) {
      if (!seen.has(id)) {
        baseline.set(id, saved);
      }
    }
    acknowledged.current = recovery ? server : baseline;
    ready.current = true;
    const pending = diffRows(live, acknowledged.current);
    if (recovery || pending.upserts.length + pending.deletes.length > 0) {
      markDirty();
      enqueue();
    }
    const unregister = registerEditor({
      pending: () => queue.pending() || !!creating.current || !!writing.current
        || (!leaveWithDraft.current && committed.current !== revision.current),
      async flush() {
        await creating.current;
        await queue.settled();
        if (writing.current) return writing.current;
        if (leaveWithDraft.current) return draftWrite.current;
        if (revision.current === committed.current) {
          await draftWrite.current;
          return true;
        }
        return enqueue();
      },
    });
    return () => {
      unregister();
      alive.current = false;
      ready.current = false;
      window.clearTimeout(timer.current);
    };
  }, [blocks, editor]);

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

  useEffect(() => {
    const mark = (event: Event) => {
      const target = event.target;
      const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
      if (!element) {
        return;
      }
      if (element.closest(".bn-editor, .bn-ak-menu, .bn-suggestion-menu, .bn-side-menu, .bn-formatting-toolbar, .bn-source-block-popup")) {
        userChanged.current = true;
      }
    };
    document.addEventListener("beforeinput", mark, true);
    document.addEventListener("keydown", mark, true);
    document.addEventListener("drop", mark, true);
    document.addEventListener("pointerdown", mark, true);
    return () => {
      document.removeEventListener("beforeinput", mark, true);
      document.removeEventListener("keydown", mark, true);
      document.removeEventListener("drop", mark, true);
      document.removeEventListener("pointerdown", mark, true);
    };
  }, []);

  function currentRows() {
    return rowsFromDocument(asBlocks(editor.document), acknowledged.current);
  }

  function checkpoint(rows = currentRows()) {
    const serial = revision.current;
    const row: Draft<Snap[]> = {
      key: draftKey, schema: 1, revision: serial, persistedAt: Date.now(),
      base: baseline(acknowledged.current), value: rows,
    };
    setDurable(null);
    const write = writeDraft(row).then(() => true, () => false);
    draftWrite.current = write;
    void write.then((ok) => {
      if (alive.current && draftWrite.current === write && serial !== committed.current) setDurable(ok);
    });
  }

  function markDirty(rows = currentRows()) {
    ++revision.current;
    leaveWithDraft.current = false;
    setDirty(true);
    setSaved(false);
    checkpoint(rows);
  }

  async function persist(): Promise<boolean> {
    while (alive.current && ready.current && revision.current !== committed.current) {
      const serial = revision.current;
      const sent = currentRows();
      const change = diffRows(sent, acknowledged.current);
      leaveWithDraft.current = false;
      const count = change.upserts.length + change.deletes.length;
      if (count > MAX_LOCAL_BLOCK_OPS) {
        setAlert(TOO_MANY);
        return false;
      }
      if (change.upserts.some((item) => recordBytes(item.props, item.content) > MAX_RECORD_JSON_BYTES)) {
        setAlert(TOO_BIG);
        return false;
      }
      try {
        const written = count ? await putBlockDiff(pageId, change) : [];
        const versions = new Map(written.map((block) => [block.id, block.version]));
        setTimes((current) => {
          const next = new Map(current);
          for (const block of written) if (block.updatedAt) next.set(block.id, block.updatedAt);
          return next;
        });
        acknowledged.current = new Map(sent.map((row) => {
          const version = versions.get(row.id);
          return [row.id, version === undefined ? row : { ...row, version, loaded: true }];
        }));
      } catch (error) {
        if (!alive.current) return false;
        const message = error instanceof BlockSaveError ? error.message : "";
        if (error instanceof BlockSaveError && (error.status === 409 || message === "Block version conflict")) {
          const server = await loadPageBlocks(pageId);
          if (!sameVisible(server, sent) && !sameVisible(server, currentRows())) {
            setAlert(CONFLICT);
            return false;
          }
          acknowledged.current = serverRows(server);
        } else {
          if (serial !== revision.current) continue;
          const pending = change.upserts.find((item) => item.type === "databaseBlock" && item.baseVersion === null);
          if (message === "Block is larger than 32KB") setAlert(TOO_BIG);
          else if (message === "Block diff is too large") setAlert(TOO_MANY);
          else if (message === "Column layout is not allowed") setAlert("分栏要有两栏或三栏，栏里不能再放分栏");
          else if (pending && typeof pending.props.databaseId === "string") {
            setAttach({ databaseId: pending.props.databaseId });
            setAlert("数据库已建，页面没保存");
          } else setAlert(OFFLINE);
          return false;
        }
      }
      if (!alive.current) return false;
      if (revision.current !== serial) {
        // A newer draft must be rebased on the acknowledged versions, never cleared by this response.
        checkpoint();
        continue;
      }
      await removeDraft(draftKey).catch(() => undefined);
      if (revision.current !== serial) continue;
      committed.current = serial;
      setComparison(null);
      setAttach(null);
      setAlert(null);
      setDirty(false);
      setSaved(true);
    }
    return revision.current === committed.current;
  }

  function enqueue(): Promise<boolean> {
    window.clearTimeout(timer.current);
    if (writing.current) return writing.current;
    const run = persist().catch(() => {
      if (alive.current) setAlert(OFFLINE);
      return false;
    }).finally(() => { writing.current = null; });
    writing.current = run;
    return run;
  }

  function poke() {
    if (!ready.current || !userChanged.current) return;
    window.clearTimeout(timer.current);
    const rows = currentRows();
    if (!writing.current) {
      const change = diffRows(rows, acknowledged.current);
      if (!change.upserts.length && !change.deletes.length) {
        // Undo can return to the exact normalized baseline before the debounce fires.
        if (committed.current !== revision.current) {
          draftWrite.current = undoDraft(draftKey, revision.current).then(() => true, () => false);
          committed.current = ++revision.current;
          setDirty(false);
          setSaved(true);
          setAlert(null);
          setComparison(null);
        }
        return;
      }
    }
    markDirty(rows);
    timer.current = window.setTimeout(() => { void enqueue(); }, 800);
  }

  const moveTargets = pages
    .filter((page) => page.id !== pageId)
    .map((page) => ({ id: page.id, label: pageLabel(page.title) }));

  return (
    <EditorPageContext.Provider value={{ pageId, times }}>
    <div className="page-editor" ref={rootRef}>
      {menuNote ? <p role="status">{menuNote}</p> : null}
      {alert ? (
        <p role="alert">
          {alert}
          {attach ? (
            <button type="button" className="ghost" onClick={() => retryDatabase()}>
              再试一次
            </button>
          ) : null}
        </p>
      ) : null}
      {dirty ? <p role="status" className="note">未保存{durable === true ? " · 已保留本地草稿" : durable === false ? " · 本地草稿写入失败" : ""}</p> : null}
      {dirty && alert ? (
        <div className="draft-actions">
          <button type="button" className="ghost" onClick={() => { void enqueue(); }}>重试保存</button>
          <button type="button" className="ghost" onClick={() => {
            void loadPageBlocks(pageId).then(
              (data) => { setCached(false); setComparison(data); },
              () => { setCached(true); setComparison(blocks); },
            );
          }}>比较版本</button>
          <button type="button" className="ghost" onClick={() => downloadDraft(pageId, currentRows())}>另存草稿</button>
          {durable ? <button type="button" className="ghost" onClick={() => {
            if (writing.current) return;
            window.clearTimeout(timer.current);
            leaveWithDraft.current = true;
            setMenuNote("草稿已保留。现在可以离开，下次打开此页时可恢复。");
          }}>保留草稿并允许离开</button> : null}
        </div>
      ) : null}
      {comparison && cached ? <p className="note">无法获取最新版本，以下为打开页面时的内容。</p> : null}
      {comparison ? <Compare saved={comparison} local={currentRows()} /> : null}
      {saved && !alert ? (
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
        onChange={poke}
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
            void moveBlockTo(editor, blockId, targetId).catch(() => setAlert("没能移动这块"));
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
  const [state, setState] = useState<{ kind: "loading" | "error" | "bad" | "ready"; blocks: ServerBlock[] }>({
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
