import type { KaoyanData } from "./kaoyan-data";
import type { KaoyanModel } from "../api/kaoyan-model";
import { useMemo, useState, useEffect, type ReactNode } from "react";
import { useExamScope, currentExamModel, ExamScopeSwitch } from "./kaoyan-scope";
import { StudyDate, TodayView } from "./kaoyan-today";
import { Icon } from "../ui/icon";
import { SetupGuide } from "./kaoyan-settings";
import { toneOf, skillsHref, subjectSkillsHref } from "./kaoyan-navigation";
import { SubjectDot, SubjectTabs } from "./kaoyan-subject-tabs";
import { Activity } from "./activity";
import { SkillsView } from "./kaoyan-skills";

// ---------- 公共外壳 ----------

function KaoyanShell({
  title,
  data,
  children,
}: {
  title: string;
  data: KaoyanData;
  children: (model: KaoyanModel) => ReactNode;
}) {
  const { load } = data;
  const scope = useExamScope();
  const model = useMemo(
    () => load?.kind !== "ready" ? null : scope === "current" ? currentExamModel(load.model) : load.model,
    [load, scope],
  );
  return (
    <div className="sheet ky-sheet" data-ky-view={title}>
      <div className="study-title">
        <h1>{title === "趋势" ? "学习趋势" : title}</h1>
        {title === "今天" && load?.kind === "ready" ? <StudyDate model={load.model} /> : null}
        {title === "技能题库" && load?.kind === "ready" ? (
          <button className="study-link weekly-jump" type="button" onClick={() => {
            document.getElementById("weekly-practice")?.focus();
          }}>
            <Icon id="today" />本周练习
          </button>
        ) : null}
      </div>
      {data.refreshNotice ? (
        <p role="alert" className="ky-refresh-note" data-ky-refresh-note>
          {data.refreshNotice}
          <button type="button" className="ghost hit" disabled={data.refreshing} onClick={() => void data.reload(true)}>重试</button>
        </p>
      ) : null}
      {load === null ? <p role="status" className="study-loading loading">正在读取考研题库</p> : null}
      {load !== null && load.kind !== "ready" ? <SetupGuide load={load} onSaved={() => void data.reload()} /> : null}
      {model ? (
        <>
          {model.quality_warnings.length > 0 ? (
            <ul className="ky-warnings" aria-label="数据质量提示">
              {model.quality_warnings.map((warning, index) => (
                <li key={index} className="note">{warning}</li>
              ))}
            </ul>
          ) : null}
          {children(model)}
        </>
      ) : null}
    </div>
  );
}

// ---------- 今日 ----------

export function KaoyanTodayPage({ data }: { data: KaoyanData }) {
  return (
    <KaoyanShell title="今天" data={data}>
      {(model) => <TodayView model={model} />}
    </KaoyanShell>
  );
}

// ---------- 趋势 ----------

function TrendsView({ model }: { model: KaoyanModel }) {
  const { activity, subjects } = model.trends;
  const [tab, setTab] = useState("");
  const selected = subjects.find((row) => row.subject === tab) ?? subjects[0];
  const stats = [
    ["当前连续", activity.streak], ["最长连续", activity.longest_streak],
    ["近 7 天", activity.days_last7], ["近 30 天", activity.days_last30],
  ];
  return (
    <div className="ky-stack ky-trends">
      <dl className="card ky-stats">
        {stats.map(([label, value]) => (
          <div key={label}><dt>{label}</dt><dd><strong>{value}</strong> 天</dd></div>
        ))}
      </dl>
      <Activity model={model} />
      {selected ? <SubjectTabs model={model} subjects={subjects.map((row) => row.subject)} active={selected.subject} onSelect={setTab} /> : null}
      {subjects.map((trend) => {
        const max = Math.max(1, ...trend.series.map((point) => point.count));
        return (
          <section key={trend.subject} data-ky-trend={trend.subject} hidden={trend !== selected}
            id={trend === selected ? "subject-panel" : undefined} role="tabpanel" tabIndex={0}
            aria-labelledby={"subject-tab-" + trend.subject}>
            <div className="study-heading">
              <h2>{trend.label}</h2>
              {trend.series.length ? <small>{trend.series[0]?.date} 至 {trend.series.at(-1)?.date}</small> : null}
            </div>
            {!trend.series.length ? <p className="note">暂无记录</p> : (
              <div className="ky-series" aria-label={trend.label}>
                {trend.series.map((point) => (
                  <div key={point.date} title={point.date + " " + point.count + " " + trend.unit}>
                    <span>{point.count}</span>
                    <span className={"ky-series-bar " + toneOf(model, trend.subject)}
                      style={{ height: Math.round(point.count / max * 72) + "px" }} />
                    <span>{Number(point.date.slice(-2))}</span>
                  </div>
                ))}
              </div>
            )}
            <p className="note">{trend.note}</p>
            {trend.scores.length ? (
              <ul className="ky-list">
                {trend.scores.map((score, index) => (
                  <li key={index}><span className="ky-num">{score.date}</span><span>{score.text}</span></li>
                ))}
              </ul>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

export function KaoyanTrendsPage({ data }: { data: KaoyanData }) {
  return (
    <KaoyanShell title="趋势" data={data}>
      {(model) => <TrendsView model={model} />}
    </KaoyanShell>
  );
}

// ---------- 薄弱点 ----------

function WeaknessView({ model, hash }: { model: KaoyanModel; hash: string }) {
  const params = new URLSearchParams(hash.split("?")[1]);
  const origin = params.get("origin");
  const subject = params.get("subject") ?? "";
  const subjects = model.weaknesses.map((row) => row.subject);
  const active = subjects.includes(subject) ? subject : "";
  useEffect(() => {
    if (!origin) return;
    const row = document.getElementById("weak-" + origin);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  }, [origin]);
  if (!model.weaknesses.length) return <p className="card">还没有可统计的薄弱点</p>;
  return (
    <div className="ky-stack ky-weakness">
      <ExamScopeSwitch model={model} />
      <SubjectTabs model={model} subjects={subjects} active={active} allowAll
        onSelect={(id) => { window.location.hash = id ? "#/weak?subject=" + encodeURIComponent(id) : "#/weak"; }} />
      <div className="ky-stack" role="tabpanel" id="subject-panel" aria-labelledby={"subject-tab-" + active}>
        {model.weaknesses.filter((row) => !active || row.subject === active).map((weakness) => (
          <section key={weakness.subject} data-ky-weakness={weakness.subject}>
            <h2>
              <SubjectDot model={model} subject={weakness.subject} />
              {weakness.label}
            </h2>
            {weakness.groups.length === 0 ? <p className="note">暂无统计</p> : null}
            {weakness.groups.map((group, groupIndex) => (
              <div className="ky-weak-group" key={group.title}>
                <h3>{group.title}</h3>
                {group.note ? <p className="note">{group.note}</p> : null}
                {group.bars.length === 0 ? <p className="note">暂无统计</p> : null}
                <ul className="ky-bars">
                  {group.bars.map((bar, barIndex) => {
                    const anchor = [weakness.subject, groupIndex, barIndex].join("-");
                    const selected = anchor === origin;
                    const lookup = selected ? new Set(bar.members) : null;
                    const matches = lookup ? (model.tables[weakness.subject] ?? []).filter((item) => lookup.has(item.id)) : [];
                    const bank = skillsHref(bar.members, weakness.label + " / " + bar.label, "weak", false, anchor);
                    const width = bar.denominator > 0 ? Math.min(100, Math.round((bar.count / bar.denominator) * 100)) : 0;
                    return (
                      <li key={bar.label}>
                        <a
                          id={"weak-" + anchor}
                          className="ky-bar"
                          href={bar.members.length ? "#/weak?subject=" + encodeURIComponent(weakness.subject)
                            + (selected ? "" : "&origin=" + encodeURIComponent(anchor)) : undefined}
                          aria-expanded={bar.members.length ? selected : undefined}
                          aria-disabled={bar.members.length ? undefined : true}
                          data-ky-weak-bar={bar.members.length ? true : undefined}
                          data-ky-members={bar.members.join(",")}
                        >
                          <span className="ky-bar-label">{bar.label}{!bar.members.length ? "（暂无关联条目）" : null}</span>
                          <span className="ky-bar-track" aria-hidden="true">
                            <span className={"ky-bar-fill " + toneOf(model, weakness.subject)} style={{ width: String(width) + "%" }} />
                          </span>
                          <span className="ky-num ky-bar-count">
                            {bar.count} / {bar.denominator} {bar.unit}
                          </span>
                        </a>
                        {selected && lookup?.size ? (
                          <div className="weak-list">
                            <div className="study-heading">
                              <h3>{bar.label}（{matches.length} 条）</h3>
                              <a className="study-link" href={bank}>在题库查看<Icon id="right" /></a>
                            </div>
                            {matches.map((item) => (
                              <a className="study-row" key={item.id} data-ky-row={item.id}
                                href={bank + "&item=" + encodeURIComponent(item.id)}>
                                <Icon id="page" /><span className="task-name">{item.title}</span>
                                <small>{item.status}</small><Icon id="right" />
                              </a>
                            ))}
                            {!matches.length ? <p className="note">关联条目已不在当前题库</p> : null}
                            <div className="ky-chip" data-ky-member-chip>
                              <a href={subjectSkillsHref(weakness.subject)}>清除筛选，查看本科目题库</a>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}

export function KaoyanWeaknessPage({ data, hash }: { data: KaoyanData; hash: string }) {
  return (
    <KaoyanShell title="薄弱点" data={data}>
      {(model) => <WeaknessView model={model} hash={hash} />}
    </KaoyanShell>
  );
}

export function KaoyanSkillsPage({ hash, data }: { hash: string; data: KaoyanData }) {
  return (
    <KaoyanShell title="技能题库" data={data}>
      {(model) => <SkillsView key={hash + model.binding.id + model.as_of} model={model} hash={hash} onModel={data.applyModel} />}
    </KaoyanShell>
  );
}
