import { sortKeyBetween } from "@workbench/domain";
import { loadPageBlocks, putBlockDiff } from "./api/blocks";
import { createPage, trashPage, updatePage } from "./api/pages";

type Inline = { type: "text"; text: string; styles: Record<string, true> } | { type: "mathInline"; props: { formula: string } };

type Draft = {
  type: string;
  props: Record<string, unknown>;
  content: unknown;
  children: Draft[];
};

function textNode(text: string, styles: Record<string, true> = {}): Inline {
  return { type: "text", text, styles };
}

/** 行内：\$...\$ 变成 mathInline，**粗体** 与 `代码` 变成样式，其余按纯文本。 */
function parseInline(source: string): Inline[] {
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

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+-]*)\s*$/;
const LIST_ITEM = /^(\s*)(?:([-*+])\s+(?:\[( |x|X)\]\s+)?|(\d{1,9})[.)]\s+)(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  return row.split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"));
}

function draft(type: string, props: Record<string, unknown>, content: unknown, children: Draft[] = []): Draft {
  return { type, props, content, children };
}

/** 把题目 Markdown 转成舱 1 的 BlockNote 块草稿（公式保留为 mathBlock / mathInline）。 */
function markdownToNoteDrafts(markdown: string): Draft[] {
  const lines = markdown.replace(/\r\n?/g, "\n").split("\n");
  const out: Draft[] = [];
  let i = 0;
  while (i < lines.length) {
    const line = lines[i] ?? "";
    if (line.trim() === "") {
      i += 1;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1] ?? "```";
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !((lines[i] ?? "").trim().startsWith(marker))) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      out.push(draft("codeBlock", fence[2] ? { language: fence[2] } : {}, code.join("\n")));
      continue;
    }
    if (line.trim() === "$$") {
      let j = i + 1;
      const body: string[] = [];
      while (j < lines.length && (lines[j] ?? "").trim() !== "$$") {
        body.push(lines[j] ?? "");
        j += 1;
      }
      if (j < lines.length) {
        out.push(draft("mathBlock", {}, body.join("\n").trim()));
        i = j + 1;
        continue;
      }
    }
    const single = /^\$\$(.+)\$\$$/.exec(line.trim());
    if (single) {
      out.push(draft("mathBlock", {}, (single[1] ?? "").trim()));
      i += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      // 舱 1 编辑器只支持 1 到 3 级标题，更深的标题收敛到 3 级。
      const level = Math.min((heading[1] ?? "#").length, 3);
      out.push(draft("heading", { level }, parseInline(heading[2] ?? "")));
      i += 1;
      continue;
    }
    if (RULE.test(line)) {
      out.push(draft("divider", {}, null));
      i += 1;
      continue;
    }
    const next = lines[i + 1];
    if (line.includes("|") && next !== undefined && next.includes("-") && TABLE_DIVIDER.test(next)) {
      const rows = [splitRow(line)];
      i += 2;
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim() !== "") {
        rows.push(splitRow(lines[i] ?? ""));
        i += 1;
      }
      const width = Math.max(...rows.map((row) => row.length));
      out.push(
        draft("table", {}, {
          type: "tableContent",
          rows: rows.map((row) => ({ cells: Array.from({ length: width }, (_v, c) => parseInline(row[c] ?? "")) })),
        }),
      );
      continue;
    }
    const quote = QUOTE.exec(line);
    if (quote) {
      out.push(draft("quote", {}, parseInline(quote[1] ?? "")));
      i += 1;
      continue;
    }
    const item = LIST_ITEM.exec(line);
    if (item) {
      const indent = (item[1] ?? "").replaceAll("\t", "  ").length;
      const node =
        item[4] !== undefined
          ? draft("numberedListItem", {}, parseInline(item[5] ?? ""))
          : item[3] !== undefined
            ? draft("checkListItem", { checked: item[3].toLowerCase() === "x" }, parseInline(item[5] ?? ""))
            : draft("bulletListItem", {}, parseInline(item[5] ?? ""));
      const parent = indent > 0 ? out[out.length - 1] : undefined;
      if (parent && ["bulletListItem", "numberedListItem", "checkListItem"].includes(parent.type)) parent.children.push(node);
      else out.push(node);
      i += 1;
      continue;
    }
    out.push(draft("paragraph", {}, parseInline(line.trim())));
    i += 1;
  }
  return out;
}

type Upsert = {
  id: string;
  parentBlockId: string | null;
  sortKey: string;
  type: string;
  props: Record<string, unknown>;
  content: unknown;
  baseVersion: null;
};

function flattenDrafts(drafts: Draft[], parentBlockId: string | null, out: Upsert[]): void {
  let previous: string | null = null;
  for (const item of drafts) {
    const sortKey = sortKeyBetween(previous, null);
    previous = sortKey;
    const id = crypto.randomUUID();
    out.push({ id, parentBlockId, sortKey, type: item.type, props: item.props, content: item.content, baseVersion: null });
    flattenDrafts(item.children, id, out);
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
    const upserts: Upsert[] = [];
    flattenDrafts(markdownToNoteDrafts(source.markdown), null, upserts);
    const deletes = existing.map((block) => ({ id: block.id, baseVersion: block.version }));
    if (upserts.length === 0 && deletes.length === 0) return { id: page.id, title };
    await putBlockDiff(page.id, { upserts, deletes });
    return { id: page.id, title };
  } catch (error) {
    await trashPage(page.id).catch(() => undefined);
    throw error;
  }
}
