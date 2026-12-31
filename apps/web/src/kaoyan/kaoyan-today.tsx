import { useState } from "react";
import { Activity, Sparkline } from "./activity";
import { Icon } from "../ui/icon";
import type { KaoyanCard, KaoyanModel, KaoyanTask } from "../api/kaoyan-model";
import { examOf, labelOf, skillsHref, toneOf } from "./kaoyan-navigation";
import { ExamScopeSwitch } from "./kaoyan-scope";

export function StudyDate({ model }: { model: KaoyanModel }) {
  const date = new Date(model.as_of + "T00:00:00");
  const days = model.days_left;
  return (
    <>
      <time dateTime={model.as_of} title={"数据基准日 " + model.as_of}>
        {Number.isNaN(date.getTime()) ? model.as_of : date.toLocaleDateString("zh-CN", { month: "long", day: "numeric" }) + "　" + date.toLocaleDateString("zh-CN", { weekday: "long" })}
      </time>
      {days !== null ? (
        <span className="ky-days" data-ky-days-left>
          <Icon id="flag" />{days >= 0 ? "距考试 " + days + " 天" : "考试日期已过 " + -days + " 天"}
        </span>
      ) : null}
    </>
  );
}

/** 混有其他卷种时写明这组题各属哪张卷。 */
function examMix(model: KaoyanModel, task: KaoyanTask): string {
  if (!model.examScope?.excluded[task.subject]) return "";
  const members = new Set(task.members);
  const counts = new Map<string, number>();
  for (const item of model.tables[task.subject] ?? []) {
    if (members.has(item.id)) counts.set(examOf(item), (counts.get(examOf(item)) ?? 0) + 1);
  }
  return [...counts].map(([exam, count]) => exam + " " + count).join("、");
}

// 数学库只有题目的更新日期，没有逐次作答记录，不计入当天作答。
const ANSWERED = ["vocab", "major", "reading", "politics"];

function Overview({ model, due, repairs, plan, complete }: {
  model: KaoyanModel; due: number; repairs: number; plan: number; complete: number;
}) {
  const answered = model.trends.subjects.filter((trend) => ANSWERED.includes(trend.subject)).map((trend) => ({
    label: labelOf(model, trend.subject),
    count: trend.series.find((day) => day.date === model.as_of)?.count ?? 0,
  })).filter((row) => row.count > 0);
  return (
    <dl className="study-overview" aria-label="今日进度">
      <div data-ky-overview="due"><dt>今日到期</dt><dd>{due}</dd></div>
      {model.enabled_subjects.includes("vocab") ? (
        <div data-ky-overview="repair"><dt>待回炉</dt><dd>{repairs}</dd></div>
      ) : null}
      <div data-ky-overview="answered">
        <dt>今天已作答</dt>
        <dd>{answered.reduce((sum, row) => sum + row.count, 0)}
          {answered.length ? <small>{answered.map((row) => row.label + " " + row.count).join("、")}</small> : null}
        </dd>
      </div>
      <div data-ky-overview="plan"><dt>计划完成</dt><dd>{plan ? complete + " / " + plan : "未安排"}</dd></div>
    </dl>
  );
}

function TaskRow({ task, plan, model }: { task: KaoyanTask; plan?: boolean; model: KaoyanModel }) {
  const exams = plan ? "" : examMix(model, task);
  const text = (
    <>
      {plan ? <Icon id={task.done ? "tick" : "circle"} /> : (
        <span className={"task-glyph " + toneOf(model, task.subject)}><Icon id={task.subject === "math" ? "math" : task.subject === "reading" ? "book" : "card"} size={20} /></span>
      )}
      <span className="task-name">
        {task.label}
        {!plan && task.reason ? <small>{task.reason}</small> : null}
        {exams ? <small data-ky-exam-mix>卷种：{exams}</small> : null}
      </span>
      {plan ? <small>{task.done ? "已完成" : task.reason.replace(/^已排计划(?:\s*[·•]\s*|\s*)/, "").replace(" · ", "，")}</small> : null}
      {task.members.length ? <Icon id="right" /> : <small>暂无关联条目</small>}
    </>
  );
  return task.members.length ? (
    <a href={skillsHref(task.members, task.label, "today", plan)} className="study-row" data-done={task.done} data-ky-members={task.members.join(",")}>
      {text}
    </a>
  ) : <div className="study-row" data-done={task.done}>{text}</div>;
}

/** 全库里混着别的卷种时，不能只写当前卷种的名字。 */
function cardLabel(model: KaoyanModel, card: KaoyanCard): string {
  if (!model.full && model.examScope?.excluded[card.subject]) return labelOf(model, card.subject) + " / 全部卷种";
  return card.label.replaceAll(" · ", " / ");
}

function subjectTotal(subject: string, count: number) {
  if (subject === "vocab") return "词表共 " + count + " 词";
  if (subject === "reading") return "累计 " + count + " 条";
  if (subject === "writing") return "累计 " + count + " 篇";
  return "已收录 " + count + " 题";
}

function SubjectSummary({ model }: { model: KaoyanModel }) {
  const [expanded, setExpanded] = useState(false);
  const { cards, today } = model;
  return (
    <section className="subject-summary">
      <div className="study-heading">
        <h2>各科概况</h2>
        {cards.length || today.radar.length ? (
          <button className="study-link" type="button" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
            {expanded ? "收起明细" : "查看明细"}<Icon id="right" size={14} />
          </button>
        ) : null}
      </div>
      {!cards.length ? <p className="note">暂无科目记录</p> : null}
      {cards.map((card) => (
        <div key={card.subject} data-ky-card={card.subject}>
          <div className="study-row">
            <span><span className={"ky-dot " + toneOf(model, card.subject)} />{cardLabel(model, card)}</span>
            {card.status === "ok" ? (
              <Sparkline trend={model.trends.subjects.find((trend) => trend.subject === card.subject)} tone={toneOf(model, card.subject)} />
            ) : null}
            <span className="subject-total">
              {card.status === "ok" ? subjectTotal(card.subject, model.tables[card.subject]?.length ?? 0) : card.status === "empty" ? "暂无记录" : card.status}
            </span>
          </div>
          <div className="subject-data" hidden={!expanded}>
            <p className="note">{card.sub} <span className="ky-headline"><span className="ky-num">{card.headline}</span> {card.unit}</span></p>
            {!card.lines.length ? <p className="note">{card.onboard}</p> : null}
            <dl className="ky-lines">
              {card.lines.map((line) => (
                <div key={line.k}>
                  <dt>{line.k}</dt>
                  <dd>{line.members.length ? <a href={skillsHref(line.members, card.label + " / " + line.k, "today")}>{line.v}</a> : line.v}</dd>
                </div>
              ))}
            </dl>
          </div>
        </div>
      ))}
      {expanded && today.radar.length ? (
        <details>
          <summary>待办概览</summary>
          {today.radar.map((row) => {
            const label = row.label + " " + row.count + " " + row.unit;
            return <div key={row.subject + row.label}>{row.members.length ? <a href={skillsHref(row.members, row.label, "today")}>{label}</a> : label}</div>;
          })}
        </details>
      ) : null}
    </section>
  );
}

export function TodayView({ model }: { model: KaoyanModel }) {
  const [allPlans, setAllPlans] = useState(false);
  const available = new Map(model.enabled_subjects.map((id) => [
    id, new Set((model.tables[id] ?? []).map((item) => item.id)),
  ]));
  const prepare = (tasks: KaoyanTask[]) => tasks.filter((task) => available.has(task.subject)).map((task) => ({
    ...task, members: [...new Set(task.members)].filter((id) => available.get(task.subject)?.has(id)),
  }));
  const plan = prepare(model.today.plan);
  const due = prepare(model.today.due);
  const suggested = prepare(model.today.suggested);
  const complete = plan.filter((task) => task.done === true).length;
  const waiting = (model.tables.vocab ?? []).filter((item) => model.repairs[item.id]).map((item) => item.id);
  const repair: KaoyanTask[] = waiting.length ? [{
    id: "repair-vocab", subject: "vocab", label: labelOf(model, "vocab") + "待回炉 " + waiting.length + " 个",
    reason: "首轮没掌握，接着原来那一轮重测", members: waiting, done: null,
  }] : [];
  const focus = [...due, ...repair, ...plan].find((task) => task.done !== true && task.members.length > 0);
  const isPlan = !!focus && plan.includes(focus);
  const words = focus?.subject === "vocab";
  const kind = !focus ? "" : isPlan ? "今日计划" : repair.includes(focus) ? "回炉重测" : "今日到期";
  const otherDue = [...due, ...repair].filter((task) => task !== focus);
  const emptyVocab = model.enabled_subjects.includes("vocab") && !model.tables.vocab?.length;
  const plans = allPlans ? plan : plan.slice(0, 3);
  const remaining = plan.length - complete + due.length + repair.length;
  return (
    <>
      <section className="study-hero" data-ky-priority>
        <div>
          <div className="study-kicker">
            <span className={focus ? toneOf(model, focus.subject) : ""}>
              <Icon id="card" />{focus ? labelOf(model, focus.subject) : "今日复习"}
            </span>
            {focus ? "下一项，" + kind : null}
          </div>
          <h2>{focus ? (words ? focus.members.length + (repair.includes(focus) ? " 个词待回炉" : " 个词待复习") : focus.label)
            : remaining ? "暂无可打开的任务" : plan.length ? "今日计划已完成" : "今天没有到期内容"}</h2>
          {focus ? (
            <div className="study-actions">
              <a className="primary hit" href={skillsHref(focus.members, focus.label, "today", true)}>开始复习 <Icon id="arrow" /></a>
              <a className="ghost hit" href={skillsHref(focus.members, focus.label, "today")}><Icon id="list" />{words ? "查看词表" : "查看清单"}</a>
            </div>
          ) : emptyVocab ? (
            <a className="primary hit" href="#/skills?subject=vocab">录入第一批难词 <Icon id="arrow" /></a>
          ) : <a className="ghost hit" href="#/skills">浏览技能题库 <Icon id="right" /></a>}
        </div>
      </section>
      <Overview model={model} due={due.reduce((sum, task) => sum + task.members.length, 0)} repairs={waiting.length}
        plan={plan.length} complete={complete} />
      <ExamScopeSwitch model={model} />
      <div className="study-columns">
        <section className="study-plans">
          {otherDue.length ? (
            <>
              <div className="study-heading"><h2>其他待办</h2></div>
              {otherDue.map((task) => <TaskRow key={task.id} model={model} task={task} />)}
            </>
          ) : null}
          <div className="study-heading">
            <h2>{plan.length && plan.every((item) => item.subject === "major") ? "专业课计划" : "今日计划"}</h2>
            {plan.length ? (
              <span className="study-progress">
                <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true">
                  <circle cx="10" cy="10" r="8" stroke="var(--line)" />
                  <circle cx="10" cy="10" r="8" stroke="currentColor" pathLength="1" strokeDasharray={complete / plan.length + " 1"} />
                </svg>
                已完成 {complete} / {plan.length}
              </span>
            ) : null}
          </div>
          {!plans.length ? <p className="note">今天没有已保存的计划</p> : null}
          {plans.map((task) => <TaskRow key={task.id} model={model} task={task} plan />)}
          {plan.length > 3 ? (
            <button className="study-link" type="button" aria-expanded={allPlans} onClick={() => setAllPlans(!allPlans)}>
              {allPlans ? "收起" : "查看全部 " + plan.length + " 项计划"}
            </button>
          ) : null}
        </section>
        <Activity model={model} compact />
        <section className="study-suggestions">
          <div className="study-heading">
            <h2>建议复盘</h2>
            <a className="study-link" href="#/weak">查看薄弱点<Icon id="right" size={14} /></a>
          </div>
          {!suggested.length ? <p className="note">暂无建议</p> : null}
          {suggested.map((task) => <TaskRow key={task.id} model={model} task={task} />)}
        </section>
        <SubjectSummary model={model} />
      </div>
    </>
  );
}
