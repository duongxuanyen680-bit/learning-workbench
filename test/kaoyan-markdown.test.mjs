import assert from "node:assert/strict";
import { register } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
register(pathToFileURL(path.join(root, "scripts", "load-ts.mjs")));
const { renderKaoyanMarkdown, escapeHtml } = await import(
  pathToFileURL(path.join(root, "apps", "web", "src", "kaoyan-markdown.ts")).href
);

test("标题 1 到 4 级，更深的标题按 4 级显示", () => {
  const html = renderKaoyanMarkdown("# 一\n## 二\n### 三\n#### 四\n##### 五");
  assert.match(html, /<h1>一<\/h1>/);
  assert.match(html, /<h2>二<\/h2>/);
  assert.match(html, /<h3>三<\/h3>/);
  assert.match(html, /<h4>四<\/h4>/);
  assert.match(html, /<h4>五<\/h4>/);
});

test("表格、无序与有序列表、引用、围栏代码块", () => {
  const table = renderKaoyanMarkdown("| 名称 | 值 |\n| --- | ---: |\n| a | $x$ |");
  assert.match(table, /<table>/);
  assert.match(table, /<th>名称<\/th>/);
  assert.match(table, /<td style="text-align:right"><span class="katex">/);
  assert.match(renderKaoyanMarkdown("- 甲\n- 乙\n  - 乙一"), /<ul><li>甲<\/li><li>乙<ul><li>乙一<\/li><\/ul><\/li><\/ul>/);
  assert.match(renderKaoyanMarkdown("1. 甲\n2. 乙"), /<ol><li>甲<\/li><li>乙<\/li><\/ol>/);
  assert.match(renderKaoyanMarkdown("> 引用 $y$"), /<blockquote><p>引用 <span class="katex">/);
  assert.equal(renderKaoyanMarkdown("- 甲\n- - -"), "<ul><li>甲</li></ul>\n<hr>");
  const code = renderKaoyanMarkdown("```js\nconst a = \"<b>$x$\";\n```");
  assert.equal(code, '<pre><code class="language-js">const a = &quot;&lt;b&gt;$x$&quot;;</code></pre>');
});

test("行内 $...$ 与块级 $$...$$ 由 KaTeX 渲染", () => {
  const inline = renderKaoyanMarkdown("求 $\\lim_{x\\to 0}\\frac{\\sin x}{x}$。");
  assert.match(inline, /<span class="katex">/);
  assert.doesNotMatch(inline, /data-math-error/);
  const block = renderKaoyanMarkdown("$$\n\\int_0^1 x^2\\,dx = \\frac{1}{3}\n$$");
  assert.match(block, /<div class="ky-md-formula-block"><span class="katex-display">/);
  assert.match(renderKaoyanMarkdown("$$a+b$$"), /katex-display/);
  assert.match(renderKaoyanMarkdown("前文\n$$a+b$$\n后文"), /^<p>前文<\/p>\n<div class="ky-md-formula-block">.*<\/div>\n<p>后文<\/p>$/s);
});

test("原始 HTML 与危险链接全部转义或去掉", () => {
  const html = renderKaoyanMarkdown(
    [
      "<script>alert(1)</script>",
      "<img src=x onerror=alert(1)>",
      "[点我](javascript:alert(1))",
      "[数据](data:text/html,<script>alert(1)</script>)",
      "![图](javascript:alert(2))",
      "<a href=\"javascript:alert(3)\">链接</a>",
      "| <b>h</b> |\n| --- |\n| <i onclick=\"x\">c</i> |",
      "- <svg onload=alert(4)>",
      "> <iframe src=\"javascript:alert(5)\"></iframe>",
    ].join("\n\n"),
  );
  assert.doesNotMatch(html, /<(script|img|svg|iframe|b|i)\b/i);
  assert.doesNotMatch(html, /href="(javascript|data):/i);
  assert.match(html, /&lt;script&gt;alert\(1\)&lt;\/script&gt;/);
  assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;/);
  assert.match(html, /<p>点我<\/p>/);
  assert.match(renderKaoyanMarkdown("[官网](https://example.com/?a=1&b=2)"), /<a href="https:\/\/example\.com\/\?a=1&amp;b=2"/);
  assert.equal(escapeHtml("<\"'>&"), "&lt;&quot;&#39;&gt;&amp;");
});

test("坏公式回退为可选中复制的源码，不抛错", () => {
  const html = renderKaoyanMarkdown("前文 $\\frac{1}{$ 后文\n\n$$\\badcmd{x$$");
  assert.match(html, /<span class="ky-md-formula-error" data-math-error[^>]*><span class="ky-md-formula-error-label">[^<]*<\/span><code>\\frac\{1\}\{<\/code><\/span>/);
  assert.match(html, /data-math-error/);
  assert.ok(html.includes("<code>\\badcmd{x</code>"));
  assert.match(html, /前文 /);
  assert.match(html, / 后文/);
  const evil = renderKaoyanMarkdown("$<img src=x onerror=alert(1)>$");
  assert.doesNotMatch(evil, /<img/);
});
