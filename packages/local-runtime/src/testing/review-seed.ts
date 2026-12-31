import {
  DEFAULT_LADDER,
  scheduleForgot,
  scheduleOpen,
  scheduleRemember,
  todayTaipei,
  type CauseKey,
  type Ladder,
  type ReviewItem,
  type ReviewItemId,
  type ReviewLog,
  type ReviewLogId,
  type ReviewResult,
  type ReviewSessionId,
  type Scheduled,
  type SubjectId,
} from "@workbench/domain";

type ReviewSeed = {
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

/** 台北时间当天正午。 */
function instant(day: string, extraMs = 0): number {
  return Date.parse(`${day}T12:00:00+08:00`) + extraMs;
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
