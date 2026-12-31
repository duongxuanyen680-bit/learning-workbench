import { placeBlocks, type BlockTree } from "@workbench/domain";
import { loadPageBlocks, putBlockDiff } from "../api/blocks";
import { createPage, trashPage, updatePage } from "../api/pages";
import { scanKaoyanBlocks, type KaoyanBlock, type KaoyanListItem } from "./kaoyan-blocks";

type Inline = { type: "text"; text: string; styles: Record<string, true> } | { type: "mathInline"; props: { formula: string } };

function textNode(text: string, styles: Record<string, true> = {}): Inline {
  return { type: "text", text, styles };
}

/** 行内：\$...\$ 变成 mathInline，**粗体** 与 `代码` 变成样式，其余按纯文本。 */
function noteInline(source: string): Inline[] {
  const out: Inline[] = [];
  const pattern = /\$\$([^$\n]+?)\$\$|(^|[^\\$])\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$(?!\$)|\*\*([^*]+)\*\*|(`+)([^`]+)\5/g;
  let last = 0;
  for (const match of source.matchAll(pattern)) {
    const index = match.index ?? 0;
    const lead = match[2] ?? "";
    const start = index + (match[3] !== undefined ? lead.length : 0);
    if (start > last) out.push(textNode(source.slice(last, start)));
    if (match[1] !== undefined) out.push({ type: "mathInline", props: { formula: match[1].trim() } });
    else if (match[3] !== undefined) out.push({ type: "mathInline", props: { formula: match[3].trim() } });
    else if (match[4] !== undefined) out.push(textNode(match[4], { bold: true }));
    else if (match[6] !== undefined) out.push(textNode(match[6], { code: true }));
    last = index + match[0].length;
  }
  if (last < source.length) out.push(textNode(source.slice(last)));
  return out.filter((node) => node.type !== "text" || node.text !== "");
}

function draft(type: string, props: Record<string, unknown>, content: unknown): BlockTree {
  return { type, props, content, children: [] };
}

function listItemDraft(item: KaoyanListItem): BlockTree {
  if (item.ordered) return draft("numberedListItem", {}, noteInline(item.text));
  const [, mark, rest] = /^\[( |x|X)\]\s+(.*)$/.exec(item.text) ?? [];
  if (mark === undefined) return draft("bulletListItem", {}, noteInline(item.text));
  return draft("checkListItem", { checked: mark !== " " }, noteInline(rest ?? ""));
}

const LIST_TYPES = new Set(["bulletListItem", "numberedListItem", "checkListItem"]);

/** 题目 Markdown 转成笔记编辑器的块，公式保留为 mathBlock 和 mathInline。 */
function noteBlocks(markdown: string): BlockTree[] {
  const out: BlockTree[] = [];
  for (const block of scanKaoyanBlocks(markdown)) {
    if (block.kind !== "list") {
      out.push(...plainBlockDrafts(block));
      continue;
    }
    // 缩进的项都挂在前一个顶层项下，只留一层嵌套。中间隔着空行也算同一个列表。
    for (const item of block.items) {
      const last = out.at(-1);
      const siblings = item.indent > 0 && last && LIST_TYPES.has(last.type) ? last.children : out;
      siblings.push(listItemDraft(item));
    }
  }
  return out;
}

function plainBlockDrafts(block: Exclude<KaoyanBlock, { kind: "list" }>): BlockTree[] {
  switch (block.kind) {
    case "code":
      return [draft("codeBlock", block.language ? { language: block.language } : {}, block.text)];
    case "math":
      return [draft("mathBlock", {}, block.source)];
    case "heading":
      // 笔记编辑器只支持 1 到 3 级标题，更深的标题收敛到 3 级。
      return [draft("heading", { level: Math.min(block.level, 3) }, noteInline(block.text))];
    case "rule":
      return [draft("divider", {}, null)];
    case "table": {
      const rows = [block.header, ...block.rows];
      const width = Math.max(...rows.map((row) => row.length));
      const cells = rows.map((row) => ({ cells: Array.from({ length: width }, (_v, column) => noteInline(row[column] ?? "")) }));
      return [draft("table", {}, { type: "tableContent", rows: cells })];
    }
    case "quote":
      return block.lines.map((line) => draft("quote", {}, noteInline(line)));
    case "paragraph":
      return block.lines.map((line) => draft("paragraph", {}, noteInline(line)));
  }
}

type KaoyanNoteSource = { title: string; markdown: string };

/**
 * 把考研条目复制成一页新笔记，之后两边互不影响。
 * 任一步失败时把刚建的空页移入垃圾箱，避免留下半成品。
 */
export async function copyKaoyanItemToNote(source: KaoyanNoteSource): Promise<{ id: string; title: string }> {
  const page = await createPage(null);
  try {
    const title = source.title.trim().slice(0, 200) || "考研条目";
    await updatePage(page.id, { title });
    const existing = await loadPageBlocks(page.id);
    const upserts = placeBlocks(noteBlocks(source.markdown)).map((block) => ({ ...block, baseVersion: null }));
    const deletes = existing.map((block) => ({ id: block.id, baseVersion: block.version }));
    if (upserts.length === 0 && deletes.length === 0) return { id: page.id, title };
    await putBlockDiff(page.id, { upserts, deletes });
    return { id: page.id, title };
  } catch (error) {
    await trashPage(page.id).catch(() => undefined);
    throw error;
  }
}
