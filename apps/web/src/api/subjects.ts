import { MANUAL_SWATCHES, SUBJECT_COLOR_KEYS, type SubjectPaint, type SubjectPublic } from "@workbench/domain";
import { load, path, send } from "./http";
import { count, listOf, nullable, oneOf, record, shape, text, type Reader } from "./read";

export type SubjectListing = { subjects: SubjectPublic[]; uncategorizedCount: number };
export type ReviewRow = { id: string; source: string | null; subjectId: string | null };

const paintReaders: { [M in SubjectPaint["mode"]]: Reader<Extract<SubjectPaint, { mode: M }>> } = {
  auto: shape({ mode: oneOf(["auto"]), swatch: oneOf(SUBJECT_COLOR_KEYS) }),
  manual: shape({ mode: oneOf(["manual"]), swatch: oneOf(MANUAL_SWATCHES) }),
  default: shape({ mode: oneOf(["default"]) }),
};
const readPaint: Reader<SubjectPaint> = (value) => paintReaders[oneOf(["auto", "manual", "default"])(record(value).mode)](value);
const readListing = shape<SubjectListing>({
  subjects: listOf(shape<SubjectPublic>({ id: text, name: text, colorSeq: count, paint: readPaint, itemCount: count })),
  uncategorizedCount: count,
});
const readItems = shape<{ items: ReviewRow[] }>({
  items: listOf(shape<ReviewRow>({ id: text, source: nullable(text), subjectId: nullable(text) })),
});
const readMoved = shape<{ movedCount: number }>({ movedCount: count });

export function loadSubjects(): Promise<SubjectListing> {
  return load("/api/review/subjects", readListing);
}

export async function createSubject(name: string): Promise<void> {
  await send("/api/review/subjects", { method: "POST", json: { name } });
}

/** color 传 null 恢复自动配色。 */
export async function updateSubject(id: string, patch: { name: string } | { color: string | null }): Promise<void> {
  await send(path`/api/review/subjects/${id}`, { method: "PATCH", json: patch });
}

/** 科目下还有复习行时要先移到不归类。返回移走的行数。 */
export async function deleteSubject(id: string, moveItems: boolean): Promise<number> {
  const moved = await load(path`/api/review/subjects/${id}`, readMoved, { method: "DELETE", query: { moveTo: moveItems ? "none" : null } });
  return moved.movedCount;
}

export async function loadReviewRows(filter: "none" | null): Promise<ReviewRow[]> {
  return (await load("/api/review/items", readItems, { query: { subject: filter } })).items;
}

export async function setReviewSubject(itemId: string, subjectId: string | null): Promise<void> {
  await send(path`/api/review/items/${itemId}`, { method: "PATCH", json: { subjectId } });
}
