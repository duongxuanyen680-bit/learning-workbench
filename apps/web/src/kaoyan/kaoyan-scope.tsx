import { useRef, useSyncExternalStore } from "react";
import type { KaoyanModel } from "../api/kaoyan-model";
import { useThumb } from "../ui/motion";

type ExamScope = "all" | "current";

const KEY = "workbench.examScope";
const listeners = new Set<() => void>();
let scope: ExamScope | null = null;

function read(): ExamScope {
  if (scope === null) {
    try {
      scope = localStorage.getItem(KEY) === "current" ? "current" : "all";
    } catch {
      scope = "all";
    }
  }
  return scope;
}

function write(next: ExamScope) {
  scope = next;
  try {
    localStorage.setItem(KEY, next);
  } catch {
    // 存储不可用时只在本次打开期间生效。
  }
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useExamScope(): ExamScope {
  return useSyncExternalStore(subscribe, read);
}

/** 换成当前卷种的统计和题目。没有卷种之分的科目原样保留。 */
export function currentExamModel(model: KaoyanModel): KaoyanModel {
  const { examScope } = model;
  if (!examScope) return model;
  const scoped = (subject: string) => subject in examScope.exams;
  // 按科目原位替换，科目顺序不变。
  const swap = <T extends { subject: string }>(all: T[], current: T[]) =>
    all.flatMap((row) => (scoped(row.subject) ? current.filter((next) => next.subject === row.subject) : [row]));
  return {
    ...model,
    full: model,
    cards: swap(model.cards, examScope.cards),
    weaknesses: swap(model.weaknesses, examScope.weaknesses),
    today: {
      ...model.today,
      suggested: swap(model.today.suggested, examScope.suggested),
      radar: swap(model.today.radar, examScope.radar),
    },
    tables: Object.fromEntries(Object.entries(model.tables).map(([subject, items]) => {
      const members = examScope.members[subject];
      if (!members) return [subject, items];
      const kept = new Set(members);
      return [subject, items.filter((item) => kept.has(item.id))];
    })),
  };
}

/** 只有题库混有其他卷种时才出现，两种口径都写明题数。 */
export function ExamScopeSwitch({ model, subject, disabled, onSwitch }: {
  model: KaoyanModel;
  subject?: string;
  disabled?: boolean;
  onSwitch?: () => void;
}) {
  const active = useExamScope();
  const root = useRef<HTMLDivElement>(null);
  useThumb(root, "[aria-pressed=true]");
  const { examScope } = model;
  if (!examScope || (subject !== undefined && !examScope.excluded[subject])) return null;
  const subjects = subject === undefined ? Object.keys(examScope.excluded) : [subject];
  const tables = (model.full ?? model).tables;
  const counts = subjects.map((id) => {
    const total = tables[id]?.length ?? 0;
    return examScope.exams[id] + " " + (total - (examScope.excluded[id] ?? 0)) + " / 全库 " + total;
  });
  return (
    <div className="exam-scope" data-ky-scope={active}>
      <div ref={root} className="seg" role="group" aria-label="统计范围">
        {(["all", "current"] as const).map((value) => (
          <button key={value} type="button" className="ghost hit" aria-pressed={active === value} disabled={disabled}
            data-ky-scope-set={value} onClick={() => {
              if (active === value) return;
              onSwitch?.();
              write(value);
            }}>
            {value === "all" ? "全库" : "当前卷种"}
          </button>
        ))}
      </div>
      <span className="note">{counts.join("，")}{active === "current" ? "。没标卷种的题不计入" : ""}</span>
    </div>
  );
}
