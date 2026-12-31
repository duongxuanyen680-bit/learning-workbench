import type { KaoyanInspect } from "@workbench/desktop-contract";

type Rec = Record<string, unknown>;

export function rec(value: unknown): Rec {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Rec) : {};
}

export function str(value: unknown): string {
  return typeof value === "string" ? value : typeof value === "number" ? String(value) : "";
}

export function numOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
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

export function readBinding(value: unknown): KaoyanBinding {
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
      inspect: KaoyanInspect;
    };

export type KaoyanTask = {
  id: string;
  subject: string;
  label: string;
  reason: string;
  members: string[];
  done: boolean | null;
};

type KaoyanRadar = { subject: string; label: string; count: number; unit: string; members: string[] };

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

type KaoyanWeaknessBar = {
  label: string;
  count: number;
  denominator: number;
  ratio: number;
  unit: string;
  members: string[];
};

type KaoyanWeakness = {
  subject: string;
  label: string;
  groups: { title: string; note: string; bars: KaoyanWeaknessBar[] }[];
};

type KaoyanWeeklySheet = {
  id: string;
  date: string;
  total: number;
  status: string;
  issues: string[];
  practice_items: { uid: string; section: string; title: string; prompt: string; answer_note: string }[];
};

/** 首轮没掌握、还没回炉的词。session 是那一轮的编号，续做时沿用。 */
type KaoyanRepair = { session: string; date: string };

/** 当前卷种的统计。只有题库混有其他卷种时才有。 */
type KaoyanExamScope = {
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

export function readStatus(value: unknown): KaoyanStatus {
  const body = rec(value);
  if (body.state === "ready") {
    const inspect = rec(body.inspect);
    const subjectStatus: Record<string, string> = {};
    for (const [key, status] of Object.entries(rec(inspect.subject_status))) subjectStatus[key] = str(status);
    const counts: Record<string, number> = {};
    for (const [key, count] of Object.entries(rec(inspect.counts))) counts[key] = numOrZero(count);
    return {
      state: "ready",
      binding: readBinding(body.binding),
      inspect: {
        workspace: str(inspect.workspace),
        as_of: str(inspect.as_of),
        enabled_subjects: strings(inspect.enabled_subjects),
        subject_status: subjectStatus,
        counts,
        weekly_sheets: numOrZero(inspect.weekly_sheets),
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
      count: numOrZero(radar.count),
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
                count: numOrZero(bar.count),
                denominator: numOrZero(bar.denominator),
                ratio: numOrZero(bar.ratio),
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
    excluded: Object.fromEntries(Object.entries(rec(scope.excluded)).map(([subject, count]) => [subject, numOrZero(count)])),
    members: Object.fromEntries(Object.entries(rec(scope.members)).map(([subject, ids]) => [subject, strings(ids)])),
    cards: readCards(scope.cards, enabled),
    weaknesses: readWeaknesses(scope.weaknesses, enabled, labels),
    suggested: list(scope.suggested).map(readTask),
    radar: readRadar(scope.radar),
  };
}

/** 台账由外部脚本生成，可能缺字段，缺的补成空值。 */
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
          return { date: str(cell.date), count: numOrZero(cell.count), subjects: strings(cell.subjects) };
        }),
        streak: numOrZero(activity.streak),
        longest_streak: numOrZero(activity.longest_streak),
        days_last7: numOrZero(activity.days_last7),
        days_last30: numOrZero(activity.days_last30),
      },
      subjects: list(rec(body.trends).subjects)
        .map((value) => {
          const trend = rec(value);
          return {
            subject: str(trend.subject),
            label: str(trend.label),
            note: str(trend.note),
            unit: str(trend.unit),
            series: list(trend.series).map((point) => ({ date: str(rec(point).date), count: numOrZero(rec(point).count) })),
            scores: list(trend.scores).map(readScore),
          };
        })
        .filter((trend) => enabled.includes(trend.subject)),
    },
    weaknesses: readWeaknesses(body.weaknesses, enabled, subjectLabels),
    weekly: {
      status: str(weekly.status),
      cooldown_days: numOrZero(weekly.cooldown_days),
      sheets: list(weekly.sheets).map((value) => {
        const sheet = rec(value);
        return {
          id: str(sheet.id),
          date: str(sheet.date),
          total: numOrZero(sheet.total),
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
