// 舱 2 前端客户端：只读 GET /api/kaoyan/status、GET /api/kaoyan/model、POST /api/kaoyan/refresh，
// 以及单向「复制到我的笔记」（只调用舱 1 现有接口，从不写 kaoyan-skills）。
import { sortKeyBetween } from "@workbench/domain";
import { createPage, loadPageBlocks, putBlockDiff, renamePage, trashPage } from "./api";

type Rec = Record<string, unknown>;

function rec(value: unknown): Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : {};
}

function str(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

function num(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function bool(value: unknown): boolean {
  return value === true;
}

function list(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function strings(value: unknown): string[] {
  return list(value).filter((item): item is string => typeof item === "string");
}

export type KaoyanBinding = {
  id: string;
  writable: boolean;
  pending: string;
  paths: Record<string, string>;
  python: string;
  pythonVersion: string;
  builderVersion: string;
  scripts: Record<string, string>;
  examDate: string;
};

function readBinding(value: unknown): KaoyanBinding {
  const b = rec(value);
  const map = (input: unknown) => Object.fromEntries(Object.entries(rec(input)).map(([k, v]) => [k, str(v)]));
  return {
    id: str(b.id), writable: b.writable === true && !!str(b.id), pending: str(b.pending),
    paths: map(b.paths), scripts: map(b.scripts), python: str(b.python),
    pythonVersion: str(b.pythonVersion), builderVersion: str(b.builderVersion), examDate: str(b.examDate),
  };
}

export type KaoyanStatus =
  | { state: "unconfigured" }
  | { state: "python-missing"; message: string }
  | { state: "error"; message: string }
  | {
      state: "ready";
      binding: KaoyanBinding;
      inspect: {
        workspace: string;
        as_of: string;
        enabled_subjects: string[];
        subject_status: Record<string, string>;
        counts: Record<string, number>;
        weekly_sheets: number;
        quality_warnings: string[];
        input_hash: string;
      };
    };

export type KaoyanTask = {
  id: string;
  subject: string;
  label: string;
  reason: string;
  members: string[];
  done: boolean | null;
};

export type KaoyanRadar = { subject: string; label: string; count: number; unit: string; members: string[] };

export type KaoyanCard = {
  subject: string;
  label: string;
  status: string;
  headline: number | string;
  unit: string;
  sub: string;
  lines: { k: string; v: string; members: string[] }[];
  members: string[];
  onboard: string;
};

export type KaoyanItem = {
  id: string;
  subject: string;
  title: string;
  status: string;
  date: string;
  flags: string[];
  stem_md: string;
  body_md: string;
  source_label: string;
  fields: Record<string, string>;
  searchText: string;
};

export type KaoyanHeatCell = { date: string; count: number; subjects: string[] };

export type KaoyanTrendSubject = {
  subject: string;
  label: string;
  note: string;
  unit: string;
  series: { date: string; count: number }[];
  scores: { date: string; text: string }[];
};

export type KaoyanWeaknessBar = {
  label: string;
  count: number;
  denominator: number;
  ratio: number;
  unit: string;
  members: string[];
};

export type KaoyanWeakness = {
  subject: string;
  label: string;
  groups: { title: string; note: string; bars: KaoyanWeaknessBar[] }[];
};

export type KaoyanWeeklySheet = {
  id: string;
  date: string;
  total: number;
  status: string;
  issues: string[];
  practice_items: { uid: string; section: string; title: string; prompt: string; answer_note: string }[];
};

/** 首轮没掌握、还没回炉的词。session 是那一轮的编号，续做时沿用。 */
export type KaoyanRepair = { session: string; date: string };

/** 当前卷种的统计。只有题库混有其他卷种时才有。 */
export type KaoyanExamScope = {
  exams: Record<string, string>;
  excluded: Record<string, number>;
  members: Record<string, string[]>;
  cards: KaoyanCard[];
  weaknesses: KaoyanWeakness[];
  suggested: KaoyanTask[];
  radar: KaoyanRadar[];
};

export type KaoyanModel = {
  binding: KaoyanBinding;
  /** 按卷种收窄后的 model 用它找回全库数据。 */
  full?: KaoyanModel;
  repairs: Record<string, KaoyanRepair>;
  examScope: KaoyanExamScope | null;
  as_of: string;
  built_at: string;
  days_left: number | null;
  enabled_subjects: string[];
  subjectLabels: Record<string, string>;
  subject_status: Record<string, string>;
  today: { plan: KaoyanTask[]; due: KaoyanTask[]; suggested: KaoyanTask[]; radar: KaoyanRadar[] };
  cards: KaoyanCard[];
  tables: Record<string, KaoyanItem[]>;
  trends: {
    activity: {
      heatmap: KaoyanHeatCell[];
      streak: number;
      longest_streak: number;
      days_last7: number;
      days_last30: number;
    };
    subjects: KaoyanTrendSubject[];
  };
  weaknesses: KaoyanWeakness[];
  weekly: {
    status: string;
    cooldown_days: number;
    sheets: KaoyanWeeklySheet[];
    cooldown: { uid: string; generated_date: string; release_date: string }[];
  };
  quality_warnings: string[];
  input_hash: string;
};

export type KaoyanLoad =
  | { kind: "ready"; model: KaoyanModel }
  | { kind: "unconfigured" }
  | { kind: "python-missing"; message: string }
  | { kind: "error"; message: string };

function readStatus(value: unknown): KaoyanStatus {
  const body = rec(value);
  if (body.state === "ready") {
    const inspect = rec(body.inspect);
    const subjectStatus: Record<string, string> = {};
    for (const [key, status] of Object.entries(rec(inspect.subject_status))) subjectStatus[key] = str(status);
    const counts: Record<string, number> = {};
    for (const [key, count] of Object.entries(rec(inspect.counts))) counts[key] = num(count);
    return {
      state: "ready",
      binding: readBinding(body.binding),
      inspect: {
        workspace: str(inspect.workspace),
        as_of: str(inspect.as_of),
        enabled_subjects: strings(inspect.enabled_subjects),
        subject_status: subjectStatus,
        counts,
        weekly_sheets: num(inspect.weekly_sheets),
        quality_warnings: strings(inspect.quality_warnings),
        input_hash: str(inspect.input_hash),
      },
    };
  }
  if (body.state === "python-missing") return { state: "python-missing", message: str(body.message) };
  if (body.state === "error") return { state: "error", message: str(body.message) };
  if (body.state === "unconfigured") return { state: "unconfigured" };
  return { state: "error", message: "考研状态响应无法识别" };
}

function readTask(value: unknown): KaoyanTask {
  const item = rec(value);
  return {
    id: str(item.id),
    subject: str(item.subject),
    label: str(item.label),
    reason: str(item.reason),
    members: strings(item.members),
    done: typeof item.done === "boolean" ? item.done : null,
  };
}

const ITEM_SKIP = new Set(["id", "subject", "title", "stem_md", "body_md", "source_label", "flags", "handoff"]);

function readItem(value: unknown, subject: string): KaoyanItem {
  const item = rec(value);
  const fields: Record<string, string> = {};
  const search: string[] = [];
  for (const [key, raw] of Object.entries(item)) {
    const text = Array.isArray(raw) ? raw.map(str).filter(Boolean).join("、") : typeof raw === "boolean" ? "" : str(raw);
    if (text !== "") search.push(text);
    if (!ITEM_SKIP.has(key) && key !== "status" && key !== "date" && text !== "") fields[key] = text;
  }
  return {
    id: str(item.id),
    subject: str(item.subject) || subject,
    title: str(item.title) || str(item.id),
    status: str(item.status),
    date: str(item.date),
    flags: strings(item.flags),
    stem_md: str(item.stem_md),
    body_md: str(item.body_md),
    source_label: str(item.source_label),
    fields,
    searchText: search.join("\n").toLowerCase(),
  };
}

function readScore(value: unknown): { date: string; text: string } {
  const score = rec(value);
  if ("low" in score || "high" in score) {
    return {
      date: str(score.date),
      text: [str(score.year), str(score.exam), str(score.low) + "–" + str(score.high), str(score.kind)].filter(Boolean).join(" "),
    };
  }
  return {
    date: str(score.date),
    text: [str(score.label), str(score.module), str(score.score)].filter(Boolean).join(" "),
  };
}

function readRadar(value: unknown): KaoyanRadar[] {
  return list(value).map((row) => {
    const radar = rec(row);
    return {
      subject: str(radar.subject),
      label: str(radar.label),
      count: num(radar.count),
      unit: str(radar.unit),
      members: strings(radar.members),
    };
  });
}

function readCards(value: unknown, enabled: string[]): KaoyanCard[] {
  return list(value)
    .map((row) => {
      const card = rec(row);
      return {
        subject: str(card.subject),
        label: str(card.label),
        status: str(card.status),
        headline: typeof card.headline === "number" ? card.headline : str(card.headline),
        unit: str(card.unit),
        sub: str(card.sub),
        lines: list(card.lines).map((line) => ({ k: str(rec(line).k), v: str(rec(line).v), members: strings(rec(line).members) })),
        members: strings(card.members),
        onboard: str(card.onboard),
      };
    })
    .filter((card) => enabled.includes(card.subject));
}

function readWeaknesses(value: unknown, enabled: string[], labels: Record<string, string>): KaoyanWeakness[] {
  const weaknesses = rec(value);
  return enabled
    .filter((subject) => subject in weaknesses)
    .map((subject) => {
      const weakness = rec(weaknesses[subject]);
      return {
        subject,
        label: str(weakness.label) || labels[subject] || subject,
        groups: list(weakness.groups).map((groupValue) => {
          const group = rec(groupValue);
          return {
            title: str(group.title),
            note: str(group.note),
            bars: list(group.bars).map((barValue) => {
              const bar = rec(barValue);
              return {
                label: str(bar.label),
                count: num(bar.count),
                denominator: num(bar.denominator),
                ratio: num(bar.ratio),
                unit: str(bar.unit),
                members: strings(bar.members),
              };
            }),
          };
        }),
      };
    });
}

function readRepairs(value: unknown): Record<string, KaoyanRepair> {
  return Object.fromEntries(list(value).map((row) => {
    const repair = rec(row);
    return [str(repair.id), { session: str(repair.session_id), date: str(repair.date) }];
  }));
}

function readExamScope(value: unknown, enabled: string[], labels: Record<string, string>): KaoyanExamScope | null {
  const scope = rec(value);
  const exams = Object.entries(rec(scope.exams));
  if (!exams.length) return null;
  return {
    exams: Object.fromEntries(exams.map(([subject, exam]) => [subject, str(exam)])),
    excluded: Object.fromEntries(Object.entries(rec(scope.excluded)).map(([subject, count]) => [subject, num(count)])),
    members: Object.fromEntries(Object.entries(rec(scope.members)).map(([subject, ids]) => [subject, strings(ids)])),
    cards: readCards(scope.cards, enabled),
    weaknesses: readWeaknesses(scope.weaknesses, enabled, labels),
    suggested: list(scope.suggested).map(readTask),
    radar: readRadar(scope.radar),
  };
}

/** 边界解析：把 /api/kaoyan/model 的 JSON 收窄为视图使用的类型。 */
export function readKaoyanModel(value: unknown): KaoyanModel {
  const body = rec(value);
  const enabled = strings(body.enabled_subjects);
  const meta = rec(body.subject_meta);
  const subjectLabels: Record<string, string> = {};
  for (const subject of enabled) subjectLabels[subject] = str(rec(meta[subject]).label) || subject;
  const subjectStatus: Record<string, string> = {};
  for (const [key, status] of Object.entries(rec(body.subject_status))) subjectStatus[key] = str(status);
  const today = rec(body.today);
  const tables: Record<string, KaoyanItem[]> = {};
  for (const subject of enabled) tables[subject] = list(rec(body.tables)[subject]).map((row) => readItem(row, subject));
  const activity = rec(rec(body.trends).activity);
  const weekly = rec(body.weekly);
  return {
    binding: readBinding(body.binding),
    repairs: readRepairs(body.vocab_repairs),
    examScope: readExamScope(body.exam_scope, enabled, subjectLabels),
    as_of: str(body.as_of),
    built_at: str(body.built_at),
    days_left: typeof body.days_left === "number" && Number.isFinite(body.days_left) ? body.days_left : null,
    enabled_subjects: enabled,
    subjectLabels,
    subject_status: subjectStatus,
    today: {
      plan: list(today.plan).map(readTask),
      due: list(today.due).map(readTask),
      suggested: list(today.suggested).map(readTask),
      radar: readRadar(today.radar),
    },
    cards: readCards(body.cards, enabled),
    tables,
    trends: {
      activity: {
        heatmap: list(activity.heatmap).map((value) => {
          const cell = rec(value);
          return { date: str(cell.date), count: num(cell.count), subjects: strings(cell.subjects) };
        }),
        streak: num(activity.streak),
        longest_streak: num(activity.longest_streak),
        days_last7: num(activity.days_last7),
        days_last30: num(activity.days_last30),
      },
      subjects: list(rec(body.trends).subjects)
        .map((value) => {
          const trend = rec(value);
          return {
            subject: str(trend.subject),
            label: str(trend.label),
            note: str(trend.note),
            unit: str(trend.unit),
            series: list(trend.series).map((point) => ({ date: str(rec(point).date), count: num(rec(point).count) })),
            scores: list(trend.scores).map(readScore),
          };
        })
        .filter((trend) => enabled.includes(trend.subject)),
    },
    weaknesses: readWeaknesses(body.weaknesses, enabled, subjectLabels),
    weekly: {
      status: str(weekly.status),
      cooldown_days: num(weekly.cooldown_days),
      sheets: list(weekly.sheets).map((value) => {
        const sheet = rec(value);
        return {
          id: str(sheet.id),
          date: str(sheet.date),
          total: num(sheet.total),
          status: str(sheet.status),
          issues: strings(sheet.issues),
          practice_items: list(sheet.practice_items).map((itemValue) => {
            const item = rec(itemValue);
            return {
              uid: str(item.uid),
              section: str(item.section),
              title: str(item.title),
              prompt: str(item.prompt),
              answer_note: str(item.answer_note),
            };
          }),
        };
      }),
      cooldown: list(weekly.cooldown).map((value) => {
        const row = rec(value);
        return { uid: str(row.uid), generated_date: str(row.generated_date), release_date: str(row.release_date) };
      }),
    },
    quality_warnings: strings(body.quality_warnings),
    input_hash: str(body.input_hash),
  };
}

async function readJson(response: Response): Promise<unknown> {
  try {
    return await response.json();
  } catch {
    return null;
  }
}

export async function fetchKaoyanStatus(): Promise<KaoyanStatus> {
  try {
    const response = await fetch("/api/kaoyan/status");
    if (!response.ok) return { state: "error", message: "读取考研状态失败（HTTP " + String(response.status) + "）" };
    return readStatus(await readJson(response));
  } catch {
    return { state: "error", message: "无法连接考研只读接口" };
  }
}

function loadFromBody(status: number, body: unknown): KaoyanLoad {
  if (status !== 200) return { kind: "error", message: "读取考研数据失败（HTTP " + String(status) + "）" };
  const state = rec(body).state;
  if (state === "unconfigured") return { kind: "unconfigured" };
  if (state === "python-missing") return { kind: "python-missing", message: str(rec(body).message) };
  if (state === "error") return { kind: "error", message: str(rec(body).message) };
  if (typeof rec(body).enabled_subjects === "undefined") return { kind: "error", message: "考研数据响应无法识别" };
  return { kind: "ready", model: readKaoyanModel(body) };
}

export type KaoyanRefreshLoad = KaoyanLoad | { kind: "unchanged" };

export async function fetchKaoyanModel(refresh = false): Promise<KaoyanLoad> {
  try {
    const response = await fetch(refresh ? "/api/kaoyan/refresh" : "/api/kaoyan/model", refresh ? { method: "POST" } : undefined);
    return loadFromBody(response.status, await readJson(response));
  } catch {
    return { kind: "error", message: "无法连接考研只读接口" };
  }
}

export async function refreshKaoyanModelIfChanged(model: KaoyanModel): Promise<KaoyanRefreshLoad> {
  try {
    const response = await fetch("/api/kaoyan/refresh", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ knownHash: model.input_hash }),
    });
    const body = await readJson(response);
    if (response.status === 200 && rec(body).unchanged === true) {
      const binding = readBinding(rec(body).binding);
      if (binding.id !== model.binding.id || binding.writable !== model.binding.writable ||
          binding.pending !== model.binding.pending) return fetchKaoyanModel();
      return { kind: "unchanged" };
    }
    return loadFromBody(response.status, body);
  } catch {
    return { kind: "error", message: "无法连接考研只读接口" };
  }
}

// ---------- 复制到我的笔记 ----------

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
export function markdownToNoteDrafts(markdown: string): Draft[] {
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

export type KaoyanNoteSource = { title: string; markdown: string };

/**
 * 单向复制：在舱 1 新建一页并写入块（触发 mirror/ 同步）。
 * 任一步失败时把刚建的空页移入垃圾箱，避免留下半成品。
 */
export async function copyKaoyanItemToNote(source: KaoyanNoteSource): Promise<{ id: string; title: string }> {
  const page = await createPage(null);
  try {
    const title = source.title.trim().slice(0, 200) || "考研条目";
    await renamePage(page.id, title);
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

// ---------- 受控写回（M3） ----------

export type KaoyanActionId =
  | "vocab-grade"
  | "vocab-upsert"
  | "major-feedback"
  | "reading-redo"
  | "politics-upsert"
  | "math-manifest"
  | "weekly-build";

export type VocabResult = "mastered" | "uncertain" | "missed";

export type KaoyanActionBody = {
  "vocab-grade": {
    records: {
      word: string;
      result: VocabResult;
      session_id: string;
      phase: string;
      quiz_type: string;
      answer: string;
      expected: string;
      error_type: string;
    }[];
  };
  "vocab-upsert": { records: { word: string; meaning: string; pos: string; source: string }[] };
  "major-feedback": {
    date: string;
    batch_id: string;
    plan_id?: string;
    entries: { id: string; rating: string; complete: boolean; expected_version: number; issue: string; raw: string }[];
  };
  "reading-redo": {
    exam?: string;
    year: string;
    module: string;
    unit: string;
    variant: string;
    item: number;
    status: string;
  };
  "politics-upsert": { records: Record<string, unknown>[] };
  "math-manifest": { manifest: unknown };
  "weekly-build": { now?: string };
};

export type KaoyanCli = { exitCode: number; stdout: string; stderr: string };

export type KaoyanActionResult =
  | { ok: true; model: KaoyanModel; already: boolean }
  | { ok: false; status: number; code: string; message: string; cli: KaoyanCli | null };

function readCli(value: unknown): KaoyanCli | null {
  if (typeof value !== "object" || value === null) return null;
  const cli = rec(value);
  return { exitCode: num(cli.exitCode), stdout: str(cli.stdout), stderr: str(cli.stderr) };
}

/** 结果待核对时先停掉写回，看板其余数据不变。 */
export function lockKaoyanModel(model: KaoyanModel): KaoyanModel {
  const full = model.full ?? model;
  return { ...full, binding: { ...full.binding, writable: false } };
}

export async function checkKaoyanWorkspace(binding: KaoyanBinding, backup?: string): Promise<string | null> {
  const response = await fetch(backup ? "/api/kaoyan/verify-backup" : "/api/kaoyan/reconcile", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ workspaceId: binding.id, backup, requestId: binding.pending }),
  });
  const data = rec(await readJson(response));
  return response.ok && data.ok === true ? null : str(rec(data.error).message) || "核对失败，请检查配置";
}

export async function postKaoyanAction<A extends KaoyanActionId>(
  model: KaoyanModel, action: A, body: KaoyanActionBody[A],
): Promise<KaoyanActionResult> {
  const requestId = crypto.randomUUID();
  const operation = { workspaceId: model.binding.id, asOf: model.as_of, inputHash: model.input_hash, requestId };
  const unknown = {
    ok: false as const, status: 0, code: "UNCERTAIN", cli: null,
    message: "结果待核对，请勿重复提交。请到设置核对原台账，操作编号 " + requestId,
  };
  let response: Response;
  try {
    response = await fetch("/api/kaoyan/actions/" + action, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ ...body, operation }),
    });
  } catch {
    return unknown;
  }
  const payload = rec(await readJson(response));
  if (response.status === 200 && payload.ok === true && payload.action === action &&
      payload.requestId === requestId && rec(rec(payload.model).binding).id === model.binding.id &&
      (payload.outcome === "written" || payload.outcome === "already_processed")) {
    return { ok: true, model: readKaoyanModel(payload.model), already: payload.outcome === "already_processed" };
  }
  const error = rec(payload.error);
  if (!str(error.message)) return unknown;
  return {
    ok: false, status: response.status, code: str(error.code),
    message: str(error.message), cli: readCli(payload.cli),
  };
}
