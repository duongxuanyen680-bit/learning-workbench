// 技能页：各科的待办队列和明细。
import { entryFromItem, KaoyanDrawer, type KaoyanDrawerEntry } from "./kaoyan-drawer";
import type { KaoyanWriteContext } from "./kaoyan-writeback";
import type { KaoyanModel, KaoyanItem } from "../api/kaoyan-model";
import { examOf, membersFromHash, labelOf, subjectSkillsHref } from "./kaoyan-navigation";
import { useMemo, useState, useRef, useEffect, useCallback, useLayoutEffect } from "react";
import { SubjectTabs } from "./kaoyan-subject-tabs";
import { ExamScopeSwitch } from "./kaoyan-scope";
import { Icon } from "../ui/icon";
import { VocabEntryForm, PoliticsUpsertForm, MathManifestForm, WeeklySection } from "./kaoyan-forms";

// ---------- 技能题库 ----------

type SortKey = "default" | "date-desc" | "date-asc" | "title";
type DrawerSelection = { kind: "item"; id: string } | { kind: "entry"; entry: KaoyanDrawerEntry };
/** 行号会在写回后变化，题目标识可能有几行相同，两个都记。 */
type QueueEntry = { id: string; key: string };
type ResumeItem = { id: string; keyword: string; statusFilter: string; sort: SortKey; queue: QueueEntry[] | null };

function majorPlanIdFor(model: KaoyanModel, item: KaoyanItem): string | undefined {
  if (item.subject !== "major") return undefined;
  const qid = item.fields.qid;
  if (!qid) return undefined;
  const suffix = "-" + qid;
  for (const task of model.today.plan) {
    if (task.subject !== "major" || !task.members.includes(item.id)) continue;
    if (task.id.startsWith("plan-major-") && task.id.endsWith(suffix)) {
      const extracted = task.id.slice("plan-major-".length, task.id.length - suffix.length);
      if (extracted !== "") return extracted;
    }
  }
  return undefined;
}

// 看板行号会随着外部排序变化，打开的抽屉只跟随原题及版本。
function targetKey(item: KaoyanItem): string {
  const f = item.fields;
  if (item.subject === "major") return JSON.stringify(["major", f.qid, f.version]);
  if (item.subject === "reading") return JSON.stringify(["reading", f.exam, f.year, f.module, f.unit, f.variant, f.item_no]);
  if (item.subject === "vocab") return JSON.stringify(["vocab", item.title]);
  return item.id;
}

/** 混有其他卷种时每题标出卷种，待回炉的词也在列表里看得到。 */
function rowNotes(model: KaoyanModel, row: KaoyanItem): string[] {
  const exam = model.examScope?.excluded[row.subject] ? examOf(row) : "";
  return [exam, model.repairs[row.id] ? "待回炉" : "", ...row.flags].filter((text) => text !== "");
}

export function SkillsView({ model, hash, onModel }: { model: KaoyanModel; hash: string; onModel: (model: KaoyanModel) => void }) {
  const subjects = model.enabled_subjects;
  const memberFilter = useMemo(() => membersFromHash(hash), [hash]);
  const items = useMemo(() => new Map(
    subjects.flatMap((subject) => (model.tables[subject] ?? []).map((item) => [item.id, item] as const)),
  ), [model, subjects]);
  const first = memberFilter?.members.map((id) => items.get(id)).find((item) => item !== undefined);
  const requested = memberFilter?.item && memberFilter.members.includes(memberFilter.item) ? items.get(memberFilter.item) : null;
  const [resume] = useState<ResumeItem | undefined>(() => window.history.state?.reviewItem);
  const initial = (resume && [...items.values()].find((item) => targetKey(item) === resume.id)) ?? requested ?? (memberFilter?.start ? first : null);
  const [tab, setTab] = useState(() => initial?.subject ?? first?.subject ?? new URLSearchParams(hash.split("?")[1]).get("subject") ?? subjects[0] ?? "");
  const [keyword, setKeyword] = useState(resume?.keyword ?? "");
  const [statusFilter, setStatusFilter] = useState(resume?.statusFilter ?? "");
  const [sort, setSort] = useState<SortKey>(resume?.sort ?? "default");
  const [open, setOpen] = useState<DrawerSelection | null>(
    // 抽屉记住题目本身而不是行号，写回后 model 更新时抽屉里的状态、版本随之更新。
    () => initial ? { kind: "item", id: targetKey(initial) } : null,
  );
  // 评分可能让当前题不再符合筛选或换了排序位置。写回后固定原来的题目顺序，关闭题目或改筛选时再恢复。
  const [queue, setQueue] = useState<QueueEntry[] | null>(resume?.queue ?? null);
  const [focused, setFocused] = useState(false);
  const [writing, setWriting] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const currentRow = useRef<HTMLButtonElement | null>(null);
  const weeklyTrigger = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const row = currentRow.current;
    const table = row?.closest(".ky-table-wrap");
    if (!row || !table || table.scrollHeight <= table.clientHeight) return;
    const bounds = row.getBoundingClientRect();
    const viewport = table.getBoundingClientRect();
    if (bounds.bottom > viewport.bottom) table.scrollTop += bounds.bottom - viewport.bottom;
    if (bounds.top < viewport.top) table.scrollTop -= viewport.top - bounds.top;
  }, [open]);

  function openNote(href: string) {
    // 只在当前历史记录中记住筛选和题号，笔记副本不存题库状态。
    if (open?.kind === "item") {
      const reviewItem: ResumeItem = { id: open.id, keyword, statusFilter, sort, queue };
      window.history.replaceState({ ...window.history.state, reviewItem }, "");
    }
    window.location.hash = href;
    window.history.replaceState({ ...window.history.state, fromSkills: true }, "");
  }

  const activeTab = subjects.includes(tab) ? tab : subjects[0] ?? "";
  const rows = model.tables[activeTab] ?? [];
  const statuses = useMemo(() => [...new Set(rows.map((row) => row.status).filter((status) => status !== ""))], [rows]);

  const visible = useMemo(() => {
    if (queue) {
      const byKey = new Map([...items.values()].map((item) => [targetKey(item), item] as const));
      const kept = queue.map(({ id, key }) => {
        const same = items.get(id);
        return same && targetKey(same) === key ? same : byKey.get(key);
      });
      return [...new Set(kept)].filter((item) => item !== undefined);
    }
    const q = keyword.trim().toLowerCase();
    const candidates = memberFilter
      ? [...new Set(memberFilter.members)].map((id) => items.get(id)).filter((item): item is KaoyanItem => item?.subject === activeTab)
      : rows;
    const filtered = candidates.filter((row) => {
      if (statusFilter !== "" && row.status !== statusFilter) return false;
      if (q !== "" && !row.searchText.includes(q)) return false;
      return true;
    });
    if (sort === "date-desc") return [...filtered].sort((a, b) => b.date.localeCompare(a.date));
    if (sort === "date-asc") return [...filtered].sort((a, b) => a.date.localeCompare(b.date));
    if (sort === "title") return [...filtered].sort((a, b) => a.title.localeCompare(b.title, "zh-Hans-CN"));
    return filtered;
  }, [rows, keyword, statusFilter, sort, memberFilter, items, activeTab, queue]);

  const closeDrawer = useCallback(() => {
    if (writing) return;
    restoreFocus.current = (open?.kind === "entry" ? weeklyTrigger.current : currentRow.current) ?? listRef.current;
    setFocused(false);
    setQueue(null);
    setOpen(null);
  }, [writing, open?.kind]);

  // 抽屉卸载、列表重新可见之后才能聚焦。用户已经点到别的控件时，保留他的选择。
  useLayoutEffect(() => {
    const target = restoreFocus.current;
    restoreFocus.current = null;
    if (open || !target || document.activeElement !== document.body) return;
    (target.isConnected ? target : listRef.current)?.focus();
  }, [open]);

  const openItem =
    open?.kind === "item"
      ? [...items.values()].find((item) => targetKey(item) === open.id) ?? null
      : null;
  const entry = open?.kind === "entry" ? open.entry : openItem ? entryFromItem(openItem, labelOf(model, openItem.subject)) : null;
  const write: KaoyanWriteContext | undefined =
    openItem && ["vocab", "major", "reading"].includes(openItem.subject) && model.enabled_subjects.includes(openItem.subject)
      ? { item: openItem, model, planId: majorPlanIdFor(model, openItem), onWritten: (next) => {
          setQueue(visible.map((item) => ({ id: item.id, key: targetKey(item) })));
          onModel(next);
        } }
      : undefined;

  const position = openItem ? visible.findIndex((item) => item.id === openItem.id) : -1;
  const navigate = (offset: number) => {
    const target = visible[position + offset];
    if (target && !writing) setOpen({ kind: "item", id: targetKey(target) });
  };

  return (
    <div className={"ky-skills" + (entry ? " has-drawer" : "") + (entry && focused ? " is-focused" : "")}>
      <div className="ky-skills-head">
        {!model.binding.writable ? (
          <p className="note" role="status" data-ky-read-only>
            考研台账只读。请到<a href="#/settings">设置</a>{model.binding.pending ? "核对上一次写回" : "核对路径和独立副本"}。
          </p>
        ) : null}
        {subjects.length === 0 ? <p className="card">没有启用的科目</p> : null}
        <SubjectTabs model={model} subjects={subjects} active={activeTab} disabled={writing}
          onSelect={(subject) => {
            if (subject === activeTab) return;
            if (memberFilter) {
              window.location.hash = subjectSkillsHref(subject);
              return;
            }
            setQueue(null);
            setOpen(null);
            setTab(subject);
            setStatusFilter("");
            setKeyword("");
          }} />
        <ExamScopeSwitch model={model} subject={activeTab} disabled={writing} onSwitch={() => {
          setQueue(null);
          setOpen(null);
          setStatusFilter("");
        }} />
      </div>
      <div className="ky-skills-main" tabIndex={-1} ref={listRef} inert={writing}
        id="subject-panel" role={activeTab ? "tabpanel" : undefined}
        aria-labelledby={activeTab ? "subject-tab-" + activeTab : undefined}>
        {memberFilter ? (
          <div className="ky-chip" data-ky-member-chip>
            {memberFilter.back ? (
              <a className="ky-origin" href={memberFilter.back}>
                <Icon id="back" />{memberFilter.source} / {memberFilter.label || "复习清单"}
              </a>
            ) : <span>已筛选条目 {memberFilter.label}</span>}
            <a href={subjectSkillsHref(activeTab)} aria-label="清除来源筛选" title="清除来源筛选"><Icon id="close" /></a>
          </div>
        ) : null}
        <div className="ky-filters">
          <label className="ky-search">
            <Icon id="search" />
            <input
              type="search"
              aria-label="搜索题库"
              placeholder={memberFilter ? "搜索当前清单" : "搜索标题、章节或内容"}
              value={keyword}
              onChange={(event) => { setQueue(null); setKeyword(event.currentTarget.value); }}
            />
          </label>
          <select aria-label="按状态筛选" value={statusFilter} onChange={(event) => { setQueue(null); setStatusFilter(event.currentTarget.value); }}>
            <option value="">全部状态</option>
            {statuses.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
          <select aria-label="排序" value={sort} onChange={(event) => { setQueue(null); setSort(event.currentTarget.value as SortKey); }}>
            <option value="default">默认顺序</option>
            <option value="date-desc">日期从新到旧</option>
            <option value="date-asc">日期从旧到新</option>
            <option value="title">按标题</option>
          </select>
        </div>
        <div className="ky-table-wrap">
          <table className="ky-table" data-ky-table>
            <thead>
              <tr>
                <th scope="col">标题（{visible.length}）</th>
                <th scope="col">状态</th>
                <th scope="col">日期</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row: KaoyanItem) => (
                <tr key={row.id} data-ky-row={row.id} aria-current={row.id === openItem?.id || undefined}>
                  <td>
                    <button
                      type="button"
                      className="ky-row-button"
                      onClick={() => setOpen({ kind: "item", id: targetKey(row) })}
                      ref={row.id === openItem?.id ? currentRow : undefined}
                    >
                      {row.title}
                    </button>
                    {rowNotes(model, row).length > 0 ? <span className="note"> {rowNotes(model, row).join("、")}</span> : null}
                  </td>
                  <td>{row.status}</td>
                  <td className="ky-num">{row.date}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {visible.length === 0 ? (
            <div className="ky-empty" role="status">
              <p className="note">没有符合条件的条目</p>
              {keyword || statusFilter ? (
                <button type="button" className="ghost hit" onClick={() => { setQueue(null); setStatusFilter(""); setKeyword(""); }}>
                  清空搜索和状态
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      {entry ? (
        <KaoyanDrawer contentKey={openItem ? targetKey(openItem) : entry.key} entry={entry} onClose={closeDrawer} write={write}
          focused={focused} onFocusChange={setFocused}
          onOpenNote={openNote} onBusy={setWriting} busy={writing} guided={focused || !!memberFilter}
          position={position} count={visible.length} onStep={navigate} back={memberFilter?.back} />
      ) : null}
      <div className="ky-skills-extras" hidden={!!entry} inert={writing}>
        {activeTab === "vocab" ? <VocabEntryForm model={model} onModel={onModel} /> : null}
        {activeTab === "politics" ? <PoliticsUpsertForm model={model} onModel={onModel} /> : null}
        {activeTab === "math" ? <MathManifestForm model={model} onModel={onModel} /> : null}
        <WeeklySection
          model={model}
          onOpen={(entry, trigger) => {
            weeklyTrigger.current = trigger;
            setOpen({ kind: "entry", entry });
          }}
          onModel={onModel}
        />
      </div>
    </div>
  );
}
