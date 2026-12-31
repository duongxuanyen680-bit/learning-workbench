import {
  parseAccent,
  ValidationError,
  type AccentHex,
  type UserId,
  type UserData,
  type AccentPreference,
} from "@workbench/domain";
import { asText, type Row } from "./rows";

function asAccent(value: unknown): AccentHex | null {
  if (value === null) {
    return null;
  }
  try {
    return parseAccent(value);
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new Error("Unexpected accent column");
    }
    throw error;
  }
}

async function readAccent(db: D1Database, userId: UserId): Promise<AccentPreference> {
  const row = await db.prepare("SELECT accent FROM users WHERE id = ?").bind(userId).first<Row>();
  if (!row) {
    throw new Error("User is missing");
  }
  return { accent: asAccent(row.accent) };
}

export function preferenceMethods(db: D1Database, userId: UserId) {
  return {
    preference: () => readAccent(db, userId),

    async setAccent(accent) {
      const written = await db.prepare("UPDATE users SET accent = ? WHERE id = ?").bind(accent, userId).run();
      if ((written.meta?.changes ?? 0) > 0) {
        return { accent };
      }
      const stored = await readAccent(db, userId);
      if (stored.accent !== accent) {
        throw new Error("Accent write did not persist");
      }
      return stored;
    },

    async getGoal() {
      const row = await db.prepare("SELECT goal_name, goal_on FROM users WHERE id = ?").bind(userId).first<Row>();
      if (!row || row.goal_name === null || row.goal_on === null) {
        return null;
      }
      return { name: asText(row.goal_name), on: asText(row.goal_on) };
    },

    async putGoal(goal) {
      if (goal.kind === "unset") {
        await db.prepare("UPDATE users SET goal_name = NULL, goal_on = NULL WHERE id = ?").bind(userId).run();
        return null;
      }
      await db.prepare("UPDATE users SET goal_name = ?, goal_on = ? WHERE id = ?").bind(goal.name, goal.on, userId).run();
      return { name: goal.name, on: goal.on };
    },
  } satisfies Partial<UserData>;
}
