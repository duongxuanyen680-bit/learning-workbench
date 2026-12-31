import { useId, useRef, useState, type CSSProperties } from "react";
import type { KaoyanHeatCell, KaoyanModel, KaoyanTrendSubject } from "../api/kaoyan-model";
import { labelOf, toneOf } from "./kaoyan-navigation";
import { Icon } from "../ui/icon";
import { useThumb } from "../ui/motion";

function describeDay(cell: KaoyanHeatCell, model: KaoyanModel) {
  if (!cell.count) return "暂无记录";
  return cell.subjects.map((id) => id === "weekly" ? "周复盘" : labelOf(model, id)).join("、") || cell.count + " 科有记录";
}

function shortDate(day: string) {
  return Number(day.slice(5, 7)) + " 月 " + Number(day.slice(-2)) + " 日";
}

// 一张图只占一个 Tab 停靠点。日期连续排列，左右按周、上下按天移动。
function Calendar({ model, recent }: { model: KaoyanModel; recent: boolean }) {
  const { heatmap } = model.trends.activity;
  const days = recent ? heatmap.slice(-7) : heatmap;
  const [selection, setSelection] = useState<string | null>(null);
  const [preview, setPreview] = useState<string | null>(null);
  const selectionIndex = days.findIndex((day) => day.date === selection);
  const index = selectionIndex === -1 ? days.length - 1 : selectionIndex;
  const day = days.find((day) => day.date === preview) ?? days[index];
  const hint = useId();
  if (!day) return <p className="note">还没有学习记录</p>;
  const rows = days.some((cell) => cell.subjects.includes("weekly"))
    ? [...model.enabled_subjects, "weekly"] : model.enabled_subjects;
  const steps: Record<string, number> = {
    ArrowLeft: recent ? -1 : -7, ArrowRight: recent ? 1 : 7, ArrowUp: -1, ArrowDown: 1,
  };

  return (
    <div className={recent ? "activity week" : "activity history"}>
      <div
        data-ky-heat
        className={recent ? "study-week" : "ky-heat"}
        role="slider"
        tabIndex={0}
        aria-label="查看每天的学习记录"
        aria-valuemin={1}
        aria-valuemax={days.length}
        aria-valuenow={index + 1}
        aria-valuetext={days[index].date + "，" + describeDay(days[index], model)}
        aria-describedby={hint}
        style={{ "--weeks": Math.ceil(days.length / 7), "--days": days.length } as CSSProperties}
        onPointerLeave={() => setPreview(null)}
        onKeyDown={(event) => {
          const offset = steps[event.key];
          if (offset === undefined && event.key !== "Home" && event.key !== "End") return;
          event.preventDefault();
          const next = event.key === "Home" ? 0 : event.key === "End" ? days.length - 1 : index + offset;
          setPreview(null);
          setSelection(days[Math.min(days.length - 1, Math.max(0, next))].date);
        }}
      >
        {days.map((cell) => {
          const selected = cell.date === day.date;
          const heat = cell.count === 0 ? 0 : cell.count === 1 ? 1 : cell.count <= 3 ? 2 : 3;
          return (
            <span
              key={cell.date}
              data-day={cell.date}
              data-current={selected || undefined}
              className={recent ? "week-day" : "ky-heat-cell ky-heat-" + heat}
              onPointerEnter={(event) => { if (event.pointerType === "mouse") setPreview(cell.date); }}
              onClick={() => { setSelection(cell.date); setPreview(null); }}
            >
              {recent ? (
                <>
                  <span>周{"日一二三四五六"[new Date(cell.date + "T00:00:00").getDay()]}</span>
                  <strong>{Number(cell.date.slice(-2))}</strong>
                  <span className="day-subjects">
                    {rows.map((id) => (
                      <i key={id} className={cell.subjects.includes(id) ? (id === "weekly" ? "week-paper" : toneOf(model, id)) : "inactive"} />
                    ))}
                  </span>
                </>
              ) : null}
            </span>
          );
        })}
      </div>
      <span className="sr-only" id={hint}>{recent ? "左右方向键切换日期" : "左右方向键切换周，上下方向键切换日期"}</span>
      <div className="activity-readout">
        <time dateTime={day.date}>{shortDate(day.date)}</time>
        <span>{describeDay(day, model)}</span>
      </div>
    </div>
  );
}

export function Activity({ model, compact = false }: { model: KaoyanModel; compact?: boolean }) {
  const { activity } = model.trends;
  const [week, setWeek] = useState(compact);
  const weeks = Math.ceil(activity.heatmap.length / 7);
  const recent = week || weeks <= 1;
  const range = useRef<HTMLDivElement>(null);
  useThumb(range, "[aria-pressed=true]");
  return (
    <section className="study-footprint">
      <div className="study-heading">
        <h2>{compact ? <a href="#/trend">学习足迹<Icon id="right" size={14} /></a> : "学习足迹"}</h2>
        {weeks > 1 ? (
          <div ref={range} className="segments seg" role="group" aria-label="学习足迹范围">
            <button type="button" aria-pressed={recent} onClick={() => setWeek(true)}>近 7 天</button>
            <button type="button" aria-pressed={!recent} onClick={() => setWeek(false)}>{weeks} 周</button>
          </div>
        ) : null}
      </div>
      <Calendar key={recent ? "week" : "history"} model={model} recent={recent} />
      {weeks ? (
        <div className="study-legend">
          {compact ? <span><Icon id="streak" />连续学习 {activity.streak} 天</span> : "每日有记录的科目数"}
          {recent ? <span>近 7 天学习 {activity.days_last7} 天</span> : (
            <span>少{[0, 1, 2, 3].map((level) => <i key={level} className={"ky-heat-cell ky-heat-" + level} />)}多</span>
          )}
        </div>
      ) : null}
    </section>
  );
}

// 科目各自按本期最大值缩放，只表示变化，保留相邻的真实总量。
export function Sparkline({ trend, tone }: { trend?: KaoyanTrendSubject; tone: string }) {
  const points = trend?.series.slice(-14);
  if (!trend || !points || points.length < 2) return null;
  const peak = Math.max(1, ...points.map((point) => point.count));
  const coords = points.map((point, i) => (2 + i * 66 / (points.length - 1)) + "," + (21 - 17 * point.count / peak));
  const desc = trend.label + "，" + points[0].date + " 至 " + points.at(-1)?.date + "，" + points.map((p) => p.count).join("、") + " " + trend.unit;
  return (
    <svg viewBox="0 0 70 24" className={"subject-chart " + tone} role="img" aria-label={desc}>
      <title>{desc}</title>
      <polyline points={coords.join(" ")} fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinejoin="round" strokeLinecap="round" />
      <circle cx="68" cy={21 - 17 * points[points.length - 1].count / peak} r="2" fill="currentColor" />
    </svg>
  );
}
