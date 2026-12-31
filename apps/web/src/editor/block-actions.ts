// 对内容块的操作：转换类型、移动、复制、上色、取链接。
import { pageHref } from "../platform/nav";
import { siblingsOf, placeBlocks, type BlockTree } from "@workbench/domain";
import type { BlockNoteEditor } from "@blocknote/core";
import { loadPageBlocks, putBlockDiff } from "../api/blocks";
import { sessionOf } from "./block-session";
import { closeHistory, undoDepth } from "prosemirror-history";

/** 不能上色的块。 */
export const NO_COLOR = new Set(["callout", "mathBlock"]);

export const CONVERT = [
  { type: "paragraph", label: "段落" },
  { type: "heading", level: 1, label: "标题 1" },
  { type: "heading", level: 2, label: "标题 2" },
  { type: "heading", level: 3, label: "标题 3" },
  { type: "bulletListItem", label: "无序列表" },
  { type: "numberedListItem", label: "有序列表" },
  { type: "checkListItem", label: "待办列表" },
  { type: "toggleListItem", label: "折叠列表" },
  { type: "quote", label: "引用" },
  { type: "callout", label: "提示" },
  { type: "codeBlock", label: "代码" },
  { type: "mathBlock", label: "公式" },
  { type: "divider", label: "分隔线" },
] as const;

const PLAIN = new Set(["codeBlock", "mathBlock"]);
const NONE = new Set(["divider"]);

export type LooseBlock = {
  id: string;
  type: string;
  props: Record<string, unknown>;
  content?: unknown;
  children?: LooseBlock[];
};

export function textOf(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  let text = "";
  for (const item of content) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const node = item as { text?: unknown; content?: unknown };
    if (typeof node.text === "string") {
      text += node.text;
    }
    if (node.content !== undefined) {
      text += textOf(node.content);
    }
  }
  return text;
}

export function measureText(value: string): { words: number; chars: number } {
  const chars = Array.from(value);
  return { words: chars.filter((ch) => !/\s/u.test(ch)).length, chars: chars.length };
}

export function blockPlain(block: LooseBlock): string {
  return `${textOf(block.content)}${(block.children ?? []).map(blockPlain).join("")}`;
}

function contentFor(type: string, block: LooseBlock): unknown {
  if (NONE.has(type)) {
    return undefined;
  }
  if (PLAIN.has(type)) {
    return textOf(block.content);
  }
  if (Array.isArray(block.content)) {
    return block.content;
  }
  const text = textOf(block.content);
  return text === "" ? [] : [{ type: "text", text, styles: {} }];
}

function propsFor(type: string, level: number | undefined, block: LooseBlock): Record<string, unknown> {
  const props: Record<string, unknown> = {};
  if (type === "heading") {
    props.level = level ?? 1;
  }
  if (type === "checkListItem") {
    props.checked = false;
  }
  if (!NO_COLOR.has(type) && !NONE.has(type)) {
    if (typeof block.props.textColor === "string") {
      props.textColor = block.props.textColor;
    }
    if (typeof block.props.backgroundColor === "string") {
      props.backgroundColor = block.props.backgroundColor;
    }
    if (typeof block.props.textAlignment === "string") {
      props.textAlignment = block.props.textAlignment;
    }
  }
  return props;
}

/** 可以贴到别处的完整地址。 */
export function pageUrl(pageId: string, blockId?: string): string {
  return `${location.origin}${location.pathname}${location.search}${pageHref(pageId, blockId)}`;
}

export async function writeLink(url: string): Promise<void> {
  await navigator.clipboard.writeText(url);
}

/** 编辑器里的块可能省略 content 和 children。 */
function treeOf({ type, props, content = null, children = [] }: LooseBlock): BlockTree {
  return { type, props, content, children: children.map(treeOf) };
}

export async function moveBlockTo(editor: BlockNoteEditor<any, any, any>, blockId: string, targetPageId: string): Promise<void> {
  const block = editor.getBlock(blockId) as LooseBlock | undefined;
  if (!block) {
    return;
  }
  const existing = await loadPageBlocks(targetPageId);
  const last = siblingsOf(existing)(null).at(-1);
  const upserts = placeBlocks([treeOf(block)], last?.sortKey).map((placed) => ({ ...placed, baseVersion: null }));
  const written = await putBlockDiff(targetPageId, { upserts, deletes: [] });
  const versions = new Map(written.map((item) => [item.id, item.version]));
  const api = sessionOf(editor);
  const remoteDeletes = () => ({
    upserts: [],
    deletes: upserts.map((item) => ({ id: item.id, baseVersion: versions.get(item.id) ?? 1 })),
  });
  try {
    editor.removeBlocks([blockId]);
  } catch {
    try {
      await putBlockDiff(targetPageId, remoteDeletes());
    } catch {
      api?.push({
        async undo() {
          await putBlockDiff(targetPageId, remoteDeletes());
        },
        async redo() {
          const again = await putBlockDiff(targetPageId, { upserts, deletes: [] });
          for (const item of again) {
            versions.set(item.id, item.version);
          }
        },
      });
    }
    throw new Error("move");
  }
  const view = editor.prosemirrorView;
  view.dispatch(closeHistory(view.state.tr));
  api?.push({
    at: undoDepth(editor.prosemirrorState),
    async undo() {
      editor.undo();
      await putBlockDiff(targetPageId, remoteDeletes());
    },
    async redo() {
      const again = await putBlockDiff(targetPageId, { upserts, deletes: [] });
      for (const item of again) {
        versions.set(item.id, item.version);
      }
      editor.redo();
    },
  });
}

export function duplicateBlock(editor: BlockNoteEditor<any, any, any>, blockId: string): void {
  const block = editor.getBlock(blockId) as LooseBlock | undefined;
  if (!block) {
    return;
  }
  editor.insertBlocks(
    [
      {
        type: block.type,
        props: { ...block.props },
        content: block.content,
        children: block.children ?? [],
      } as never,
    ],
    block as never,
    "after",
  );
}

export function convertBlock(editor: BlockNoteEditor<any, any, any>, block: LooseBlock, type: string, level?: number) {
  const next: { type: string; props: Record<string, unknown>; content?: unknown } = {
    type,
    props: propsFor(type, level, block),
  };
  const content = contentFor(type, block);
  if (content !== undefined) {
    next.content = content;
  }
  editor.updateBlock(block.id, next as never);
}

export function paintBlock(editor: BlockNoteEditor<any, any, any>, block: LooseBlock, key: "textColor" | "backgroundColor", value: string) {
  editor.updateBlock(block.id, { props: { [key]: value } } as never);
}
