// 用 TypeScript 实现生成 core/src/domain/markdown_cases.json，供 Rust 单元测试核对。用法：node rust/cases/markdown.mjs
import { writeFileSync } from "node:fs";
import path from "node:path";
import { loadSource, root } from "../../scripts/repo.mjs";

const { markdownToPage, pageToMarkdown } = await loadSource("packages/domain/src/markdown.ts");

let seed = 31;
const random = (limit) => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return Math.floor((seed / 2147483648) * limit);
};
const pick = (list) => list[random(list.length)];
const many = (count, make) => Array.from({ length: count }, make);

const inline = [
  "文字", "a b", "*", "**", "~~", "~", "`", "[", "]", "](", ")", "[page](page:p1)", "[page](page:a b)", "[x](page:p1)",
  "[**粗**](https://a.b/c)", "[文件](file:f1)", "[t](http://x)", "[t](javascript:1)", "[[a](https://b)", "$x$", "😀", "\u2028", " ",
];
const text = () => many(random(7), () => pick(inline)).join("");
const starts = ["", "", "# ", "## ", "### ", "#### ", "#", "> ", ">", "- ", "  - ", " - ", "    - ", "- [x] ", "- [ ] ", "- [x]", "  - [x] ", "1. ", "  12. ", "1.", "```", "``` js ", "$$", "---", "[a](file:f1)", "[a]b](file:f1)", "[](file:f1)"];
const exact = ["```", "$$", "---", "", "", "- ", "# ", "[名 字.pdf](file:f-1_2)", `[n](file:${"x".repeat(81)})`];
const line = () => (random(3) ? pick(starts) + text() : pick(exact));
const source = () => pick(["", "", "\uFEFF", "# 标题\n", "# 标题\n\n", "# 标题\r\n\r\n"]) + many(random(14), line).join(pick(["\n", "\n", "\r\n", "\r"]));

const sources = [
  "", "# ", "# 只有标题", "#", "# 坏\u0007标题", `# ${"长".repeat(300)}`, "- a\n".repeat(501), "x".repeat(1_000_001), "汉".repeat(333_334),
  ...many(250, source),
];
const parse = sources.map((text) => {
  let result;
  try {
    result = markdownToPage(text);
  } catch (error) {
    result = error.message;
  }
  return { source: text, result };
}).filter(({ source }) => source.length < 100_000);

const types = ["paragraph", "heading", "quote", "callout", "toggleListItem", "bulletListItem", "numberedListItem", "checkListItem", "codeBlock", "divider", "mathBlock", "databaseBlock", "imageBlock", "fileBlock", "pdfBlock", "table", "columnList", "column", "unknown"];
const styles = () => pick([undefined, null, {}, { bold: true }, { bold: true, italic: true, strike: true, code: true }, { bold: 1 }, "x", []]);
const node = (depth = 0) =>
  pick([
    () => ({ type: "text", text: pick(["正文", "a", "", "[x]"]), styles: styles() }),
    () => ({ type: "text", text: 5 }),
    () => ({ type: "link", href: pick(["https://a", "http://b", "ftp://c", 3, undefined]), content: depth < 2 ? many(random(3), () => node(depth + 1)) : "文" }),
    () => ({ type: "link", href: "https://a" }),
    () => ({ type: "mathInline", props: pick([{ formula: "x^2" }, {}, null, [], "s"]) }),
    () => ({ type: "pageMention", props: pick([{ pageId: "p1" }, { pageId: 4 }, undefined]) }),
    () => ({ type: "other", text: "留下" }),
    () => pick([null, 3, "字", [], [{ type: "text", text: "嵌套" }], {}]),
  ])();
const content = () =>
  pick([
    () => many(random(4), () => node()),
    () => many(random(4), () => node()),
    () => pick(["纯文字", "", null, 7, true]),
    () => node(),
    () => ({ rows: pick([[], [[[node()], "b"], [null]], [3, ["a", [node(), node()]]], "x", null]) }),
  ])();
const props = () => pick([{}, { level: 2 }, { level: 3 }, { level: "2" }, { checked: true }, { checked: "x" }, { language: "js" }, { name: "图.png", fileId: "f1" }, { name: 1 }]);
const render = many(250, () => {
  const ids = many(random(9), (_, at) => `b${at}`);
  const blocks = ids.map((id, at) => ({
    id,
    parentBlockId: at && random(2) ? pick(ids.slice(0, at)) : pick([null, null, null, null, "missing"]),
    sortKey: pick(["a0", "a1", "a2", "Zz"]),
    type: pick(types),
    props: props(),
    content: content() ?? null,
  }));
  const title = pick(["标题", "", "一\r\n\n二\n", "\n"]);
  return { title, blocks: JSON.parse(JSON.stringify(blocks)) };
}).map((value) => ({ ...value, result: pageToMarkdown(value.title, value.blocks) }));

writeFileSync(path.join(root, "rust/core/src/domain/markdown_cases.json"), `${JSON.stringify({ parse, render })}\n`);
