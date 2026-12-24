// 舱 2 详情抽屉用的只读 Markdown + KaTeX 渲染器。独立实现，不依赖 BlockNote 或 packages/domain 的 markdownToPage。
// 安全约定：所有来自源文的文字在拼进 HTML 前都经过 escapeHtml；KaTeX 以 trust:false 运行；链接只放行 http/https。
import katex from "katex";

export function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

const SLOT_OPEN = "\uE000";
const SLOT_CLOSE = "\uE001";
const SLOT_PATTERN = /\uE000(\d+)\uE001/g;

function renderMath(source: string, displayMode: boolean): string {
  try {
    const html = katex.renderToString(source, {
      displayMode,
      throwOnError: true,
      trust: false,
      maxExpand: 100,
      maxSize: 10,
      output: "htmlAndMathml",
    });
    return displayMode ? '<div class="ky-md-formula-block">' + html + "</div>" : html;
  } catch {
    const tag = displayMode ? "div" : "span";
    return (
      "<" + tag + ' class="ky-md-formula-error" data-math-error role="note">' +
      '<span class="ky-md-formula-error-label">公式无法渲染，源码：</span>' +
      "<code>" + escapeHtml(source.trim()) + "</code>" +
      "</" + tag + ">"
    );
  }
}

function safeHref(href: string): string | null {
  const trimmed = href.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

/** 行内解析：先摘出代码与公式放进占位槽，其余文字转义后再处理强调与链接。 */
function renderInline(source: string): string {
  const slots: string[] = [];
  const hold = (html: string): string => {
    slots.push(html);
    return SLOT_OPEN + String(slots.length - 1) + SLOT_CLOSE;
  };
  let text = source.replaceAll(SLOT_OPEN, "").replaceAll(SLOT_CLOSE, "");
  text = text.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_m, _ticks: string, code: string) =>
    hold("<code>" + escapeHtml(code) + "</code>"),
  );
  text = text.replace(/\$\$([^$\n]+?)\$\$/g, (_m, expr: string) => hold(renderMath(expr, true)));
  text = text.replace(/(^|[^\\$])\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$(?!\$)/g, (_m, lead: string, expr: string) =>
    lead + hold(renderMath(expr, false)),
  );
  text = text.replace(/\\\$/g, () => hold("$"));

  let html = escapeHtml(text);
  html = html.replace(/!\[([^\]]*)\]\(((?:[^()\s]|\([^()\s]*\))*)\)/g, (_m, alt: string) => alt);
  html = html.replace(/\[([^\]]+)\]\(((?:[^()\s]|\([^()\s]*\))*)\)/g, (_m, label: string, href: string) => {
    const safe = safeHref(href.replaceAll("&amp;", "&"));
    return safe === null ? label : '<a href="' + escapeHtml(safe) + '" rel="noopener noreferrer" target="_blank">' + label + "</a>";
  });
  html = html.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  html = html.replace(/__([^_]+)__/g, "<strong>$1</strong>");
  html = html.replace(/(^|[^*\w])\*([^*\n]+)\*(?!\*)/g, "$1<em>$2</em>");
  html = html.replace(/~~([^~]+)~~/g, "<del>$1</del>");
  return html.replace(SLOT_PATTERN, (_m, index: string) => slots[Number(index)] ?? "");
}

type ListItem = { indent: number; ordered: boolean; start: number; text: string };

const HEADING = /^(#{1,4})\s+(.*?)\s*#*\s*$/;
const FENCE = /^\s*(`{3,}|~{3,})\s*([\w+-]*)\s*$/;
const LIST_ITEM = /^(\s*)(?:([-*+])|(\d{1,9})[.)])\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const RULE = /^\s{0,3}([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_DIVIDER = /^\s*\|?\s*:?-{1,}:?\s*(\|\s*:?-{1,}:?\s*)*\|?\s*$/;

function splitRow(line: string): string[] {
  let row = line.trim();
  if (row.startsWith("|")) row = row.slice(1);
  if (row.endsWith("|") && !row.endsWith("\\|")) row = row.slice(0, -1);
  const cells: string[] = [];
  let current = "";
  for (let i = 0; i < row.length; i += 1) {
    const ch = row[i] ?? "";
    if (ch === "\\" && row[i + 1] === "|") {
      current += "|";
      i += 1;
    } else if (ch === "|") {
      cells.push(current.trim());
      current = "";
    } else {
      current += ch;
    }
  }
  cells.push(current.trim());
  return cells;
}

function isTableStart(lines: string[], index: number): boolean {
  const head = lines[index] ?? "";
  const next = lines[index + 1];
  return head.includes("|") && next !== undefined && next.includes("-") && TABLE_DIVIDER.test(next);
}

function startsBlock(lines: string[], index: number): boolean {
  const line = lines[index] ?? "";
  return (
    line.trim() === "" ||
    HEADING.test(line) ||
    FENCE.test(line) ||
    LIST_ITEM.test(line) ||
    QUOTE.test(line) ||
    RULE.test(line) ||
    line.trim() === "$$" ||
    isTableStart(lines, index)
  );
}

function renderList(items: ListItem[]): string {
  const first = items[0];
  if (!first) return "";
  const tag = first.ordered ? "ol" : "ul";
  let html = first.ordered && first.start !== 1 ? '<ol start="' + String(first.start) + '">' : "<" + tag + ">";
  let i = 0;
  while (i < items.length) {
    const item = items[i] as ListItem;
    let j = i + 1;
    while (j < items.length && (items[j] as ListItem).indent > item.indent) j += 1;
    const nested = items.slice(i + 1, j);
    html += "<li>" + renderInline(item.text) + (nested.length > 0 ? renderList(nested) : "") + "</li>";
    i = j;
  }
  return html + "</" + tag + ">";
}

function isFenceClose(line: string, marker: string): boolean {
  const trimmed = line.trim();
  return trimmed.length >= marker.length && [...trimmed].every((ch) => ch === marker[0]);
}

/** 把 Markdown 源文渲染为安全 HTML。任何输入都不会抛错。 */
export function renderKaoyanMarkdown(markdown: string): string {
  const lines = markdown.replace(/^\uFEFF/, "").replace(/\r\n?/g, "\n").split("\n");
  const out: string[] = [];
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
      const language = fence[2] ?? "";
      const code: string[] = [];
      i += 1;
      while (i < lines.length && !isFenceClose(lines[i] ?? "", marker)) {
        code.push(lines[i] ?? "");
        i += 1;
      }
      i += 1;
      const cls = language === "" ? "" : ' class="language-' + escapeHtml(language) + '"';
      out.push("<pre><code" + cls + ">" + escapeHtml(code.join("\n")) + "</code></pre>");
      continue;
    }
    if (line.trim() === "$$") {
      const body: string[] = [];
      let j = i + 1;
      while (j < lines.length && (lines[j] ?? "").trim() !== "$$") {
        body.push(lines[j] ?? "");
        j += 1;
      }
      if (j < lines.length) {
        out.push(renderMath(body.join("\n"), true));
        i = j + 1;
        continue;
      }
    }
    const single = /^\$\$(.+)\$\$$/.exec(line.trim());
    if (single) {
      out.push(renderMath(single[1] ?? "", true));
      i += 1;
      continue;
    }
    const heading = HEADING.exec(line);
    if (heading) {
      const level = (heading[1] ?? "#").length;
      out.push("<h" + String(level) + ">" + renderInline(heading[2] ?? "") + "</h" + String(level) + ">");
      i += 1;
      continue;
    }
    if (RULE.test(line)) {
      out.push("<hr>");
      i += 1;
      continue;
    }
    if (isTableStart(lines, i)) {
      const header = splitRow(line);
      const aligns = splitRow(lines[i + 1] ?? "").map((cell) =>
        cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : "left",
      );
      const rows: string[][] = [];
      i += 2;
      while (i < lines.length && (lines[i] ?? "").includes("|") && (lines[i] ?? "").trim() !== "") {
        rows.push(splitRow(lines[i] ?? ""));
        i += 1;
      }
      const cell = (tag: "th" | "td", value: string, column: number): string => {
        const align = aligns[column] ?? "left";
        return "<" + tag + (align === "left" ? "" : ' style="text-align:' + align + '"') + ">" + renderInline(value) + "</" + tag + ">";
      };
      let html = '<div class="ky-md-table"><table><thead><tr>';
      html += header.map((value, column) => cell("th", value, column)).join("");
      html += "</tr></thead><tbody>";
      for (const row of rows) {
        html += "<tr>" + header.map((_h, column) => cell("td", row[column] ?? "", column)).join("") + "</tr>";
      }
      out.push(html + "</tbody></table></div>");
      continue;
    }
    if (QUOTE.test(line)) {
      const quoted: string[] = [];
      while (i < lines.length && QUOTE.test(lines[i] ?? "")) {
        quoted.push(QUOTE.exec(lines[i] ?? "")?.[1] ?? "");
        i += 1;
      }
      out.push("<blockquote>" + renderKaoyanMarkdown(quoted.join("\n")) + "</blockquote>");
      continue;
    }
    if (LIST_ITEM.test(line)) {
      const items: ListItem[] = [];
      while (i < lines.length) {
        const match = LIST_ITEM.exec(lines[i] ?? "");
        if (!match) break;
        const indent = (match[1] ?? "").replaceAll("\t", "  ").length;
        items.push({
          indent,
          ordered: match[3] !== undefined,
          start: match[3] === undefined ? 1 : Number(match[3]),
          text: match[4] ?? "",
        });
        i += 1;
      }
      out.push(renderList(items));
      continue;
    }
    const paragraph: string[] = [line.trim()];
    i += 1;
    while (i < lines.length && !startsBlock(lines, i)) {
      paragraph.push((lines[i] ?? "").trim());
      i += 1;
    }
    out.push("<p>" + paragraph.map(renderInline).join("<br>") + "</p>");
  }
  return out.join("\n");
}
