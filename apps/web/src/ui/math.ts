import katex from "katex";

/** 公式源码转成 HTML，写错了返回 null。公式内容不可信，所以关闭 trust 并限制展开次数和尺寸。 */
export function mathHtml(source: string, displayMode: boolean): string | null {
  try {
    return katex.renderToString(source, {
      displayMode,
      throwOnError: true,
      trust: false,
      maxExpand: 100,
      maxSize: 10,
      output: "htmlAndMathml",
    });
  } catch {
    return null;
  }
}
