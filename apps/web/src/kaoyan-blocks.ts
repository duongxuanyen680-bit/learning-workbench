/** indent 是前面的空格数，制表符算两个。 */
export type KaoyanListItem = { indent: number; ordered: boolean; start: number; text: string };

export type KaoyanBlock =
  | { kind: "code"; language: string; text: string }
  | { kind: "math"; source: string }
  | { kind: "heading"; level: number; text: string }
  | { kind: "rule" }
  | { kind: "table"; header: string[]; aligns: ("left" | "center" | "right")[]; rows: string[][] }
  | { kind: "quote"; lines: string[] }
  | { kind: "list"; items: KaoyanListItem[] }
  | { kind: "paragraph"; lines: string[] };

const HEADING = /^(#{1,6})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+-]*)\s*$/;
const LIST_ITEM = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;
const MATH_LINE = /^\s*\$\$(.+)\$\$\s*$/;

function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  return row.split(/(?<!\\)\|/).map((cell) => cell.trim().replaceAll("\\|", "|"));
}

function alignOf(divider: string): "left" | "center" | "right" {
  if (!divider.endsWith(":")) return "left";
  return divider.startsWith(":") ? "center" : "right";
}

function isFenceClose(line: string, marker: string): boolean {
  const trimmed = line.trim();
  return trimmed.length >= marker.length && [...trimmed].every((char) => char === marker[0]);
}

/**
 * 把考研题目的 Markdown 切成块，行内语法留在文字里由使用者处理。
 * 详情抽屉和“复制到我的笔记”共用这份规则。任何输入都不会抛错。
 */
export function scanKaoyanBlocks(markdown: string): KaoyanBlock[] {
  const lines = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const at = (index: number): string => lines[index] ?? "";
  const blocks: KaoyanBlock[] = [];
  let index = 0;

  const isTableStart = (): boolean => at(index).includes("|") && at(index + 1).includes("-") && TABLE_DIVIDER.test(at(index + 1));
  const takeWhile = (more: (line: string) => boolean): string[] => {
    const from = index;
    while (index < lines.length && more(at(index))) index += 1;
    return lines.slice(from, index);
  };
  const startsBlock = (line: string): boolean =>
    line.trim() === "" || line.trim() === "$$" || isTableStart() ||
    [HEADING, FENCE, LIST_ITEM, QUOTE, RULE, MATH_LINE].some((pattern) => pattern.test(line));

  while (index < lines.length) {
    const line = at(index);
    if (line.trim() === "") {
      index += 1;
      continue;
    }
    const fence = FENCE.exec(line);
    if (fence) {
      const marker = fence[1] ?? "```";
      index += 1;
      const code = takeWhile((next) => !isFenceClose(next, marker));
      index += 1;
      blocks.push({ kind: "code", language: fence[2] ?? "", text: code.join("\n") });
      continue;
    }
    if (line.trim() === "$$") {
      const close = lines.findIndex((next, position) => position > index && next.trim() === "$$");
      if (close > 0) {
        blocks.push({ kind: "math", source: lines.slice(index + 1, close).join("\n").trim() });
        index = close + 1;
        continue;
      }
    }
    const math = MATH_LINE.exec(line);
    if (math) {
      blocks.push({ kind: "math", source: (math[1] ?? "").trim() });
      index += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      blocks.push({ kind: "heading", level: (heading[1] ?? "#").length, text: heading[2] ?? "" });
      index += 1;
      continue;
    }
    if (RULE.test(line)) {
      blocks.push({ kind: "rule" });
      index += 1;
      continue;
    }
    if (isTableStart()) {
      const aligns = splitRow(at(index + 1)).map(alignOf);
      index += 2;
      const rows = takeWhile((next) => next.includes("|")).map(splitRow);
      blocks.push({ kind: "table", header: splitRow(line), aligns, rows });
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted = takeWhile((next) => QUOTE.test(next));
      blocks.push({ kind: "quote", lines: quoted.map((next) => QUOTE.exec(next)?.[1] ?? "") });
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const items = takeWhile((next) => LIST_ITEM.test(next) && !RULE.test(next)).map((next): KaoyanListItem => {
        const [, indent = "", , number, text = ""] = LIST_ITEM.exec(next) ?? [];
        return {
          indent: indent.replaceAll("\t", "  ").length,
          ordered: number !== undefined,
          start: number === undefined ? 1 : Number(number),
          text,
        };
      });
      blocks.push({ kind: "list", items });
      continue;
    }
    index += 1;
    blocks.push({ kind: "paragraph", lines: [line, ...takeWhile((next) => !startsBlock(next))].map((next) => next.trim()) });
  }
  return blocks;
}
