import type { DatabaseQueryRow, DatabaseProperty } from "@workbench/domain";
import { pageLabel } from "../pages/page-tree";
import { cellString, DRAW_CAP, takeWithPin, drawn, DropSpot, DragCard, MoreCards } from "./record-cards";
import { useState } from "react";
import { localToday } from "../platform/local-day";
import { monthCells, shiftMonth, shortDateLabel } from "./month";
import { Modal, DialogCancel } from "../ui/dialog";

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"] as const;

function DateControl({
  row,
  property,
  onCommit,
}: {
  row: DatabaseQueryRow;
  property: DatabaseProperty;
  onCommit: (row: DatabaseQueryRow, property: DatabaseProperty, value: unknown) => Promise<void>;
}) {
  const label = pageLabel(row.title);
  const current = cellString(row, property.id);
  const [open, setOpen] = useState(false);
  return (
    <>
      <button type="button" className="ghost db-hit db-date-button" aria-label={`改${label}的日期`} onClick={() => setOpen(true)}>
        {shortDateLabel(current)}
      </button>
      {open ? (
        <Modal title="改日期" onClose={() => setOpen(false)}>
          <label className="db-date-field">
            日期
            <input
              type="date"
              aria-label={`${label}的日期`}
              value={current ?? ""}
              onChange={(event) => {
                const next = event.currentTarget.value;
                void onCommit(row, property, next === "" ? null : next);
              }}
            />
          </label>
          <div className="dialog-actions">
            <DialogCancel>完成</DialogCancel>
          </div>
        </Modal>
      ) : null}
    </>
  );
}

export function CalendarView({
  rows,
  property,
  pinId,
  onCommit,
}: {
  rows: readonly DatabaseQueryRow[];
  property: DatabaseProperty;
  pinId: string | null;
  onCommit: (row: DatabaseQueryRow, property: DatabaseProperty, value: unknown) => Promise<void>;
}) {
  const today = localToday();
  const [cursor, setCursor] = useState({ year: today.year, month: today.month });
  const cells = monthCells(cursor.year, cursor.month);
  const inMonth = cells.filter((cell) => cell.inMonth);
  const byDay = new Map<string, DatabaseQueryRow[]>();
  const undated: DatabaseQueryRow[] = [];
  for (const row of rows) {
    const value = cellString(row, property.id);
    if (value && inMonth.some((cell) => cell.key === value)) {
      const list = byDay.get(value) ?? [];
      list.push(row);
      byDay.set(value, list);
    } else if (!value) {
      undated.push(row);
    }
  }
  const budget = { left: DRAW_CAP };
  let monthMore = false;
  const dayCards = new Map<string, DatabaseQueryRow[]>();
  for (const cell of inMonth) {
    const list = byDay.get(cell.key) ?? [];
    const cards = takeWithPin(list, budget, pinId);
    dayCards.set(cell.key, cards);
    if (list.length > cards.length) {
      monthMore = true;
    }
  }
  const undatedSlice = drawn(undated, pinId);
  let dayIndex = 0;
  return (
    <div className="db-calendar">
      <div className="db-cal-nav">
        <button type="button" className="ghost db-hit" onClick={() => setCursor((current) => shiftMonth(current.year, current.month, -1))}>
          上一月
        </button>
        <p className="db-month">
          {cursor.year}年{cursor.month}月
        </p>
        <button type="button" className="ghost db-hit" onClick={() => setCursor((current) => shiftMonth(current.year, current.month, 1))}>
          下一月
        </button>
      </div>
      <div className="db-cal-wrap">
        <div className="db-cal">
          {WEEKDAYS.map((day) => (
            <p key={day} className="db-sec-head">
              {day}
            </p>
          ))}
          {cells.map((cell) => {
            if (!cell.inMonth) {
              return <div key={cell.key} className="db-day is-out" aria-hidden="true" />;
            }
            const index = dayIndex;
            dayIndex += 1;
            const cards = dayCards.get(cell.key) ?? [];
            return (
              <DropSpot
                key={cell.key}
                dropId={`drop:grid:${cell.key}`}
                className={cell.key === today.key ? "db-day is-today" : "db-day"}
                data={{ index, flow: "grid", columns: 7, value: cell.key, label: cell.key }}
              >
                <p className="db-day-num">{Number(cell.key.slice(8))}</p>
                {cards.map((row) => (
                  <DragCard key={row.id} row={row} className="db-ccard" handle>
                    <DateControl row={row} property={property} onCommit={onCommit} />
                  </DragCard>
                ))}
              </DropSpot>
            );
          })}
        </div>
      </div>
      {monthMore ? <MoreCards /> : null}
      <section className="db-undated" aria-label="未定日期">
        <p className="db-sec-head">未定日期</p>
        {undatedSlice.shown.map((row) => (
          <DragCard key={row.id} row={row} className="db-ccard" handle>
            <DateControl row={row} property={property} onCommit={onCommit} />
          </DragCard>
        ))}
        {undatedSlice.more ? <MoreCards /> : null}
      </section>
    </div>
  );
}
