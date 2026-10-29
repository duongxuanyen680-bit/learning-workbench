import { ValidationError, parseRowId } from "./index";

declare const taipeiDateBrand: unique symbol;
declare const reviewItemIdBrand: unique symbol;
declare const reviewLogIdBrand: unique symbol;
declare const reviewSessionIdBrand: unique symbol;
declare const subjectIdBrand: unique symbol;

export type TaipeiDate = string & { readonly [taipeiDateBrand]: true };
export type ReviewItemId = string & { readonly [reviewItemIdBrand]: true };
export type ReviewLogId = string & { readonly [reviewLogIdBrand]: true };
export type ReviewSessionId = string & { readonly [reviewSessionIdBrand]: true };
export type SubjectId = string & { readonly [subjectIdBrand]: true };

export const CAUSE_KEYS = ["forgot", "confused", "incomplete", "other"] as const;
export type CauseKey = (typeof CAUSE_KEYS)[number];
export type ReviewKind = "mistake" | "card";
export type ReviewStatus = "learning" | "mastered";
export type ReviewResult = "remember" | "forgot";

export const DEFAULT_LADDER = [1, 2, 4, 7, 15, 30] as const;
export type Ladder = readonly [number, ...number[]];
export const DEFAULT_DAILY_CAP = 30;
export const REVIEW_FIELDS = ["kind", "intervalDays", "dueOn", "status", "source", "subjectId"] as const;

export const CAUSE_LABELS: Record<CauseKey, string> = {
  forgot: "想不起来",
  confused: "记混了",
  incomplete: "记不全",
  other: "其他",
};

export const UNFILLED_CAUSE_LABEL = "未填";
export const UNFILLED_CAUSE_KEY = "unfilled";

export const CAUSE_DEFINITIONS: Record<CauseKey, string> = {
  forgot: "完全没印象",
  confused: "和另一个知识点弄混",
  incomplete: "记得一部分但缺关键点",
  other: "以上都不是",
};

const TAIPEI_OFFSET_MS = 8 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const MAX_LADDER_STEPS = 12;
const MAX_INTERVAL_DAYS = 3650;
const MAX_DAILY_CAP = 500;
const MAX_SOURCE_LENGTH = 2000;
const CONTROL = /[\u0000-\u001F\u007F-\u009F]/;
const ANSWER_KEYS = new Set(["sessionId", "result", "causeKey"]);
const CREATE_KEYS = new Set(["kind", "source", "subjectId"]);
const LIBRARY_KEYS = new Set(["ladder", "dailyCap"]);

export type LearningItem = {
  status: "learning";
  intervalDays: number;
  dueOn: TaipeiDate;
};

export type MasteredItem = {
  status: "mastered";
  intervalDays: number;
  dueOn: null;
};

export type ReviewItem = {
  id: ReviewItemId;
  kind: ReviewKind;
  source: string | null;
  subjectId: SubjectId | null;
  createdOn: TaipeiDate;
  createdAt: number;
  trashed: boolean;
} & (LearningItem | MasteredItem);

export type ReviewLog = {
  id: ReviewLogId;
  itemId: ReviewItemId;
  subjectId: SubjectId | null;
  createdAt: number;
  taipeiOn: TaipeiDate;
  intervalBefore: number;
  intervalAfter: number;
  statusBefore: ReviewStatus;
  dueBefore: TaipeiDate;
  dueAfter: TaipeiDate | null;
  sessionId: ReviewSessionId;
} & ({ result: "remember"; causeKey: null } | { result: "forgot"; causeKey: CauseKey | null });

export type ReviewLibraryView = {
  ladder: number[];
  dailyCap: number;
  today: TaipeiDate;
  fields: typeof REVIEW_FIELDS;
  causeLabels: Record<CauseKey | "unfilled", string>;
};

export type ReviewLibraryCreated = ReviewLibraryView & { created: boolean };

export type ReviewItemCreate = {
  kind: ReviewKind;
  source: string | null;
  subjectId: SubjectId | null;
};

export type ReviewLibraryPatch = {
  ladder?: Ladder;
  dailyCap?: number;
};

export type ReviewAnswer = {
  sessionId: ReviewSessionId;
  result: ReviewResult;
  causeKey: CauseKey | null;
};

export type Scheduled =
  | { status: "learning"; intervalDays: number; dueOn: TaipeiDate }
  | { status: "mastered"; intervalDays: number; dueOn: null };

export type ReviewSummary = {
  activity: { date: string; remember: number; forgot: number }[];
  streaks: { current: number; longest: number };
  dueBySubject: { subjectId: string | null; due: number }[];
  causeGroups: { key: string; label: string; count: number }[];
};

export type ReviewQueue = {
  items: ReviewItem[];
  deferredCount: number;
};

export type ReviewSeed = {
  today: string;
  firstDay: string;
  dayCount: number;
  subjects: string[];
  subjectRows: { id: string; name: string; nameKey: string; colorSeq: number }[];
  items: ReviewItem[];
  logs: ReviewLog[];
  events: { type: string; itemId: string }[];
  boundaries: {
    utc155959: { at: number; taipei: string };
    utc160000: { at: number; taipei: string };
  };
};

function readRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new ValidationError("Invalid review answer");
  }
  return value as Record<string, unknown>;
}

function codePointLength(value: string): number {
  return Array.from(value).length;
}

function isCauseKey(value: string): value is CauseKey {
  return CAUSE_KEYS.some((key) => key === value);
}

function utcMidnight(day: string): number {
  const match = DATE_PATTERN.exec(day);
  if (!match) {
    throw new ValidationError("Invalid date");
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const date = Number(match[3]);
  const utc = Date.UTC(year, month - 1, date);
  const check = new Date(utc);
  if (check.getUTCFullYear() !== year || check.getUTCMonth() !== month - 1 || check.getUTCDate() !== date) {
    throw new ValidationError("Invalid date");
  }
  return utc;
}

export function todayTaipei(nowMs: number): TaipeiDate {
  const day = new Date(nowMs + TAIPEI_OFFSET_MS).toISOString().slice(0, 10);
  if (!DATE_PATTERN.test(day)) {
    throw new ValidationError("Invalid clock");
  }
  return day as TaipeiDate;
}

export function addTaipeiDays(day: TaipeiDate, days: number): TaipeiDate {
  if (!Number.isInteger(days)) {
    throw new ValidationError("Invalid date");
  }
  return new Date(utcMidnight(day) + days * DAY_MS).toISOString().slice(0, 10) as TaipeiDate;
}

function dayNumber(day: string): number {
  return Math.floor(utcMidnight(day) / DAY_MS);
}

export function causeLabelMap(): Record<CauseKey | "unfilled", string> {
  return {
    forgot: CAUSE_LABELS.forgot,
    confused: CAUSE_LABELS.confused,
    incomplete: CAUSE_LABELS.incomplete,
    other: CAUSE_LABELS.other,
    unfilled: UNFILLED_CAUSE_LABEL,
  };
}

export function libraryView(ladder: Ladder, dailyCap: number, nowMs: number): ReviewLibraryView {
  return {
    ladder: [...ladder],
    dailyCap,
    today: todayTaipei(nowMs),
    fields: REVIEW_FIELDS,
    causeLabels: causeLabelMap(),
  };
}

export function parseLadder(value: unknown): Ladder {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_LADDER_STEPS) {
    throw new ValidationError("Invalid ladder");
  }
  const steps: number[] = [];
  let previous = 0;
  for (const step of value) {
    if (typeof step !== "number" || !Number.isInteger(step) || step < 1 || step > MAX_INTERVAL_DAYS || step <= previous) {
      throw new ValidationError("Invalid ladder");
    }
    previous = step;
    steps.push(step);
  }
  const [first, ...rest] = steps;
  if (first === undefined) {
    throw new ValidationError("Invalid ladder");
  }
  return [first, ...rest];
}

export function parseDailyCap(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_DAILY_CAP) {
    throw new ValidationError("Invalid daily cap");
  }
  return value;
}

export function parseReviewCreate(value: unknown): ReviewItemCreate {
  const body = readRecord(value);
  for (const key of Object.keys(body)) {
    if (!CREATE_KEYS.has(key)) {
      throw new ValidationError("Invalid review answer");
    }
  }
  if (body.kind !== "mistake" && body.kind !== "card") {
    throw new ValidationError("Invalid review answer");
  }
  let source: string | null = null;
  if (body.source !== null && body.source !== undefined) {
    if (typeof body.source !== "string" || CONTROL.test(body.source) || codePointLength(body.source) > MAX_SOURCE_LENGTH) {
      throw new ValidationError("Invalid review answer");
    }
    source = body.source;
  }
  let subjectId: SubjectId | null = null;
  if (body.subjectId !== null && body.subjectId !== undefined) {
    subjectId = parseRowId(body.subjectId) as SubjectId;
  }
  return { kind: body.kind, source, subjectId };
}

export function parseReviewSubject(value: unknown): SubjectId | null {
  const body = readRecord(value);
  if (Object.keys(body).length !== 1 || !("subjectId" in body)) {
    throw new ValidationError("Invalid review answer");
  }
  if (body.subjectId === null) {
    return null;
  }
  return parseRowId(body.subjectId) as SubjectId;
}

export function parseLibraryPatch(value: unknown): ReviewLibraryPatch {
  const body = readRecord(value);
  for (const key of Object.keys(body)) {
    if (!LIBRARY_KEYS.has(key)) {
      throw new ValidationError("Invalid review answer");
    }
  }
  const patch: ReviewLibraryPatch = {};
  if ("ladder" in body) {
    patch.ladder = parseLadder(body.ladder);
  }
  if ("dailyCap" in body) {
    patch.dailyCap = parseDailyCap(body.dailyCap);
  }
  if (patch.ladder === undefined && patch.dailyCap === undefined) {
    throw new ValidationError("Invalid review answer");
  }
  return patch;
}

export function parseAnswer(value: unknown): ReviewAnswer {
  const body = readRecord(value);
  for (const key of Object.keys(body)) {
    if (!ANSWER_KEYS.has(key)) {
      throw new ValidationError("Invalid review answer");
    }
  }
  if (typeof body.sessionId !== "string" || (body.result !== "remember" && body.result !== "forgot")) {
    throw new ValidationError("Invalid review answer");
  }
  let causeKey: CauseKey | null = null;
  if ("causeKey" in body && body.causeKey !== null) {
    if (typeof body.causeKey !== "string" || !isCauseKey(body.causeKey)) {
      throw new ValidationError("Invalid cause");
    }
    causeKey = body.causeKey;
  }
  if (body.result === "remember" && causeKey !== null) {
    throw new ValidationError("Cause requires forgot");
  }
  return { sessionId: parseRowId(body.sessionId) as ReviewSessionId, result: body.result, causeKey };
}

export function parseUndo(value: unknown): { sessionId: ReviewSessionId; logId: ReviewLogId } {
  const body = readRecord(value);
  if (typeof body.sessionId !== "string" || typeof body.logId !== "string") {
    throw new ValidationError("Invalid review answer");
  }
  return {
    sessionId: parseRowId(body.sessionId) as ReviewSessionId,
    logId: parseRowId(body.logId) as ReviewLogId,
  };
}

export function scheduleOpen(ladder: Ladder, today: TaipeiDate): Extract<Scheduled, { status: "learning" }> {
  return { status: "learning", intervalDays: ladder[0], dueOn: addTaipeiDays(today, 1) };
}

export function scheduleForgot(ladder: Ladder, today: TaipeiDate): Extract<Scheduled, { status: "learning" }> {
  return scheduleOpen(ladder, today);
}

export function scheduleRemember(intervalDays: number, ladder: Ladder, today: TaipeiDate): Scheduled {
  const index = ladder.indexOf(intervalDays);
  const next = index >= 0 ? ladder[index + 1] : ladder.find((step) => step > intervalDays);
  if (next === undefined) {
    return { status: "mastered", intervalDays, dueOn: null };
  }
  return { status: "learning", intervalDays: next, dueOn: addTaipeiDays(today, next) };
}

export function dueItems(items: readonly ReviewItem[], today: TaipeiDate): ReviewItem[] {
  const todayNumber = dayNumber(today);
  return items
    .filter((item): item is ReviewItem & LearningItem => {
      return item.status === "learning" && !item.trashed && dayNumber(item.dueOn) <= todayNumber;
    })
    .sort((left, right) => {
      const byDue = dayNumber(left.dueOn) - dayNumber(right.dueOn);
      if (byDue !== 0) {
        return byDue;
      }
      if (left.createdAt !== right.createdAt) {
        return left.createdAt - right.createdAt;
      }
      if (left.id < right.id) {
        return -1;
      }
      if (left.id > right.id) {
        return 1;
      }
      return 0;
    });
}

export function takeQueue(
  items: readonly ReviewItem[],
  today: TaipeiDate,
  dailyCap: number,
  logs: readonly Pick<ReviewLog, "taipeiOn">[],
): ReviewQueue {
  const due = dueItems(items, today);
  let used = 0;
  for (const log of logs) {
    if (log.taipeiOn === today) {
      used += 1;
    }
  }
  const remaining = Math.max(0, dailyCap - used);
  const admitted = Math.min(remaining, due.length);
  return { items: due.slice(0, admitted), deferredCount: due.length - admitted };
}

export function activity(
  logs: readonly Pick<ReviewLog, "taipeiOn" | "result">[],
  today: TaipeiDate,
): ReviewSummary["activity"] {
  const rows = new Map<string, { date: string; remember: number; forgot: number }>();
  for (const log of logs) {
    if (log.taipeiOn > today) {
      continue;
    }
    const row = rows.get(log.taipeiOn) ?? { date: log.taipeiOn, remember: 0, forgot: 0 };
    if (log.result === "remember") {
      row.remember += 1;
    } else {
      row.forgot += 1;
    }
    rows.set(log.taipeiOn, row);
  }
  return [...rows.values()].sort((left, right) => (left.date < right.date ? -1 : left.date > right.date ? 1 : 0));
}

export function streaks(logs: readonly Pick<ReviewLog, "taipeiOn">[], today: TaipeiDate): ReviewSummary["streaks"] {
  const days = new Set<string>();
  for (const log of logs) {
    if (log.taipeiOn <= today) {
      days.add(log.taipeiOn);
    }
  }
  const sorted = [...days].sort();
  let longest = 0;
  let run = 0;
  let previous: string | null = null;
  for (const day of sorted) {
    if (previous !== null && addTaipeiDays(previous as TaipeiDate, 1) === day) {
      run += 1;
    } else {
      run = 1;
    }
    if (run > longest) {
      longest = run;
    }
    previous = day;
  }
  let current = 0;
  let cursor = days.has(today) ? today : addTaipeiDays(today, -1);
  while (days.has(cursor)) {
    current += 1;
    cursor = addTaipeiDays(cursor, -1);
  }
  return { current, longest };
}

export function dueBySubject(items: readonly ReviewItem[], today: TaipeiDate): ReviewSummary["dueBySubject"] {
  const counts = new Map<string | null, number>();
  for (const item of dueItems(items, today)) {
    counts.set(item.subjectId, (counts.get(item.subjectId) ?? 0) + 1);
  }
  return [...counts.entries()]
    .map(([subjectId, due]) => ({ subjectId, due }))
    .sort((left, right) => {
      if (left.subjectId === right.subjectId) {
        return 0;
      }
      if (left.subjectId === null) {
        return 1;
      }
      if (right.subjectId === null) {
        return -1;
      }
      return left.subjectId < right.subjectId ? -1 : 1;
    });
}

function labelForGroup(key: string): string {
  if (key === UNFILLED_CAUSE_KEY) {
    return UNFILLED_CAUSE_LABEL;
  }
  if (isCauseKey(key)) {
    return CAUSE_LABELS[key];
  }
  return UNFILLED_CAUSE_LABEL;
}

export function causeGroups(logs: readonly Pick<ReviewLog, "result" | "causeKey">[]): ReviewSummary["causeGroups"] {
  const counts = new Map<string, number>();
  for (const log of logs) {
    if (log.result !== "forgot") {
      continue;
    }
    const key = log.causeKey ?? UNFILLED_CAUSE_KEY;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const order = [...CAUSE_KEYS, UNFILLED_CAUSE_KEY];
  return order
    .filter((key) => (counts.get(key) ?? 0) > 0)
    .map((key) => ({
      key,
      label: labelForGroup(key),
      count: counts.get(key) ?? 0,
    }));
}

export function summarize(items: readonly ReviewItem[], logs: readonly ReviewLog[], today: TaipeiDate): ReviewSummary {
  return {
    activity: activity(logs, today),
    streaks: streaks(logs, today),
    dueBySubject: dueBySubject(items, today),
    causeGroups: causeGroups(logs),
  };
}

function applySchedule(item: ReviewItem, scheduled: Scheduled): ReviewItem {
  if (scheduled.status === "mastered") {
    return {
      id: item.id,
      kind: item.kind,
      source: item.source,
      subjectId: item.subjectId,
      createdOn: item.createdOn,
      createdAt: item.createdAt,
      trashed: item.trashed,
      status: "mastered",
      intervalDays: scheduled.intervalDays,
      dueOn: null,
    };
  }
  return {
    id: item.id,
    kind: item.kind,
    source: item.source,
    subjectId: item.subjectId,
    createdOn: item.createdOn,
    createdAt: item.createdAt,
    trashed: item.trashed,
    status: "learning",
    intervalDays: scheduled.intervalDays,
    dueOn: scheduled.dueOn,
  };
}

export function buildReviewSeed(): ReviewSeed {
  const ladder: Ladder = [...DEFAULT_LADDER];
  const items = new Map<string, ReviewItem>();
  const logs: ReviewLog[] = [];
  const events: { type: string; itemId: string }[] = [];
  let logCounter = 0;

  function create(id: string, on: string, subjectId: string | null): ReviewItem {
    const createdAt = instant(on);
    const today = todayTaipei(createdAt);
    const opened = scheduleOpen(ladder, today);
    const item: ReviewItem = {
      id: id as ReviewItemId,
      kind: "mistake",
      source: null,
      subjectId: subjectId as SubjectId | null,
      createdOn: today,
      createdAt,
      trashed: false,
      status: "learning",
      intervalDays: opened.intervalDays,
      dueOn: opened.dueOn,
    };
    items.set(id, item);
    return item;
  }

  function answer(id: string, on: string, result: ReviewResult, causeKey: CauseKey | null): ReviewLog {
    const item = items.get(id);
    if (!item || item.trashed || item.status !== "learning") {
      throw new Error("Seed answer on inactive item");
    }
    const createdAt = instant(on, logCounter * 1000);
    const today = todayTaipei(createdAt);
    const scheduled = result === "forgot" ? scheduleForgot(ladder, today) : scheduleRemember(item.intervalDays, ladder, today);
    logCounter += 1;
    const log: ReviewLog =
      result === "forgot"
        ? {
            id: `log_seed_${logCounter}` as ReviewLogId,
            itemId: item.id,
            subjectId: item.subjectId,
            createdAt,
            taipeiOn: today,
            result,
            intervalBefore: item.intervalDays,
            intervalAfter: scheduled.intervalDays,
            statusBefore: item.status,
            dueBefore: item.dueOn,
            dueAfter: scheduled.dueOn,
            causeKey,
            sessionId: "sess_seed" as ReviewSessionId,
          }
        : {
            id: `log_seed_${logCounter}` as ReviewLogId,
            itemId: item.id,
            subjectId: item.subjectId,
            createdAt,
            taipeiOn: today,
            result,
            intervalBefore: item.intervalDays,
            intervalAfter: scheduled.intervalDays,
            statusBefore: item.status,
            dueBefore: item.dueOn,
            dueAfter: scheduled.dueOn,
            causeKey: null,
            sessionId: "sess_seed" as ReviewSessionId,
          };
    logs.push(log);
    items.set(id, applySchedule(item, scheduled));
    return log;
  }

  function graduate(id: string, on: string): void {
    for (let step = 0; step < 8; step += 1) {
      const item = items.get(id);
      if (!item || item.status === "mastered") {
        return;
      }
      answer(id, on, "remember", null);
    }
    throw new Error("Seed did not graduate");
  }

  create("item_overdue", "2026-08-29", "subj_seed_1");
  answer("item_overdue", "2026-08-29", "forgot", "forgot");

  create("item_same_day", "2026-09-15", "subj_seed_1");
  answer("item_same_day", "2026-09-15", "remember", null);
  answer("item_same_day", "2026-09-15", "forgot", "incomplete");

  create("item_blank_cause", "2026-09-20", "subj_seed_2");
  answer("item_blank_cause", "2026-09-20", "forgot", null);

  create("item_moved_subject", "2026-09-01", "subj_seed_1");
  answer("item_moved_subject", "2026-09-01", "forgot", "confused");
  const moved = items.get("item_moved_subject");
  if (!moved || moved.status !== "learning") {
    throw new Error("Seed move missed");
  }
  items.set("item_moved_subject", { ...moved, subjectId: "subj_seed_2" as SubjectId });
  events.push({ type: "subject", itemId: "item_moved_subject" });

  create("item_trashed", "2026-09-10", "subj_seed_1");
  answer("item_trashed", "2026-09-10", "remember", null);
  const trashed = items.get("item_trashed");
  if (!trashed) {
    throw new Error("Seed trash missed");
  }
  items.set("item_trashed", { ...trashed, trashed: true });
  events.push({ type: "trash", itemId: "item_trashed" });
  const hidden = items.get("item_trashed");
  if (!hidden) {
    throw new Error("Seed trash missed");
  }
  items.set("item_trashed", { ...hidden, trashed: false });
  events.push({ type: "restore", itemId: "item_trashed" });

  create("item_purged", "2026-09-05", "subj_seed_2");
  answer("item_purged", "2026-09-05", "remember", null);
  items.delete("item_purged");
  events.push({ type: "purge", itemId: "item_purged" });

  create("item_undone", "2026-10-01", "subj_seed_1");
  const undoneLog = answer("item_undone", "2026-10-01", "remember", null);
  const undone = items.get("item_undone");
  if (!undone || undone.status !== "learning") {
    throw new Error("Seed undo missed");
  }
  items.set("item_undone", {
    ...undone,
    status: "learning",
    intervalDays: undoneLog.intervalBefore,
    dueOn: undoneLog.dueBefore,
  });
  const undoAt = logs.findIndex((log) => log.id === undoneLog.id);
  logs.splice(undoAt, 1);
  events.push({ type: "undo", itemId: "item_undone" });

  create("item_uncategorized", "2026-10-20", null);
  answer("item_uncategorized", "2026-10-27", "remember", null);

  create("item_mastered_a", "2026-09-12", "subj_seed_3");
  create("item_mastered_b", "2026-09-13", "subj_seed_3");
  graduate("item_mastered_a", "2026-09-12");
  graduate("item_mastered_b", "2026-09-13");

  const utc155959 = Date.parse("2026-10-27T15:59:59.000Z");
  const utc160000 = Date.parse("2026-10-27T16:00:00.000Z");
  return {
    today: "2026-10-27",
    firstDay: "2026-08-29",
    dayCount: 60,
    subjects: ["subj_seed_1", "subj_seed_2", "subj_seed_3"],
    subjectRows: [
      { id: "subj_seed_1", name: "种子一", nameKey: "种子一", colorSeq: 0 },
      { id: "subj_seed_2", name: "种子二", nameKey: "种子二", colorSeq: 1 },
      { id: "subj_seed_3", name: "种子三", nameKey: "种子三", colorSeq: 2 },
    ],
    items: [...items.values()].sort((left, right) => (left.id < right.id ? -1 : 1)),
    logs: [...logs].sort((left, right) => left.createdAt - right.createdAt || (left.id < right.id ? -1 : 1)),
    events,
    boundaries: {
      utc155959: { at: utc155959, taipei: todayTaipei(utc155959) },
      utc160000: { at: utc160000, taipei: todayTaipei(utc160000) },
    },
  };
}

function instant(day: string, extraMs = 0): number {
  return utcMidnight(day) + 12 * 60 * 60 * 1000 - TAIPEI_OFFSET_MS + extraMs;
}
