import {
  ConflictError,
  DEFAULT_DAILY_CAP,
  DEFAULT_LADDER,
  ValidationError,
  dueItems,
  libraryView,
  parseLadder,
  parseRowId,
  scheduleForgot,
  scheduleOpen,
  scheduleRemember,
  summarize,
  takeQueue,
  todayTaipei,
  type CauseKey,
  type Ladder,
  type ReviewAnswer,
  type ReviewItem,
  type ReviewItemCreate,
  type ReviewItemId,
  type ReviewKind,
  type ReviewLibraryCreated,
  type ReviewLibraryPatch,
  type ReviewLibraryView,
  type ReviewLog,
  type ReviewLogId,
  type ReviewQueue,
  type ReviewResult,
  type ReviewSessionId,
  type ReviewStatus,
  type ReviewSummary,
  type SubjectId,
  type TaipeiDate,
  type UserId,
} from "@workbench/domain";
import { asInt, asText, type Row } from "./sql";

type LibraryRow = {
  ladder: Ladder;
  dailyCap: number;
};

type SessionRow = {
  id: ReviewSessionId;
  lastLogId: ReviewLogId | null;
};

function dayOf(value: unknown): TaipeiDate {
  if (typeof value !== "string" || !/^(\d{4})-(\d{2})-(\d{2})$/.test(value)) {
    throw new Error("Unexpected review date");
  }
  return value as TaipeiDate;
}

function kindOf(value: unknown): ReviewKind {
  if (value === "mistake" || value === "card") {
    return value;
  }
  throw new Error("Unexpected review kind");
}

function statusOf(value: unknown): ReviewStatus {
  if (value === "learning" || value === "mastered") {
    return value;
  }
  throw new Error("Unexpected review status");
}

function resultOf(value: unknown): ReviewResult {
  if (value === "remember" || value === "forgot") {
    return value;
  }
  throw new Error("Unexpected review result");
}

function causeOf(value: unknown): CauseKey | null {
  if (value === null) {
    return null;
  }
  if (value === "forgot" || value === "confused" || value === "incomplete" || value === "other") {
    return value;
  }
  throw new Error("Unexpected cause");
}

function subjectOf(value: unknown): SubjectId | null {
  if (value === null) {
    return null;
  }
  return parseRowId(value) as SubjectId;
}

function itemFrom(row: Row): ReviewItem {
  const shared = {
    id: parseRowId(row.id) as ReviewItemId,
    kind: kindOf(row.kind),
    source: row.source === null ? null : asText(row.source),
    subjectId: subjectOf(row.subject_id),
    createdOn: dayOf(row.created_on),
    createdAt: asInt(row.created_at),
    trashed: row.trashed_at !== null,
    intervalDays: asInt(row.interval_days),
  };
  const status = statusOf(row.status);
  if (status === "mastered") {
    if (row.due_on !== null) {
      throw new Error("Mastered review item has a due date");
    }
    return { ...shared, status, dueOn: null };
  }
  if (row.due_on === null) {
    throw new Error("Learning review item is missing a due date");
  }
  return { ...shared, status, dueOn: dayOf(row.due_on) };
}

function logFrom(row: Row): ReviewLog {
  const result = resultOf(row.result);
  const causeKey = causeOf(row.cause_key);
  const shared = {
    id: parseRowId(row.id) as ReviewLogId,
    itemId: parseRowId(row.item_id) as ReviewItemId,
    subjectId: subjectOf(row.subject_id),
    createdAt: asInt(row.created_at),
    taipeiOn: dayOf(row.taipei_on),
    intervalBefore: asInt(row.interval_before),
    intervalAfter: asInt(row.interval_after),
    statusBefore: statusOf(row.status_before),
    dueBefore: dayOf(row.due_before),
    dueAfter: row.due_after === null ? null : dayOf(row.due_after),
    sessionId: parseRowId(row.session_id) as ReviewSessionId,
  };
  if (result === "remember") {
    if (causeKey !== null) {
      throw new Error("Remember log has a cause");
    }
    return { ...shared, result, causeKey: null };
  }
  return { ...shared, result, causeKey };
}

function learningFrom(item: ReviewItem, intervalDays: number, dueOn: TaipeiDate): ReviewItem {
  return {
    id: item.id,
    kind: item.kind,
    source: item.source,
    subjectId: item.subjectId,
    createdOn: item.createdOn,
    createdAt: item.createdAt,
    trashed: item.trashed,
    status: "learning",
    intervalDays,
    dueOn,
  };
}

function masteredFrom(item: ReviewItem, intervalDays: number): ReviewItem {
  return {
    id: item.id,
    kind: item.kind,
    source: item.source,
    subjectId: item.subjectId,
    createdOn: item.createdOn,
    createdAt: item.createdAt,
    trashed: item.trashed,
    status: "mastered",
    intervalDays,
    dueOn: null,
  };
}

export function reviewMethods(db: D1Database, userId: UserId, now: () => number) {
  async function readLibrary(): Promise<LibraryRow | null> {
    const row = await db
      .prepare("SELECT ladder_json, daily_cap FROM review_libraries WHERE user_id = ?")
      .bind(userId)
      .first<Row>();
    if (!row) {
      return null;
    }
    const parsed: unknown = JSON.parse(asText(row.ladder_json));
    return { ladder: parseLadder(parsed), dailyCap: asInt(row.daily_cap) };
  }

  async function readItem(id: string): Promise<ReviewItem | null> {
    const row = await db
      .prepare(
        `SELECT id, kind, interval_days, due_on, status, source, subject_id, created_on, created_at, trashed_at
         FROM review_items WHERE user_id = ? AND id = ?`,
      )
      .bind(userId, parseRowId(id))
      .first<Row>();
    return row ? itemFrom(row) : null;
  }

  // shortcut: list loads every review row for the user. Add a cursor when a library can pass a few hundred.
  async function listItems(uncategorized = false): Promise<ReviewItem[]> {
    const filter = uncategorized
      ? `AND (
           subject_id IS NULL
           OR NOT EXISTS (
             SELECT 1 FROM review_subjects AS owned
             WHERE owned.user_id = review_items.user_id AND owned.id = review_items.subject_id
           )
         )`
      : "";
    const result = await db
      .prepare(
        `SELECT id, kind, interval_days, due_on, status, source, subject_id, created_on, created_at, trashed_at
         FROM review_items WHERE user_id = ? ${filter} ORDER BY id ASC`,
      )
      .bind(userId)
      .all<Row>();
    return result.results.map(itemFrom);
  }

  async function subjectOwned(subjectId: SubjectId): Promise<boolean> {
    const row = await db
      .prepare("SELECT 1 AS ok FROM review_subjects WHERE user_id = ? AND id = ?")
      .bind(userId, subjectId)
      .first();
    return row !== null;
  }

  async function requireOwnedSubject(subjectId: SubjectId | null): Promise<void> {
    if (subjectId === null || (await subjectOwned(subjectId))) {
      return;
    }
    throw new ValidationError("Subject was not found", "subject_not_found");
  }

  function taken(error: unknown): boolean {
    return error instanceof Error && error.message.includes("UNIQUE");
  }

  async function listLogs(): Promise<ReviewLog[]> {
    const result = await db
      .prepare(
        `SELECT id, item_id, subject_id, created_at, taipei_on, result, interval_before, interval_after,
                status_before, due_before, due_after, cause_key, session_id
         FROM review_logs WHERE user_id = ? ORDER BY created_at ASC, id ASC`,
      )
      .bind(userId)
      .all<Row>();
    return result.results.map(logFrom);
  }

  async function readLog(id: string): Promise<ReviewLog | null> {
    const row = await db
      .prepare(
        `SELECT id, item_id, subject_id, created_at, taipei_on, result, interval_before, interval_after,
                status_before, due_before, due_after, cause_key, session_id
         FROM review_logs WHERE user_id = ? AND id = ?`,
      )
      .bind(userId, parseRowId(id))
      .first<Row>();
    return row ? logFrom(row) : null;
  }

  async function readSession(): Promise<SessionRow | null> {
    const row = await db.prepare("SELECT id, last_log_id FROM review_sessions WHERE user_id = ?").bind(userId).first<Row>();
    if (!row) {
      return null;
    }
    return {
      id: parseRowId(row.id) as ReviewSessionId,
      lastLogId: row.last_log_id === null ? null : (parseRowId(row.last_log_id) as ReviewLogId),
    };
  }

  function libraryAt(row: LibraryRow): ReviewLibraryView {
    return libraryView(row.ladder, row.dailyCap, now());
  }

  async function requireActiveSession(sessionId: ReviewSessionId): Promise<SessionRow> {
    const session = await readSession();
    if (!session || session.id !== sessionId) {
      throw new ConflictError("Review session is stale");
    }
    return session;
  }

  async function writeSchedule(item: ReviewItem): Promise<void> {
    await db
      .prepare(
        `UPDATE review_items SET interval_days = ?, due_on = ?, status = ?
         WHERE user_id = ? AND id = ?`,
      )
      .bind(item.intervalDays, item.dueOn, item.status, userId, item.id)
      .run();
  }

  return {
    async ensureReviewLibrary(): Promise<ReviewLibraryCreated> {
      const existing = await readLibrary();
      if (existing) {
        return { ...libraryAt(existing), created: false };
      }
      await db
        .prepare(
          `INSERT INTO review_libraries (user_id, ladder_json, daily_cap)
           VALUES (?, ?, ?)
           ON CONFLICT(user_id) DO NOTHING`,
        )
        .bind(userId, JSON.stringify(DEFAULT_LADDER), DEFAULT_DAILY_CAP)
        .run();
      const stored = await readLibrary();
      if (!stored) {
        throw new Error("Review library did not persist");
      }
      return { ...libraryAt(stored), created: true };
    },

    async getReviewLibrary(): Promise<ReviewLibraryView | null> {
      const stored = await readLibrary();
      return stored ? libraryAt(stored) : null;
    },

    async patchReviewLibrary(patch: ReviewLibraryPatch): Promise<ReviewLibraryView | null> {
      const stored = await readLibrary();
      if (!stored) {
        return null;
      }
      const ladder = patch.ladder ?? stored.ladder;
      const dailyCap = patch.dailyCap ?? stored.dailyCap;
      await db
        .prepare("UPDATE review_libraries SET ladder_json = ?, daily_cap = ? WHERE user_id = ?")
        .bind(JSON.stringify(ladder), dailyCap, userId)
        .run();
      return libraryView(ladder, dailyCap, now());
    },

    async createReviewItem(input: ReviewItemCreate): Promise<ReviewItem | null> {
      const library = await readLibrary();
      if (!library) {
        return null;
      }
      await requireOwnedSubject(input.subjectId);
      const today = todayTaipei(now());
      const opened = scheduleOpen(library.ladder, today);
      const item: ReviewItem = {
        id: parseRowId(crypto.randomUUID()) as ReviewItemId,
        kind: input.kind,
        source: input.source,
        subjectId: input.subjectId,
        createdOn: today,
        createdAt: now(),
        trashed: false,
        status: "learning",
        intervalDays: opened.intervalDays,
        dueOn: opened.dueOn,
      };
      const written = await db
        .prepare(
          `INSERT INTO review_items (
             user_id, id, kind, interval_days, due_on, status, source, subject_id, created_on, created_at, trashed_at
           ) VALUES (?, ?, ?, ?, ?, 'learning', ?, ?, ?, ?, NULL)`,
        )
        .bind(
          userId,
          item.id,
          item.kind,
          item.intervalDays,
          item.dueOn,
          item.source,
          item.subjectId,
          item.createdOn,
          item.createdAt,
        )
        .run();
      if ((written.meta?.changes ?? 0) < 1) {
        throw new Error("Review item did not persist");
      }
      return item;
    },

    async listReviewItems(uncategorized = false): Promise<ReviewItem[]> {
      return listItems(uncategorized);
    },

    async getReviewItem(id: string): Promise<ReviewItem | null> {
      return readItem(id);
    },

    async patchReviewSubject(id: string, subjectId: SubjectId | null): Promise<ReviewItem | null> {
      const item = await readItem(id);
      if (!item) {
        return null;
      }
      await requireOwnedSubject(subjectId);
      await db
        .prepare("UPDATE review_items SET subject_id = ? WHERE user_id = ? AND id = ?")
        .bind(subjectId, userId, item.id)
        .run();
      if (item.status === "mastered") {
        return { ...masteredFrom(item, item.intervalDays), subjectId };
      }
      return { ...learningFrom(item, item.intervalDays, item.dueOn), subjectId };
    },

    async trashReviewItem(id: string): Promise<ReviewItem | null> {
      const item = await readItem(id);
      if (!item) {
        return null;
      }
      if (!item.trashed) {
        await db
          .prepare("UPDATE review_items SET trashed_at = ? WHERE user_id = ? AND id = ? AND trashed_at IS NULL")
          .bind(now(), userId, item.id)
          .run();
      }
      if (item.status === "mastered") {
        return { ...masteredFrom(item, item.intervalDays), trashed: true };
      }
      return { ...learningFrom(item, item.intervalDays, item.dueOn), trashed: true };
    },

    async restoreReviewItem(id: string): Promise<ReviewItem | null> {
      const item = await readItem(id);
      if (!item) {
        return null;
      }
      if (item.trashed) {
        await db
          .prepare("UPDATE review_items SET trashed_at = NULL WHERE user_id = ? AND id = ?")
          .bind(userId, item.id)
          .run();
      }
      if (item.status === "mastered") {
        return { ...masteredFrom(item, item.intervalDays), trashed: false };
      }
      return { ...learningFrom(item, item.intervalDays, item.dueOn), trashed: false };
    },

    async purgeReviewItem(id: string): Promise<boolean> {
      const written = await db.prepare("DELETE FROM review_items WHERE user_id = ? AND id = ?").bind(userId, parseRowId(id)).run();
      return (written.meta?.changes ?? 0) > 0;
    },

    async rejoinReviewItem(id: string): Promise<ReviewItem | null> {
      const item = await readItem(id);
      if (!item) {
        return null;
      }
      if (item.trashed || item.status !== "mastered") {
        throw new ConflictError("Review item is not active");
      }
      const library = await readLibrary();
      if (!library) {
        return null;
      }
      const opened = scheduleOpen(library.ladder, todayTaipei(now()));
      const next = learningFrom(item, opened.intervalDays, opened.dueOn);
      await writeSchedule(next);
      return next;
    },

    async openReviewSession(): Promise<ReviewSessionId> {
      const id = parseRowId(crypto.randomUUID()) as ReviewSessionId;
      const written = await db
        .prepare(
          `INSERT INTO review_sessions (user_id, id, last_log_id)
           VALUES (?, ?, NULL)
           ON CONFLICT(user_id) DO UPDATE SET id = excluded.id, last_log_id = NULL`,
        )
        .bind(userId, id)
        .run();
      if ((written.meta?.changes ?? 0) < 1) {
        throw new Error("Review session did not persist");
      }
      return id;
    },

    // shortcut: one request at a time per user is the tested case. Concurrent answers on the same session can both append.
    async answerReviewItem(id: string, answer: ReviewAnswer): Promise<{ item: ReviewItem; log: ReviewLog } | null> {
      const session = await requireActiveSession(answer.sessionId);
      const item = await readItem(id);
      if (!item) {
        return null;
      }
      if (item.trashed || item.status !== "learning") {
        throw new ConflictError("Review item is not active");
      }
      const library = await readLibrary();
      if (!library) {
        return null;
      }
      const nowMs = now();
      const today = todayTaipei(nowMs);
      const scheduled =
        answer.result === "forgot" ? scheduleForgot(library.ladder, today) : scheduleRemember(item.intervalDays, library.ladder, today);
      const next = scheduled.status === "mastered" ? masteredFrom(item, scheduled.intervalDays) : learningFrom(item, scheduled.intervalDays, scheduled.dueOn);
      const shared = {
        id: parseRowId(crypto.randomUUID()) as ReviewLogId,
        itemId: item.id,
        subjectId: item.subjectId,
        createdAt: nowMs,
        taipeiOn: today,
        intervalBefore: item.intervalDays,
        intervalAfter: scheduled.intervalDays,
        statusBefore: item.status,
        dueBefore: item.dueOn,
        dueAfter: scheduled.dueOn,
        sessionId: session.id,
      };
      const log: ReviewLog =
        answer.result === "forgot"
          ? { ...shared, result: "forgot", causeKey: answer.causeKey }
          : { ...shared, result: "remember", causeKey: null };
      await db.batch([
        db
          .prepare(
            `INSERT INTO review_logs (
               user_id, id, item_id, subject_id, created_at, taipei_on, result,
               interval_before, interval_after, status_before, due_before, due_after, cause_key, session_id
             ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          )
          .bind(
            userId,
            log.id,
            log.itemId,
            log.subjectId,
            log.createdAt,
            log.taipeiOn,
            log.result,
            log.intervalBefore,
            log.intervalAfter,
            log.statusBefore,
            log.dueBefore,
            log.dueAfter,
            log.causeKey,
            log.sessionId,
          ),
        db
          .prepare("UPDATE review_items SET interval_days = ?, due_on = ?, status = ? WHERE user_id = ? AND id = ?")
          .bind(next.intervalDays, next.dueOn, next.status, userId, next.id),
        db.prepare("UPDATE review_sessions SET last_log_id = ? WHERE user_id = ? AND id = ?").bind(log.id, userId, session.id),
      ]);
      return { item: next, log };
    },

    async listReviewLogs(): Promise<ReviewLog[]> {
      return listLogs();
    },

    async undoReview(sessionId: ReviewSessionId, logId: ReviewLogId): Promise<ReviewItem> {
      const session = await requireActiveSession(sessionId);
      if (session.lastLogId !== logId) {
        throw new ConflictError("Review undo is not the last answer");
      }
      const log = await readLog(logId);
      if (!log) {
        throw new ConflictError("Review undo is not the last answer");
      }
      const item = await readItem(log.itemId);
      if (!item || item.trashed) {
        throw new ConflictError("Review item is not active");
      }
      const next =
        log.statusBefore === "mastered" ? masteredFrom(item, log.intervalBefore) : learningFrom(item, log.intervalBefore, log.dueBefore);
      await db.batch([
        db
          .prepare("UPDATE review_items SET interval_days = ?, due_on = ?, status = ? WHERE user_id = ? AND id = ?")
          .bind(next.intervalDays, next.dueOn, next.status, userId, next.id),
        db.prepare("DELETE FROM review_logs WHERE user_id = ? AND id = ?").bind(userId, log.id),
        db.prepare("UPDATE review_sessions SET last_log_id = NULL WHERE user_id = ? AND id = ?").bind(userId, session.id),
      ]);
      return next;
    },

    async reviewSummary(): Promise<ReviewSummary | null> {
      const library = await readLibrary();
      if (!library) {
        return null;
      }
      return summarize(await listItems(), await listLogs(), todayTaipei(now()));
    },

    async reviewQueue(): Promise<ReviewQueue | null> {
      const library = await readLibrary();
      if (!library) {
        return null;
      }
      const today = todayTaipei(now());
      return takeQueue(await listItems(), today, library.dailyCap, await listLogs());
    },

    async reviewDue(): Promise<ReviewItem[] | null> {
      const library = await readLibrary();
      if (!library) {
        return null;
      }
      return dueItems(await listItems(), todayTaipei(now()));
    },

    async listSubjects(): Promise<{
      subjects: { id: string; name: string; colorSeq: number; color: string | null; itemCount: number }[];
      uncategorizedCount: number;
    }> {
      const listed = await db
        .prepare(
          `SELECT id, name, color_seq, color,
                  (SELECT COUNT(*) FROM review_items
                   WHERE review_items.user_id = review_subjects.user_id
                     AND review_items.subject_id = review_subjects.id) AS item_count
           FROM review_subjects
           WHERE user_id = ?
           ORDER BY color_seq ASC, created_at ASC, id ASC`,
        )
        .bind(userId)
        .all<Row>();
      const bare = await db
        .prepare(
          `SELECT COUNT(*) AS n FROM review_items
           WHERE user_id = ?
             AND (
               subject_id IS NULL
               OR NOT EXISTS (
                 SELECT 1 FROM review_subjects AS owned
                 WHERE owned.user_id = review_items.user_id AND owned.id = review_items.subject_id
               )
             )`,
        )
        .bind(userId)
        .first<Row>();
      return {
        subjects: listed.results.map((row) => ({
          id: parseRowId(row.id),
          name: asText(row.name),
          colorSeq: asInt(row.color_seq),
          color: row.color === null ? null : asText(row.color),
          itemCount: asInt(row.item_count),
        })),
        uncategorizedCount: asInt(bare?.n ?? 0),
      };
    },

    async getSubject(id: string): Promise<{ id: string; name: string; colorSeq: number; color: string | null; itemCount: number } | null> {
      const listed = await this.listSubjects();
      return listed.subjects.find((item) => item.id === parseRowId(id)) ?? null;
    },

    async createSubject(input: { name: string; nameKey: string }): Promise<{ id: string; name: string; colorSeq: number; color: string | null; itemCount: number }> {
      const id = parseRowId(crypto.randomUUID());
      try {
        const written = await db.batch([
          db.prepare("UPDATE users SET created_at = created_at WHERE id = ?").bind(userId),
          db
            .prepare(
              `INSERT INTO review_subjects (user_id, id, name, name_key, color_seq, color, created_at)
               SELECT ?, ?, ?, ?, next_subject_color_seq, NULL, ?
               FROM users WHERE id = ?`,
            )
            .bind(userId, id, input.name, input.nameKey, now(), userId),
          db.prepare("UPDATE users SET next_subject_color_seq = next_subject_color_seq + 1 WHERE id = ?").bind(userId),
        ]);
        if ((written[1]?.meta?.changes ?? 0) < 1) {
          throw new Error("Subject did not persist");
        }
      } catch (error) {
        if (taken(error)) {
          throw new ConflictError("Subject name is taken");
        }
        throw error;
      }
      const stored = await this.getSubject(id);
      if (!stored) {
        throw new Error("Subject did not persist");
      }
      return stored;
    },

    async patchSubject(
      id: string,
      patch: { name?: { name: string; nameKey: string }; color?: string | null },
    ): Promise<{ id: string; name: string; colorSeq: number; color: string | null; itemCount: number } | null> {
      const subjectId = parseRowId(id);
      const current = await this.getSubject(subjectId);
      if (!current) {
        return null;
      }
      if (patch.name === undefined && patch.color === undefined) {
        return current;
      }
      const name = patch.name?.name ?? current.name;
      const nameKey = patch.name?.nameKey;
      const color = patch.color === undefined ? current.color : patch.color;
      try {
        await db.batch([
          db.prepare("UPDATE users SET created_at = created_at WHERE id = ?").bind(userId),
          nameKey === undefined
            ? db
                .prepare("UPDATE review_subjects SET color = ? WHERE user_id = ? AND id = ?")
                .bind(color, userId, subjectId)
            : db
                .prepare("UPDATE review_subjects SET name = ?, name_key = ?, color = ? WHERE user_id = ? AND id = ?")
                .bind(name, nameKey, color, userId, subjectId),
        ]);
      } catch (error) {
        if (taken(error)) {
          throw new ConflictError("Subject name is taken");
        }
        throw error;
      }
      return this.getSubject(subjectId);
    },

    async deleteSubject(id: string, moveToNone: boolean): Promise<{ movedCount: number } | { itemCount: number } | null> {
      const subjectId = parseRowId(id);
      const current = await this.getSubject(subjectId);
      if (!current) {
        return null;
      }
      if (!moveToNone) {
        const removed = await db
          .prepare(
            `DELETE FROM review_subjects
             WHERE user_id = ? AND id = ?
               AND NOT EXISTS (
                 SELECT 1 FROM review_items WHERE user_id = ? AND subject_id = ?
               )`,
          )
          .bind(userId, subjectId, userId, subjectId)
          .run();
        if ((removed.meta?.changes ?? 0) > 0) {
          return { movedCount: 0 };
        }
        const still = await this.getSubject(subjectId);
        if (!still) {
          return null;
        }
        return { itemCount: still.itemCount };
      }
      const written = await db.batch([
        db.prepare("UPDATE users SET created_at = created_at WHERE id = ?").bind(userId),
        db.prepare("UPDATE review_items SET subject_id = NULL WHERE user_id = ? AND subject_id = ?").bind(userId, subjectId),
        db.prepare("DELETE FROM review_subjects WHERE user_id = ? AND id = ?").bind(userId, subjectId),
      ]);
      if ((written[2]?.meta?.changes ?? 0) < 1) {
        return null;
      }
      return { movedCount: written[1]?.meta?.changes ?? 0 };
    },

    async getGoal(): Promise<{ name: string; on: string } | null> {
      const row = await db.prepare("SELECT goal_name, goal_on FROM users WHERE id = ?").bind(userId).first<Row>();
      if (!row || row.goal_name === null || row.goal_on === null) {
        return null;
      }
      return { name: asText(row.goal_name), on: asText(row.goal_on) };
    },

    async putGoal(goal: { kind: "unset" } | { kind: "set"; name: string; on: string }): Promise<{ name: string; on: string } | null> {
      if (goal.kind === "unset") {
        await db.prepare("UPDATE users SET goal_name = NULL, goal_on = NULL WHERE id = ?").bind(userId).run();
        return null;
      }
      await db.prepare("UPDATE users SET goal_name = ?, goal_on = ? WHERE id = ?").bind(goal.name, goal.on, userId).run();
      return { name: goal.name, on: goal.on };
    },
  };
}
