import type { UserId, ObjectStore, UserData } from "@workbench/domain";
import { backlinkMethods } from "./backlinks";
import { blockMethods } from "./blocks";
import { changeMethods } from "./changes";
import { csvMethods } from "./database-csv";
import { propertyMethods } from "./database-properties";
import { databaseRowMethods } from "./database-rows";
import { databaseMethods } from "./databases";
import { exportMethods } from "./export";
import { fileMethods } from "./files";
import { markdownMethods } from "./markdown";
import { moduleMethods } from "./modules";
import { pageMethods } from "./pages";
import { preferenceMethods } from "./preferences";
import { reviewMethods } from "./reviews";
import { searchMethods } from "./search";
import { snapshotMethods } from "./snapshots";
import { subjectMethods } from "./subjects";
import { templateMethods } from "./templates";
import { purgeExpiredPages, trashMethods } from "./trash";

export { purgeExpiredPages };

export function forUser(db: D1Database, userId: UserId, objects: ObjectStore, now: () => number = Date.now): UserData {
  return {
    ...pageMethods(db, userId, now),
    ...changeMethods(db, userId),
    ...trashMethods(db, userId, objects, now),
    ...templateMethods(db, userId, now),
    ...backlinkMethods(db, userId),
    ...snapshotMethods(db, userId, now),
    ...markdownMethods(db, userId, now),
    ...databaseMethods(db, userId, now),
    ...propertyMethods(db, userId, now),
    ...databaseRowMethods(db, userId, now),
    ...csvMethods(db, userId, now),
    ...exportMethods(db, userId, now),
    ...reviewMethods(db, userId, now),
    ...subjectMethods(db, userId, now),
    ...moduleMethods(db, userId),
    ...preferenceMethods(db, userId),
    ...blockMethods(db, userId, now),
    ...fileMethods(db, userId, objects, now),
    ...searchMethods(db, userId),
  };
}
