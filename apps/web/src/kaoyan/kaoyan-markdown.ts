// 舱 2 详情抽屉用的只读 Markdown + KaTeX 渲染器。不依赖 BlockNote 或 packages/domain 的 markdownToPage。
// 安全约定：所有来自源文的文字在拼进 HTML 前都经过 escapeHtml；KaTeX 以 trust:false 运行；链接只放行 http/https。
import { scanKaoyanBlocks, type KaoyanBlock, type KaoyanListItem } from "./kaoyan-blocks";
import { mathHtml } from "../ui/math";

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

function formulaHtml(source: string, displayMode: boolean): string {
  const html = mathHtml(source, displayMode);
  if (html !== null) return displayMode ? '<div class="ky-md-formula-block">' + html + "</div>" : html;
  const tag = displayMode ? "div" : "span";
  return (
    "<" + tag + ' class="ky-md-formula-error" data-math-error role="note">' +
    '<span class="ky-md-formula-error-label">公式无法渲染，源码：</span>' +
    "<code>" + escapeHtml(source.trim()) + "</code>" +
    "</" + tag + ">"
  );
}

function safeHref(href: string): string | null {
  const trimmed = href.trim();
  return /^https?:\/\//i.test(trimmed) ? trimmed : null;
}

/** 行内解析：先摘出代码与公式放进占位槽，其余文字转义后再处理强调与链接。 */
function inlineHtml(source: string): string {
  const slots: string[] = [];
  const hold = (html: string): string => {
    slots.push(html);
    return SLOT_OPEN + String(slots.length - 1) + SLOT_CLOSE;
  };
  let text = source.replaceAll(SLOT_OPEN, "").replaceAll(SLOT_CLOSE, "");
  text = text.replace(/(`+)([^`]|[^`][\s\S]*?[^`])\1(?!`)/g, (_m, _ticks: string, code: string) =>
    hold("<code>" + escapeHtml(code) + "</code>"),
  );
  text = text.replace(/\$\$([^$\n]+?)\$\$/g, (_m, expr: string) => hold(formulaHtml(expr, true)));
  text = text.replace(/(^|[^\\$])\$(?!\s)((?:\\.|[^$\\\n])+?)(?<!\s)\$(?!\$)/g, (_m, lead: string, expr: string) =>
    lead + hold(formulaHtml(expr, false)),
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

function listHtml(items: readonly KaoyanListItem[]): string {
  const first = items[0];
  if (!first) return "";
  const tag = first.ordered ? "ol" : "ul";
  let html = first.ordered && first.start !== 1 ? '<ol start="' + String(first.start) + '">' : "<" + tag + ">";
  let i = 0;
  while (i < items.length) {
    const item = items[i] as KaoyanListItem;
    let j = i + 1;
    while (j < items.length && (items[j] as KaoyanListItem).indent > item.indent) j += 1;
    html += "<li>" + inlineHtml(item.text) + listHtml(items.slice(i + 1, j)) + "</li>";
    i = j;
  }
  return html + "</" + tag + ">";
}

function tableHtml({ header, aligns, rows }: Extract<KaoyanBlock, { kind: "table" }>): string {
  const cell = (tag: "th" | "td", value: string, column: number): string => {
    const align = aligns[column] ?? "left";
    return "<" + tag + (align === "left" ? "" : ' style="text-align:' + align + '"') + ">" + inlineHtml(value) + "</" + tag + ">";
  };
  const head = header.map((value, column) => cell("th", value, column)).join("");
  const body = rows.map((row) => "<tr>" + header.map((_h, column) => cell("td", row[column] ?? "", column)).join("") + "</tr>").join("");
  return '<div class="ky-md-table"><table><thead><tr>' + head + "</tr></thead><tbody>" + body + "</tbody></table></div>";
}

function blockHtml(block: KaoyanBlock): string {
  switch (block.kind) {
    case "code": {
      const language = block.language === "" ? "" : ' class="language-' + escapeHtml(block.language) + '"';
      return "<pre><code" + language + ">" + escapeHtml(block.text) + "</code></pre>";
    }
    case "math":
      return formulaHtml(block.source, true);
    case "heading": {
      // 抽屉里只排四级标题，更深的按四级显示。
      const tag = "h" + String(Math.min(block.level, 4));
      return "<" + tag + ">" + inlineHtml(block.text) + "</" + tag + ">";
    }
    case "rule":
      return "<hr>";
    case "table":
      return tableHtml(block);
    case "quote":
      return "<blockquote>" + renderKaoyanMarkdown(block.lines.join("\n")) + "</blockquote>";
    case "list":
      return listHtml(block.items);
    case "paragraph":
      return "<p>" + block.lines.map(inlineHtml).join("<br>") + "</p>";
  }
}

/** 把 Markdown 源文渲染为安全 HTML。任何输入都不会抛错。 */
export function renderKaoyanMarkdown(markdown: string): string {
  return scanKaoyanBlocks(markdown).map(blockHtml).join("\n");
}
