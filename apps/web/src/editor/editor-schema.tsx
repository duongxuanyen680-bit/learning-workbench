// 编辑器支持的内容块、行内元素和样式。
import { createContext, useState, useRef, useLayoutEffect, useContext } from "react";
import type { LivePage, FileBlockType } from "@workbench/domain";
import { mathHtml } from "../ui/math";
import { createReactInlineContentSpec, createReactBlockSpec, SourceBlockWithPreview } from "@blocknote/react";
import { pageLabel } from "../pages/page-tree";
import { StoredFileBlock } from "../files/file-block";
import { DatabaseTable } from "../database/database-table";
import {
  defaultBlockSpecs,
  defaultStyleSpecs,
  BlockNoteSchema,
  createHeadingBlockSpec,
  defaultInlineContentSpecs,
} from "@blocknote/core";
import { PluginKey } from "prosemirror-state";

/** 行内内容里的纯文字。 */
export function plainToString(content: unknown): string {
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

export const FORMULA_CAP = 4000;

export const PageListContext = createContext<readonly LivePage[]>([]);

type RenderedMath = { html: string } | { error: true } | { empty: true };

function renderFormula(source: string, displayMode: boolean): RenderedMath {
  if (source.trim() === "") {
    return { empty: true };
  }
  const html = source.length > FORMULA_CAP ? null : mathHtml(source, displayMode);
  return html === null ? { error: true } : { html };
}

function MathHtml({ source, displayMode }: { source: string; displayMode: boolean }) {
  const rendered = renderFormula(source, displayMode);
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
  const rendered = renderFormula(formula, false);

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
      const rendered = renderFormula(source, true);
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

export const schema = BlockNoteSchema.create({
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

export const mathDollar = new PluginKey("mathDollar");
