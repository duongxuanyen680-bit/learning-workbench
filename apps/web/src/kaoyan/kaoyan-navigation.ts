import type { KaoyanItem, KaoyanModel } from "../api/kaoyan-model";

const TONES = ["brown", "blue", "green", "orange", "yellow", "red"] as const;

export function toneOf(model: KaoyanModel, subject: string): string {
  const index = model.enabled_subjects.indexOf(subject);
  return "ky-tone-" + TONES[Math.max(0, index) % TONES.length];
}

export function labelOf(model: KaoyanModel, subject: string): string {
  return model.subjectLabels[subject] ?? subject;
}

/** 题目的卷种。数学库没填卷种时，看板给的是科目名。 */
export function examOf(item: KaoyanItem): string {
  const exam = item.fields.exam_label ?? item.fields.exam ?? "";
  return exam === "数学" ? "未标卷种" : exam;
}

type Source = "today" | "weak";

export function skillsHref(members: string[], label: string, from: Source, start = false, origin?: string) {
  const params = new URLSearchParams({ members: members.join(","), label, from });
  if (start) params.set("start", "1");
  if (origin) params.set("origin", origin);
  return "#/skills?" + params;
}

/** 题库里这一科的全部条目。 */
export function subjectSkillsHref(subject: string) {
  return "#/skills?subject=" + encodeURIComponent(subject);
}

export function membersFromHash(hash: string) {
  const query = hash.indexOf("?");
  if (query === -1) return null;
  const params = new URLSearchParams(hash.slice(query + 1));
  const raw = params.get("members");
  if (raw === null) return null;
  const from = params.get("from");
  const origin = params.get("origin");
  const weak = from === "weak";
  return {
    item: params.get("item"),
    members: raw.split(",").filter(Boolean),
    label: params.get("label") ?? "",
    source: weak ? "薄弱点" : from === "today" ? "今天" : "已筛选条目",
    back: weak ? "#/weak" + (origin ? "?subject=" + encodeURIComponent(origin.split("-")[0]) + "&origin=" + encodeURIComponent(origin) : "") : from === "today" ? "#/today" : null,
    start: from === "today" && params.get("start") === "1",
  };
}
