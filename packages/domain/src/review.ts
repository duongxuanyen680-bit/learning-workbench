import { addTaipeiDays, dayNumber, todayTaipei, type TaipeiDate } from "./dates";
import { ValidationError } from "./errors";
import { parseRowId } from "./ids";
import { codePointLength, hasControlCharacter, readRecord } from "./values";

declare const reviewItemIdBrand: unique symbol;
declare const reviewLogIdBrand: unique symbol;
declare const reviewSessionIdBrand: unique symbol;
declare const subjectIdBrand: unique symbol;

export type ReviewItemId = string & { readonly [reviewItemIdBrand]: true };
export type ReviewLogId = string & { readonly [reviewLogIdBrand]: true };
export type ReviewSessionId = string & { readonly [reviewSessionIdBrand]: true };
export type SubjectId = string & { readonly [subjectIdBrand]: true };

const CAUSE_KEYS = ["forgot", "confused", "incomplete", "other"] as const;
export type CauseKey = (typeof CAUSE_KEYS)[number];
export type ReviewKind = "mistake" | "card";
export type ReviewStatus = "learning" | "mastered";
export type ReviewResult = "remember" | "forgot";

export const DEFAULT_LADDER = [1, 2, 4, 7, 15, 30] as const;
export type Ladder = readonly [number, ...number[]];
export const DEFAULT_DAILY_CAP = 30;
const REVIEW_FIELDS = ["kind", "intervalDays", "dueOn", "status", "source", "subjectId"] as const;

const CAUSE_LABELS: Record<CauseKey, string> = {
  forgot: "想不起来",
  confused: "记混了",
  incomplete: "记不全",
  other: "其他",
};

const UNFILLED_CAUSE_LABEL = "未填";
const UNFILLED_CAUSE_KEY = "unfilled";

const MAX_LADDER_STEPS = 12;
const MAX_INTERVAL_DAYS = 3650;
const MAX_DAILY_CAP = 500;
const MAX_SOURCE_LENGTH = 2000;
const ANSWER_KEYS = new Set(["sessionId", "result", "causeKey"]);
const CREATE_KEYS = new Set(["kind", "source", "subjectId"]);
const LIBRARY_KEYS = new Set(["ladder", "dailyCap"]);

type LearningItem = {
  status: "learning";
  intervalDays: number;
  dueOn: TaipeiDate;
};

type MasteredItem = {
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

function isCauseKey(value: string): value is CauseKey {
  return CAUSE_KEYS.some((key) => key === value);
}

function causeLabelMap(): Record<CauseKey | "unfilled", string> {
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

function parseDailyCap(value: unknown): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < 1 || value > MAX_DAILY_CAP) {
    throw new ValidationError("Invalid daily cap");
  }
  return value;
}

export function parseReviewCreate(value: unknown): ReviewItemCreate {
  const body = readRecord(value, "Invalid review answer");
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
    if (typeof body.source !== "string" || hasControlCharacter(body.source) || codePointLength(body.source) > MAX_SOURCE_LENGTH) {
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
  const body = readRecord(value, "Invalid review answer");
  if (Object.keys(body).length !== 1 || !("subjectId" in body)) {
    throw new ValidationError("Invalid review answer");
  }
  if (body.subjectId === null) {
    return null;
  }
  return parseRowId(body.subjectId) as SubjectId;
}

export function parseLibraryPatch(value: unknown): ReviewLibraryPatch {
  const body = readRecord(value, "Invalid review answer");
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
  const body = readRecord(value, "Invalid review answer");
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
  const body = readRecord(value, "Invalid review answer");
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

function activity(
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

function streaks(logs: readonly Pick<ReviewLog, "taipeiOn">[], today: TaipeiDate): ReviewSummary["streaks"] {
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

function dueBySubject(items: readonly ReviewItem[], today: TaipeiDate): ReviewSummary["dueBySubject"] {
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

function causeGroups(logs: readonly Pick<ReviewLog, "result" | "causeKey">[]): ReviewSummary["causeGroups"] {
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
