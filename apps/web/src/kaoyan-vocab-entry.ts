export type VocabEntry = { word: string; pos: string; meaning: string };

const POS = String.raw`(?:n|v|vi|vt|adj|adv|a|ad|prep|conj|pron|num|art|int|phr)\.`;
// 词和释义之间可以是制表符、逗号、冒号，也可以只隔空格，后面跟词性或中文。
const LINE = new RegExp(String.raw`^([A-Za-z][A-Za-z' -]*?)(?:\s*[\t,，:：]\s*|\s+(?=${POS}|[^\x00-\x7F]))(\S.*)$`);
const LEADING_POS = new RegExp(String.raw`^(${POS}(?:\s*[/&]\s*${POS})*)\s*(\S.*)$`);

/** 与官方脚本的归一一致：小写，连续空白合成一个空格。 */
export function normalizeWord(word: string): string {
  return word.trim().split(/\s+/).join(" ").toLowerCase();
}

/** 每行一个词。读不懂的行原样返回行号，由使用者改，不猜。 */
export function parseVocabLines(text: string): { entries: VocabEntry[]; invalid: number[] } {
  const entries: VocabEntry[] = [];
  const invalid: number[] = [];
  text.split(/\r?\n/).forEach((raw, index) => {
    const line = raw.trim();
    if (line === "") return;
    const match = LINE.exec(line);
    if (!match) {
      invalid.push(index + 1);
      return;
    }
    const rest = LEADING_POS.exec(match[2]);
    // 官方脚本按半角分号拆分释义并去重。
    const meaning = (rest?.[2] ?? match[2]).replace(/\s*；\s*/g, ";");
    entries.push({ word: normalizeWord(match[1]), pos: rest?.[1] ?? "", meaning });
  });
  return { entries, invalid };
}
