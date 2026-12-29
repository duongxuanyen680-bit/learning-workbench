export type VocabEntry = { word: string; pos: string; meaning: string };

// 不带点的写法只认明确的缩写，“such a 这样的”里的 a 仍属于词。
const POS = String.raw`(?:(?:n|v|vi|vt|adj|adv|a|ad|prep|conj|pron|num|art|int|phr)\.|(?:n|v|vi|vt|adj|adv|prep|conj|pron)(?=\s))`;
const FOREIGN = String.raw`(?!\p{Script=Latin})[^\x00-\x7F]`;
// 制表符、冒号和两侧有空格的短横后面可以是任意释义。逗号和空格也可能属于词组，后面须是词性或中文。
const LINE = new RegExp(String.raw`^(?:\d+[.、)]\s*)?(\p{Script=Latin}(?:[\p{Script=Latin}'’ -]*?[\p{Script=Latin}'’])?)(?:\s*[\t:：]\s*|\s+[-–—]\s+|(?:\s*[,，]\s*|\s+)(?=${POS}|${FOREIGN}))(\S.*)$`, "u");
const LEADING_POS = new RegExp(String.raw`^(${POS}(?:\s*[/&]\s*${POS})*)[\s,，:：]*(.*)$`, "u");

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
    const rest = match && LEADING_POS.exec(match[2]);
    // 官方脚本按半角分号拆分释义并去重。
    const meaning = (rest ? rest[2] : match?.[2] ?? "").replace(/\s*；\s*/g, ";");
    if (!match || !/\p{L}/u.test(meaning)) {
      invalid.push(index + 1);
      return;
    }
    entries.push({ word: normalizeWord(match[1].replaceAll("’", "'")), pos: rest?.[1] ?? "", meaning });
  });
  return { entries, invalid };
}
