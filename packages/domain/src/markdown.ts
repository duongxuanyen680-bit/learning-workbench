import { ROW_ID_PATTERN, ValidationError, parsePageTitle, parseRowId } from "./index";
import { MAX_IMPORT_TEXT_BYTES, importTextByteLength } from "./csv";

export const MAX_MARKDOWN_REQUEST_BYTES = 2_000_000;
const MAX_MARKDOWN_BLOCKS = 500;

export type MarkdownSourceBlock = {
  id: string;
  parentBlockId: string | null;
  sortKey: string;
  type: string;
  props: Record<string, unknown>;
  content: unknown;
};

export type MarkdownDraft = {
  type: string;
  props: Record<string, unknown>;
  content: unknown;
  children: MarkdownDraft[];
};

type InlineText = { type: "text"; text: string; styles: Record<string, true> };
type InlineLink = { type: "link"; href: string; content: InlineText[] };
type InlineMention = { type: "pageMention"; props: { pageId: string } };
type InlineNode = InlineText | InlineLink | InlineMention;

type StyleFlags = { bold: boolean; italic: boolean; strike: boolean; code: boolean };

type ListParsed = {
  depth: number;
  kind: "bullet" | "numbered" | "check";
  checked: boolean;
  text: string;
};

const LIST_LINE = /^( *)(- \[(x| )\] |- |\d+\. )(.*)$/;
const HEADING_LINE = /^(#{1,3}) (.+)$/;
const FILE_LINE = /^\[([^\]\r\n]+)\]\(file:([A-Za-z0-9_-]{1,80})\)$/;

export function parseMarkdownImport(value: unknown): { markdown: string; parentId: string | null } {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError("Invalid import");
  }
  const body = value as Record<string, unknown>;
  if (typeof body.markdown !== "string" || !("parentId" in body)) {
    throw new ValidationError("Invalid import");
  }
  if (importTextByteLength(body.markdown) > MAX_IMPORT_TEXT_BYTES) {
    throw new ValidationError("Import is too large");
  }
  const parentId = body.parentId === null ? null : parseRowId(body.parentId);
  return { markdown: body.markdown, parentId };
}

export function pageToMarkdown(title: string, blocks: readonly MarkdownSourceBlock[]): string {
  const byParent = new Map<string, MarkdownSourceBlock[]>();
  for (const block of blocks) {
    const key = block.parentBlockId ?? "";
    const list = byParent.get(key) ?? [];
    list.push(block);
    byParent.set(key, list);
  }
  for (const list of byParent.values()) {
    list.sort((left, right) => {
      if (left.sortKey < right.sortKey) {
        return -1;
      }
      if (left.sortKey > right.sortKey) {
        return 1;
      }
      if (left.id < right.id) {
        return -1;
      }
      if (left.id > right.id) {
        return 1;
      }
      return 0;
    });
  }
  const childrenOf = (id: string | null): MarkdownSourceBlock[] => byParent.get(id ?? "") ?? [];
  const chunks: string[] = [];
  for (const block of childrenOf(null)) {
    for (const chunk of renderChunks(block, childrenOf)) {
      if (chunk !== "") {
        chunks.push(chunk);
      }
    }
  }
  const safeTitle = title.replace(/[\r\n]+/g, " ");
  if (chunks.length === 0) {
    return `# ${safeTitle}\n`;
  }
  return `# ${safeTitle}\n\n${chunks.join("\n\n")}\n`;
}

export function markdownToPage(markdown: string): { title: string; blocks: MarkdownDraft[] } {
  if (importTextByteLength(markdown) > MAX_IMPORT_TEXT_BYTES) {
    throw new ValidationError("Import is too large");
  }
  let source = markdown;
  if (source.charCodeAt(0) === 0xfeff) {
    source = source.slice(1);
  }
  source = source.replaceAll("\r\n", "\n").replaceAll("\r", "\n");
  let title = "";
  let body = source;
  if (source.startsWith("# ")) {
    const newline = source.indexOf("\n");
    if (newline === -1) {
      title = source.slice(2);
      body = "";
    } else {
      title = source.slice(2, newline);
      body = source.slice(newline + 1);
      if (body.startsWith("\n")) {
        body = body.slice(1);
      }
    }
  }
  return { title: parsePageTitle(title), blocks: parseBlocks(body) };
}

function renderChunks(
  block: MarkdownSourceBlock,
  childrenOf: (id: string | null) => MarkdownSourceBlock[],
): string[] {
  if (block.type === "columnList" || block.type === "column") {
    return childrenOf(block.id).flatMap((child) => renderChunks(child, childrenOf));
  }
  if (isList(block.type)) {
    return [renderList(block, 0, childrenOf)];
  }
  return [renderLeaf(block)];
}

function renderList(
  block: MarkdownSourceBlock,
  depth: number,
  childrenOf: (id: string | null) => MarkdownSourceBlock[],
): string {
  const indent = depth === 0 ? "" : "  ";
  const lines = [`${indent}${marker(block)}${renderInline(block.content)}`];
  for (const child of childrenOf(block.id)) {
    if (depth === 0 && isList(child.type)) {
      lines.push(renderList(child, 1, childrenOf));
    } else {
      lines.push(...spill(child, childrenOf));
    }
  }
  return lines.join("\n");
}

function spill(block: MarkdownSourceBlock, childrenOf: (id: string | null) => MarkdownSourceBlock[]): string[] {
  const lines = [visibleLine(block)];
  for (const child of childrenOf(block.id)) {
    lines.push(...spill(child, childrenOf));
  }
  return lines;
}

function visibleLine(block: MarkdownSourceBlock): string {
  if (isList(block.type) || block.type === "paragraph" || block.type === "callout" || block.type === "toggleListItem" || block.type === "quote" || block.type === "heading") {
    return renderInline(block.content);
  }
  if (block.type === "columnList" || block.type === "column") {
    return "";
  }
  return renderLeaf(block);
}

function renderLeaf(block: MarkdownSourceBlock): string {
  if (block.type === "heading") {
    const level = block.props.level === 2 ? "##" : block.props.level === 3 ? "###" : "#";
    return `${level} ${renderInline(block.content)}`;
  }
  if (block.type === "quote") {
    return `> ${renderInline(block.content)}`;
  }
  if (block.type === "codeBlock") {
    const language = typeof block.props.language === "string" ? block.props.language : "";
    const code = typeof block.content === "string" ? block.content : "";
    return `\`\`\`${language}\n${code}\n\`\`\``;
  }
  if (block.type === "divider") {
    return "---";
  }
  if (block.type === "mathBlock") {
    const latex = typeof block.content === "string" ? block.content : "";
    return "$$\n" + latex + "\n$$";
  }
  if (block.type === "databaseBlock") {
    return "数据库";
  }
  if (block.type === "imageBlock" || block.type === "fileBlock" || block.type === "pdfBlock") {
    const name = typeof block.props.name === "string" ? block.props.name : "";
    const fileId = typeof block.props.fileId === "string" ? block.props.fileId : "";
    return `[${name}](file:${fileId})`;
  }
  if (block.type === "table") {
    return tableText(block.content);
  }
  return renderInline(block.content);
}

function tableText(content: unknown): string {
  if (typeof content !== "object" || content === null || !("rows" in content) || !Array.isArray(content.rows)) {
    return "";
  }
  return content.rows
    .map((row) => (Array.isArray(row) ? row.map((cell) => renderInline(cell)).join(" | ") : ""))
    .join("\n");
}

function marker(block: MarkdownSourceBlock): string {
  if (block.type === "checkListItem") {
    return block.props.checked === true ? "- [x] " : "- [ ] ";
  }
  if (block.type === "numberedListItem") {
    return "1. ";
  }
  return "- ";
}

function isList(type: string): boolean {
  return type === "bulletListItem" || type === "numberedListItem" || type === "checkListItem";
}

function renderInline(content: unknown): string {
  if (typeof content === "string") {
    return content;
  }
  if (Array.isArray(content)) {
    return content.map((item) => renderNode(item)).join("");
  }
  return renderNode(content);
}

function renderNode(node: unknown): string {
  if (typeof node !== "object" || node === null) {
    return "";
  }
  const record = node as Record<string, unknown>;
  if (record.type === "text" && typeof record.text === "string") {
    return wrapStyles(record.text, record.styles);
  }
  if (record.type === "link") {
    const inner = renderInline(record.content);
    const href = typeof record.href === "string" ? record.href : "";
    if (href.startsWith("http://") || href.startsWith("https://")) {
      return `[${inner}](${href})`;
    }
    return inner;
  }
  if (record.type === "mathInline") {
    const props = record.props;
    const formula =
      typeof props === "object" && props !== null && !Array.isArray(props) && typeof (props as Record<string, unknown>).formula === "string"
        ? (props as Record<string, unknown>).formula
        : "";
    return "$" + formula + "$";
  }
  if (record.type === "pageMention") {
    const props = record.props;
    const pageId =
      typeof props === "object" && props !== null && !Array.isArray(props) && typeof (props as Record<string, unknown>).pageId === "string"
        ? (props as Record<string, unknown>).pageId
        : "";
    return `[page](page:${pageId})`;
  }
  if (typeof record.text === "string") {
    return record.text;
  }
  return "";
}

function wrapStyles(text: string, styles: unknown): string {
  const record = typeof styles === "object" && styles !== null ? (styles as Record<string, unknown>) : {};
  let out = text;
  if (record.code === true) {
    out = `\`${out}\``;
  }
  if (record.strike === true) {
    out = `~~${out}~~`;
  }
  if (record.italic === true) {
    out = `*${out}*`;
  }
  if (record.bold === true) {
    out = `**${out}**`;
  }
  return out;
}

function parseBlocks(body: string): MarkdownDraft[] {
  const lines = body.split("\n");
  const blocks: MarkdownDraft[] = [];
  const counter = { n: 0 };
  let index = 0;
  const take = (block: MarkdownDraft): MarkdownDraft => {
    counter.n += 1;
    if (counter.n > MAX_MARKDOWN_BLOCKS) {
      throw new ValidationError("Too many blocks");
    }
    return block;
  };
  while (index < lines.length) {
    const line = lines[index] ?? "";
    if (line === "") {
      index += 1;
      continue;
    }
    if (line.startsWith("```")) {
      const language = line.slice(3).trim();
      index += 1;
      const code: string[] = [];
      while (index < lines.length && !(lines[index] ?? "").startsWith("```")) {
        code.push(lines[index] ?? "");
        index += 1;
      }
      if (index < lines.length) {
        index += 1;
      }
      blocks.push(
        take({
          type: "codeBlock",
          props: language === "" ? {} : { language },
          content: code.join("\n"),
          children: [],
        }),
      );
      continue;
    }
    if (line === "$$") {
      const close = lines.indexOf("$$", index + 1);
      if (close !== -1) {
        blocks.push(
          take({
            type: "paragraph",
            props: {},
            content: parseInline(lines.slice(index + 1, close).join("\n")),
            children: [],
          }),
        );
        index = close + 1;
        continue;
      }
    }
    if (line === "---") {
      blocks.push(take({ type: "divider", props: {}, content: null, children: [] }));
      index += 1;
      continue;
    }
    const heading = HEADING_LINE.exec(line);
    if (heading) {
      const marks = heading[1] ?? "#";
      blocks.push(
        take({
          type: "heading",
          props: { level: marks.length },
          content: parseInline(heading[2] ?? ""),
          children: [],
        }),
      );
      index += 1;
      continue;
    }
    if (line.startsWith("> ")) {
      blocks.push(take({ type: "quote", props: {}, content: parseInline(line.slice(2)), children: [] }));
      index += 1;
      continue;
    }
    const file = FILE_LINE.exec(line);
    if (file) {
      blocks.push(
        take({
          type: "fileLink",
          props: { fileId: file[2] ?? "", name: file[1] ?? "" },
          content: null,
          children: [],
        }),
      );
      index += 1;
      continue;
    }
    const listed = parseListLine(line);
    if (listed && listed.depth === 0) {
      let parent: MarkdownDraft | null = null;
      while (index < lines.length) {
        const current = lines[index] ?? "";
        if (current === "") {
          break;
        }
        const item = parseListLine(current);
        if (!item) {
          break;
        }
        const draft = take(listDraft(item));
        if (item.depth === 0) {
          blocks.push(draft);
          parent = draft;
        } else if (parent) {
          parent.children.push(draft);
        } else {
          break;
        }
        index += 1;
      }
      continue;
    }
    blocks.push(take({ type: "paragraph", props: {}, content: parseInline(line), children: [] }));
    index += 1;
  }
  return blocks;
}

function listDraft(item: ListParsed): MarkdownDraft {
  if (item.kind === "check") {
    return { type: "checkListItem", props: { checked: item.checked }, content: parseInline(item.text), children: [] };
  }
  if (item.kind === "numbered") {
    return { type: "numberedListItem", props: {}, content: parseInline(item.text), children: [] };
  }
  return { type: "bulletListItem", props: {}, content: parseInline(item.text), children: [] };
}

function parseListLine(line: string): ListParsed | null {
  const match = LIST_LINE.exec(line);
  if (!match) {
    return null;
  }
  const indent = match[1] ?? "";
  if (indent.length !== 0 && indent.length !== 2) {
    return null;
  }
  const markerText = match[2] ?? "";
  const text = match[4] ?? "";
  const depth = indent.length === 0 ? 0 : 1;
  if (markerText.startsWith("- [")) {
    return { depth, kind: "check", checked: match[3] === "x", text };
  }
  if (markerText.startsWith("- ")) {
    return { depth, kind: "bullet", checked: false, text };
  }
  return { depth, kind: "numbered", checked: false, text };
}

function parseInline(source: string): InlineNode[] {
  const nodes: InlineNode[] = [];
  const flags: StyleFlags = { bold: false, italic: false, strike: false, code: false };
  let buffer = "";
  let index = 0;
  const flush = (): void => {
    if (buffer === "") {
      return;
    }
    nodes.push({ type: "text", text: buffer, styles: styleObject(flags) });
    buffer = "";
  };
  while (index < source.length) {
    const char = source.charAt(index);
    if (flags.code) {
      if (char === "`") {
        flush();
        flags.code = false;
        index += 1;
        continue;
      }
      buffer += char;
      index += 1;
      continue;
    }
    if (char === "`") {
      flush();
      flags.code = true;
      index += 1;
      continue;
    }
    if (char === "*" && source.charAt(index + 1) === "*") {
      flush();
      flags.bold = !flags.bold;
      index += 2;
      continue;
    }
    if (char === "~" && source.charAt(index + 1) === "~") {
      flush();
      flags.strike = !flags.strike;
      index += 2;
      continue;
    }
    if (char === "*") {
      flush();
      flags.italic = !flags.italic;
      index += 1;
      continue;
    }
    if (char === "[") {
      const link = readLink(source, index);
      if (link) {
        flush();
        nodes.push(...link.nodes);
        index = link.next;
        continue;
      }
    }
    buffer += char;
    index += 1;
  }
  flush();
  return nodes;
}

function readLink(source: string, index: number): { nodes: InlineNode[]; next: number } | null {
  const close = source.indexOf("](", index);
  if (close < 0) {
    return null;
  }
  const hrefEnd = source.indexOf(")", close + 2);
  if (hrefEnd < 0) {
    return null;
  }
  const label = source.slice(index + 1, close);
  const href = source.slice(close + 2, hrefEnd);
  const next = hrefEnd + 1;
  if (label === "page" && href.startsWith("page:")) {
    const pageId = href.slice("page:".length);
    if (ROW_ID_PATTERN.test(pageId)) {
      return { nodes: [{ type: "pageMention", props: { pageId } }], next };
    }
  }
  if (href.startsWith("http://") || href.startsWith("https://")) {
    return { nodes: [{ type: "link", href, content: textOnly(parseInline(label)) }], next };
  }
  return { nodes: parseInline(label), next };
}

function textOnly(nodes: InlineNode[]): InlineText[] {
  const texts: InlineText[] = [];
  for (const node of nodes) {
    if (node.type === "text") {
      texts.push(node);
      continue;
    }
    if (node.type === "link") {
      texts.push(...node.content);
    }
  }
  return texts;
}

function styleObject(flags: StyleFlags): Record<string, true> {
  const styles: Record<string, true> = {};
  if (flags.bold) {
    styles.bold = true;
  }
  if (flags.italic) {
    styles.italic = true;
  }
  if (flags.strike) {
    styles.strike = true;
  }
  if (flags.code) {
    styles.code = true;
  }
  return styles;
}
