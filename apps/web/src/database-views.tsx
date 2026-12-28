import { useFlip, useSheet, useThumb } from "./motion";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useDraggable,
  useDroppable,
  useSensor,
  useSensors,
  type DragEndEvent,
  type KeyboardCoordinateGetter,
} from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import type { DatabaseDetail, DatabaseProperty, DatabaseQueryRow, PublicCell, ViewConfig, ViewType } from "@workbench/domain";
import { useCallback, useEffect, useId, useRef, useState, type ReactNode } from "react";
import { fileContentPath } from "./api";
import { pageLabel } from "./page-tree";
import { PromptKeyboardSensor } from "./prompt-keyboard-sensor";

// 单列或单月先画 200 张。刚放下的那张如果落在窗口外，多画这一张，避免拖进去却看不见。
const DRAW_CAP = 200;

const VIEW_LABEL: Record<ViewType, string> = {
  table: "表格",
  board: "看板",
  list: "列表",
  gallery: "画廊",
  calendar: "日历",
};

const WEEKDAYS = ["一", "二", "三", "四", "五", "六", "日"] as const;

const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;

type Flow = "x" | "y" | "grid";

type DropData = {
  index: number;
  flow: Flow;
  columns?: number;
  value: string | null;
  label: string;
};

type Bucket = {
  id: string;
  label: string;
  value: string | null;
  rows: DatabaseQueryRow[];
};

type Spot = {
  data: DropData;
  rect: { left: number; top: number; width: number; height: number };
  node: HTMLElement;
};

type Aim = {
  flow: Flow;
  index: number;
  value: string | null;
  label: string;
};

export function viewPayload(detail: DatabaseDetail, patch: Partial<ViewConfig> = {}): ViewConfig {
  return {
    filters: patch.filters ?? detail.filters,
    sorts: patch.sorts ?? detail.sorts,
    type: patch.type ?? detail.type,
    groupPropertyId: patch.groupPropertyId !== undefined ? patch.groupPropertyId : detail.groupPropertyId,
    coverPropertyId: patch.coverPropertyId !== undefined ? patch.coverPropertyId : detail.coverPropertyId,
    datePropertyId: patch.datePropertyId !== undefined ? patch.datePropertyId : detail.datePropertyId,
    filter: patch.filter !== undefined ? patch.filter : detail.filter,
  };
}

export function mergeConfig(base: ViewConfig, patch: Partial<ViewConfig>): ViewConfig {
  return {
    filters: patch.filters ?? base.filters,
    sorts: patch.sorts ?? base.sorts,
    type: patch.type ?? base.type,
    groupPropertyId: patch.groupPropertyId !== undefined ? patch.groupPropertyId : base.groupPropertyId,
    coverPropertyId: patch.coverPropertyId !== undefined ? patch.coverPropertyId : base.coverPropertyId,
    datePropertyId: patch.datePropertyId !== undefined ? patch.datePropertyId : base.datePropertyId,
    filter: patch.filter !== undefined ? patch.filter : base.filter,
  };
}

export function applyView(detail: DatabaseDetail, saved: ViewConfig): DatabaseDetail {
  return {
    ...detail,
    filters: saved.filters,
    sorts: saved.sorts,
    type: saved.type ?? detail.type,
    groupPropertyId: saved.groupPropertyId !== undefined ? saved.groupPropertyId : detail.groupPropertyId,
    coverPropertyId: saved.coverPropertyId !== undefined ? saved.coverPropertyId : detail.coverPropertyId,
    datePropertyId: saved.datePropertyId !== undefined ? saved.datePropertyId : detail.datePropertyId,
    filter: saved.filter !== undefined ? saved.filter : detail.filter,
  };
}

function localToday(): { year: number; month: number; key: string } {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth() + 1;
  return { year, month, key: iso(year, month, now.getDate()) };
}

function iso(year: number, month: number, day: number): string {
  return `${year}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

function shiftMonth(year: number, month: number, delta: number): { year: number; month: number } {
  const next = new Date(Date.UTC(year, month - 1 + delta, 1));
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1 };
}

function monthCells(year: number, month: number): { key: string; inMonth: boolean }[] {
  const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
  const lead = (firstWeekday + 6) % 7;
  const days = new Date(Date.UTC(year, month, 0)).getUTCDate();
  const cells: { key: string; inMonth: boolean }[] = [];
  for (let index = 0; index < lead; index += 1) {
    const day = new Date(Date.UTC(year, month - 1, 1 - (lead - index)));
    cells.push({ key: iso(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()), inMonth: false });
  }
  for (let day = 1; day <= days; day += 1) {
    cells.push({ key: iso(year, month, day), inMonth: true });
  }
  const tail = (7 - (cells.length % 7)) % 7;
  for (let index = 1; index <= tail; index += 1) {
    const day = new Date(Date.UTC(year, month - 1, days + index));
    cells.push({ key: iso(day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()), inMonth: false });
  }
  return cells;
}

function cellString(row: DatabaseQueryRow, propertyId: string): string | null {
  const value = row.cells[propertyId];
  return typeof value === "string" ? value : null;
}

function shortDateLabel(value: string | null): string {
  if (!value) {
    return "未定";
  }
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return value;
  }
  return `${Number(match[2])}月${Number(match[3])}日`;
}

function fileOf(value: PublicCell | null | undefined): { fileId: string; name: string | null } | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || "error" in value || typeof value.fileId !== "string") {
    return null;
  }
  return { fileId: value.fileId, name: typeof value.name === "string" ? value.name : null };
}

function propertyById(detail: DatabaseDetail, id: string | null): DatabaseProperty | null {
  if (!id) {
    return null;
  }
  return detail.properties.find((property) => property.id === id) ?? null;
}

function groupProperty(detail: DatabaseDetail): DatabaseProperty | null {
  const property = propertyById(detail, detail.groupPropertyId);
  if (!property || (property.type !== "select" && property.type !== "status")) {
    return null;
  }
  return property;
}

function bucketsFor(property: DatabaseProperty, rows: readonly DatabaseQueryRow[]): Bucket[] {
  const buckets: Bucket[] = property.options.map((option) => ({
    id: option.id,
    label: option.name,
    value: option.id,
    rows: [],
  }));
  const ungrouped: Bucket = { id: "none", label: "未分组", value: null, rows: [] };
  for (const row of rows) {
    const current = cellString(row, property.id);
    const hit = current ? buckets.find((bucket) => bucket.id === current) : undefined;
    (hit ?? ungrouped).rows.push(row);
  }
  return [...buckets, ungrouped];
}

function drawn(rows: readonly DatabaseQueryRow[], pinId: string | null): { shown: DatabaseQueryRow[]; more: boolean } {
  if (rows.length <= DRAW_CAP) {
    return { shown: [...rows], more: false };
  }
  const shown = rows.slice(0, DRAW_CAP);
  if (pinId && !shown.some((row) => row.id === pinId)) {
    const pinned = rows.find((row) => row.id === pinId);
    if (pinned) {
      shown.push(pinned);
    }
  }
  return { shown, more: true };
}

function takeWithPin(list: readonly DatabaseQueryRow[], budget: { left: number }, pinId: string | null): DatabaseQueryRow[] {
  const room = budget.left > 0 ? budget.left : 0;
  const shown = list.slice(0, room);
  budget.left = room - shown.length;
  if (pinId && !shown.some((row) => row.id === pinId)) {
    const pinned = list.find((row) => row.id === pinId);
    if (pinned) {
      shown.push(pinned);
    }
  }
  return shown;
}

function optionName(property: DatabaseProperty, row: DatabaseQueryRow): string {
  const current = cellString(row, property.id);
  return property.options.find((option) => option.id === current)?.name ?? "未分组";
}

function contains(rect: Spot["rect"], point: { x: number; y: number }): boolean {
  return point.x >= rect.left && point.x <= rect.left + rect.width && point.y >= rect.top && point.y <= rect.top + rect.height;
}

function closestSpot(spots: Spot[], point: { x: number; y: number }): Spot {
  let nearest = spots[0]!;
  let best = Number.POSITIVE_INFINITY;
  for (const spot of spots) {
    const cx = spot.rect.left + spot.rect.width / 2;
    const cy = spot.rect.top + spot.rect.height / 2;
    const dist = (cx - point.x) ** 2 + (cy - point.y) ** 2;
    if (dist < best) {
      best = dist;
      nearest = spot;
    }
  }
  return nearest;
}

function collectSpots(context: Parameters<KeyboardCoordinateGetter>[1]["context"]): Spot[] {
  return context.droppableContainers.getEnabled().flatMap((container) => {
    const data = container.data.current;
    const rect = context.droppableRects.get(container.id) ?? container.rect.current;
    const node = container.node.current;
    if (!data || typeof data.index !== "number" || (data.flow !== "x" && data.flow !== "y" && data.flow !== "grid") || !rect || !node) {
      return [];
    }
    return [{ data: data as DropData, rect, node }];
  });
}

function stepIndex(data: DropData, code: string): number {
  const forward = code === "ArrowRight" || code === "ArrowDown";
  const horizontal = code === "ArrowLeft" || code === "ArrowRight";
  const dir = forward ? 1 : -1;
  if (data.flow === "x") {
    return horizontal ? data.index + dir : data.index;
  }
  if (data.flow === "y") {
    return horizontal ? data.index : data.index + dir;
  }
  const columns = data.columns ?? 7;
  if (code === "ArrowRight") {
    return data.index + 1;
  }
  if (code === "ArrowLeft") {
    return data.index - 1;
  }
  if (code === "ArrowDown") {
    return data.index + columns;
  }
  return data.index - columns;
}

function scrollParent(node: HTMLElement): HTMLElement {
  let current = node.parentElement;
  while (current) {
    const style = getComputedStyle(current);
    if (/(auto|scroll)/.test(`${style.overflow}${style.overflowX}${style.overflowY}`)) {
      return current;
    }
    current = current.parentElement;
  }
  return document.documentElement;
}

function revealInScroller(node: HTMLElement) {
  const port = scrollParent(node);
  const box = node.getBoundingClientRect();
  const view = port.getBoundingClientRect();
  let deltaX = 0;
  let deltaY = 0;
  if (box.left < view.left) {
    deltaX = box.left - view.left;
  } else if (box.right > view.right) {
    deltaX = box.right - view.right;
  }
  if (box.top < view.top) {
    deltaY = box.top - view.top;
  } else if (box.bottom > view.bottom && box.height <= view.height + 1) {
    deltaY = box.bottom - view.bottom;
  }
  port.scrollLeft += deltaX;
  port.scrollTop += deltaY;
  if (port === document.documentElement || port === document.body) {
    return;
  }
  const next = node.getBoundingClientRect();
  const root = document.scrollingElement;
  if (!root || next.height > window.innerHeight) {
    return;
  }
  if (next.top < 0) {
    root.scrollTop += next.top;
  } else if (next.bottom > window.innerHeight) {
    root.scrollTop += next.bottom - window.innerHeight;
  }
}

function outsideView(node: HTMLElement): boolean {
  const box = node.getBoundingClientRect();
  const port = scrollParent(node).getBoundingClientRect();
  const left = Math.max(port.left, 0);
  const right = Math.min(port.right, window.innerWidth);
  const top = Math.max(port.top, 0);
  const bottom = Math.min(port.bottom, window.innerHeight);
  return box.left < left - 1 || box.right > right + 1 || box.top < top - 1 || box.bottom > bottom + 1;
}

function Grip() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <circle cx="9" cy="7" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="15" cy="7" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="9" cy="12" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="15" cy="12" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="9" cy="17" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="15" cy="17" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

function MoreCards() {
  return <p role="status">还有更多，这里先显示 200 张</p>;
}

function DropSpot({
  dropId,
  data,
  className,
  children,
}: {
  dropId: string;
  data: DropData;
  className: string;
  children: ReactNode;
}) {
  const { setNodeRef, isOver } = useDroppable({ id: dropId, data });
  return (
    <section ref={setNodeRef} className={isOver ? `${className} is-over` : className} aria-label={data.label}>
      {children}
    </section>
  );
}

function DragCard({
  row,
  className,
  handle,
  lead,
  bodyClass,
  children,
}: {
  row: DatabaseQueryRow;
  className: string;
  handle: boolean;
  lead?: ReactNode;
  bodyClass?: string;
  children?: ReactNode;
}) {
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, isDragging } = useDraggable({
    id: `card:${row.id}`,
    disabled: !handle,
  });
  const style = transform ? { transform: CSS.Translate.toString(transform) } : undefined;
  const label = pageLabel(row.title);
  const inner = (
    <>
      <div className="db-card-head">
        {handle ? (
          <button type="button" className="db-grip" ref={setActivatorNodeRef} aria-label={`拖动${label}`} data-db-drag="" {...listeners} {...attributes}>
            <Grip />
          </button>
        ) : null}
        <a className="db-card-title" href={`#/library/${encodeURIComponent(row.id)}`}>
          {label}
        </a>
      </div>
      {children}
    </>
  );
  return (
    <article ref={setNodeRef} className={isDragging ? `${className} is-dragging` : className} style={style} data-flip={row.id} data-db-drag={handle ? "" : undefined}>
      {lead}
      {bodyClass ? <div className={bodyClass}>{inner}</div> : inner}
    </article>
  );
}

function GroupButton({ row, property, onEdit }: { row: DatabaseQueryRow; property: DatabaseProperty; onEdit: (row: DatabaseQueryRow, property: DatabaseProperty) => void }) {
  return (
    <button type="button" className="ghost db-hit" aria-label={`${pageLabel(row.title)}的${property.name}`} onClick={() => onEdit(row, property)}>
      {optionName(property, row)}
    </button>
  );
}

function Cover({ property, row }: { property: DatabaseProperty | null; row: DatabaseQueryRow }) {
  if (!property) {
    return null;
  }
  const file = fileOf(row.cells[property.id]);
  if (!file) {
    return null;
  }
  if (file.name === null) {
    return <p className="db-cover-note">文件已删除</p>;
  }
  if (!IMAGE_EXT.test(file.name)) {
    return <p className="db-cover-note">{file.name}</p>;
  }
  return <img className="db-cover" src={fileContentPath(file.fileId)} alt={file.name === "" ? "封面" : file.name} />;
}

export function ViewBar({
  detail,
  onPatch,
  groupDescribedBy,
}: {
  detail: DatabaseDetail;
  onPatch: (patch: Partial<ViewConfig>) => void;
  groupDescribedBy?: string;
}) {
  const type = detail.type;
  const viewsRef = useRef<HTMLDivElement>(null);
  useThumb(viewsRef, "[aria-pressed=true]");
  const grouped = type === "board" || type === "list" || type === "gallery";
  const groupChoices = detail.properties.filter((property) => property.type === "select" || property.type === "status");
  const fileChoices = detail.properties.filter((property) => property.type === "file");
  const dateChoices = detail.properties.filter((property) => property.type === "date");
  return (
    <>
      <div ref={viewsRef} className="db-views seg" role="group" aria-label="视图">
        {(Object.keys(VIEW_LABEL) as ViewType[]).map((item) => (
          <button key={item} type="button" className="ghost db-hit" aria-pressed={type === item} onClick={() => onPatch({ type: item })}>
            {VIEW_LABEL[item]}
          </button>
        ))}
      </div>
      {grouped ? (
        <label className="db-inline-field">
          分组
          <select
            aria-label="分组"
            aria-describedby={groupDescribedBy}
            value={detail.groupPropertyId ?? ""}
            onChange={(event) => onPatch({ groupPropertyId: event.currentTarget.value === "" ? null : event.currentTarget.value })}
          >
            <option value="">不分组</option>
            {groupChoices.map((property) => (
              <option key={property.id} value={property.id}>
                {property.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {type === "gallery" ? (
        <label className="db-inline-field">
          封面
          <select aria-label="封面" value={detail.coverPropertyId ?? ""} onChange={(event) => onPatch({ coverPropertyId: event.currentTarget.value === "" ? null : event.currentTarget.value })}>
            <option value="">无</option>
            {fileChoices.map((property) => (
              <option key={property.id} value={property.id}>
                {property.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
      {type === "calendar" ? (
        <label className="db-inline-field">
          日期属性
          <select aria-label="日期属性" value={detail.datePropertyId ?? ""} onChange={(event) => onPatch({ datePropertyId: event.currentTarget.value === "" ? null : event.currentTarget.value })}>
            <option value="">无</option>
            {dateChoices.map((property) => (
              <option key={property.id} value={property.id}>
                {property.name}
              </option>
            ))}
          </select>
        </label>
      ) : null}
    </>
  );
}

function BucketStack({
  buckets,
  flow,
  className,
  sectionClass,
  cardClass,
  property,
  cover,
  pinId,
  onEdit,
}: {
  buckets: Bucket[];
  flow: Flow;
  className: string;
  sectionClass: string;
  cardClass: string;
  property: DatabaseProperty;
  cover: DatabaseProperty | null;
  pinId: string | null;
  onEdit: (row: DatabaseQueryRow, property: DatabaseProperty) => void;
}) {
  return (
    <div className={className}>
      {buckets.map((bucket, index) => {
        const slice = drawn(bucket.rows, pinId);
        return (
          <DropSpot
            key={bucket.id}
            dropId={`drop:${flow}:${bucket.id}`}
            className={sectionClass}
            data={{ index, flow, value: bucket.value, label: bucket.label }}
          >
            <p className="db-sec-head">
              {bucket.label} <span className="db-count">{bucket.rows.length}</span>
            </p>
            {flow === "x" ? (
              slice.shown.map((row) => (
                <DragCard key={row.id} row={row} className={cardClass} handle>
                  <GroupButton row={row} property={property} onEdit={onEdit} />
                </DragCard>
              ))
            ) : (
              <div className={cardClass === "db-gcard" ? "db-gallery" : undefined}>
                {slice.shown.map((row) => (
                  <DragCard
                    key={row.id}
                    row={row}
                    className={cardClass}
                    handle
                    bodyClass={cardClass === "db-gcard" ? "db-gbody" : undefined}
                    lead={cover ? <Cover property={cover} row={row} /> : null}
                  >
                    <GroupButton row={row} property={property} onEdit={onEdit} />
                  </DragCard>
                ))}
              </div>
            )}
            {slice.more ? <MoreCards /> : null}
          </DropSpot>
        );
      })}
    </div>
  );
}

function PlainCards({
  rows,
  className,
  cardClass,
  cover,
  pinId,
}: {
  rows: readonly DatabaseQueryRow[];
  className: string;
  cardClass: string;
  cover: DatabaseProperty | null;
  pinId: string | null;
}) {
  const slice = drawn(rows, pinId);
  return (
    <div className={className}>
      {slice.shown.map((row) => (
        <DragCard
          key={row.id}
          row={row}
          className={cardClass}
          handle={false}
          bodyClass={cardClass === "db-gcard" ? "db-gbody" : undefined}
          lead={cover ? <Cover property={cover} row={row} /> : null}
        />
      ))}
      {slice.more ? <MoreCards /> : null}
    </div>
  );
}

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
  const ref = useRef<HTMLDialogElement>(null);
  const sheet = useSheet(ref);
  const titleId = useId();
  useEffect(() => {
    if (!open) {
      return;
    }
    const dialog = ref.current;
    if (!dialog) {
      return;
    }
    dialog.showModal();
    return () => {
      dialog.close();
    };
  }, [open]);
  return (
    <>
      <button type="button" className="ghost db-hit db-date-button" aria-label={`改${label}的日期`} onClick={() => setOpen(true)}>
        {shortDateLabel(current)}
      </button>
      {open ? (
        <dialog
          ref={sheet}
          className="db-dialog"
          aria-labelledby={titleId}
          onCancel={(event) => {
            event.preventDefault();
            setOpen(false);
          }}
        >
          <h2 id={titleId}>改日期</h2>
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
            <button type="button" className="ghost" onClick={() => setOpen(false)}>
              完成
            </button>
          </div>
        </dialog>
      ) : null}
    </>
  );
}

function CalendarView({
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

function BoardEmpty({ detail }: { detail: DatabaseDetail }) {
  const choices = detail.properties.filter((property) => property.type === "select" || property.type === "status");
  const text = choices.length === 0 ? "还没有单选或状态。先加一个，才能分成列。" : "先在上面的分组里选一个单选或状态，列才会出现。";
  return (
    <div className="db-board-empty">
      <p className="note" id="board-group-note">
        {text}
      </p>
    </div>
  );
}

export function RecordViews({
  detail,
  rows,
  onCommit,
  onEditGroup,
}: {
  detail: DatabaseDetail;
  rows: readonly DatabaseQueryRow[];
  onCommit: (row: DatabaseQueryRow, property: DatabaseProperty, value: unknown) => Promise<void>;
  onEditGroup: (row: DatabaseQueryRow, property: DatabaseProperty) => void;
  onPatch: (patch: Partial<ViewConfig>) => void;
}) {
  const aimRef = useRef<Aim | null>(null);
  const getterRef = useRef<KeyboardCoordinateGetter>(() => undefined);
  getterRef.current = (event, { currentCoordinates, context }) => {
    const code = event.code;
    if (code !== "ArrowRight" && code !== "ArrowLeft" && code !== "ArrowDown" && code !== "ArrowUp") {
      return;
    }
    event.preventDefault();
    const spots = collectSpots(context);
    if (spots.length === 0) {
      return;
    }
    const saved = aimRef.current;
    let origin = saved ? spots.find((spot) => spot.data.flow === saved.flow && spot.data.index === saved.index) : undefined;
    if (!origin) {
      const collision = context.collisionRect;
      if (!collision) {
        return;
      }
      const here = { x: collision.left + collision.width / 2, y: collision.top + collision.height / 2 };
      const inside = spots.filter((spot) => contains(spot.rect, here));
      origin = closestSpot(inside.length > 0 ? inside : spots, here);
    }
    const nextIndex = stepIndex(origin.data, code);
    const target = spots.find((spot) => spot.data.flow === origin.data.flow && spot.data.index === nextIndex) ?? origin;
    aimRef.current = { flow: target.data.flow, index: target.data.index, value: target.data.value, label: target.data.label };
    // dnd-kit drops the move when the other-axis delta is 0 and the target is outside the scrollport.
    if (outsideView(target.node)) {
      // scrollIntoView can scroll the window and make dnd-kit cancel the drag on resize.
      revealInScroller(target.node);
      return currentCoordinates;
    }
    const collision = context.collisionRect;
    const here = collision
      ? { x: collision.left + collision.width / 2, y: collision.top + collision.height / 2 }
      : { x: origin.rect.left + origin.rect.width / 2, y: origin.rect.top + origin.rect.height / 2 };
    return {
      x: currentCoordinates.x + (target.rect.left + target.rect.width / 2 - here.x),
      y: currentCoordinates.y + (target.rect.top + target.rect.height / 2 - here.y),
    };
  };
  const coordinateGetter = useCallback<KeyboardCoordinateGetter>((event, args) => getterRef.current(event, args), []);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(PromptKeyboardSensor, {
      coordinateGetter,
      scrollBehavior: "auto",
      keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space"] },
    }),
  );
  const [live, setLive] = useState("");
  const viewKey = `${detail.type}\0${detail.groupPropertyId ?? ""}\0${detail.datePropertyId ?? ""}`;
  const [pinnedId, setPinnedId] = useState<string | null>(null);
  const [pinScope, setPinScope] = useState(viewKey);
  if (pinScope !== viewKey) {
    setPinScope(viewKey);
    setPinnedId(null);
  }
  const bodyRef = useRef<HTMLDivElement>(null);
  const holdCards = useFlip(bodyRef, viewKey);
  const activePin = pinScope === viewKey ? pinnedId : null;
  if (detail.type === "table") {
    return null;
  }
  const grouped = groupProperty(detail);
  const cover = detail.type === "gallery" ? propertyById(detail, detail.coverPropertyId) : null;
  const dateProperty = detail.type === "calendar" ? propertyById(detail, detail.datePropertyId) : null;
  const dateOk = dateProperty?.type === "date" ? dateProperty : null;

  function remember(row: DatabaseQueryRow, property: DatabaseProperty, value: unknown) {
    setPinnedId(row.id);
    return onCommit(row, property, value);
  }

  function onDragEnd(event: DragEndEvent) {
    const aim = aimRef.current;
    aimRef.current = null;
    const property = detail.type === "calendar" ? dateOk : grouped;
    const rowId = String(event.active.id).startsWith("card:") ? String(event.active.id).slice(5) : "";
    const row = rows.find((item) => item.id === rowId);
    const data = event.over?.data.current as Partial<DropData> | undefined;
    const aimed = aim ?? (data && "value" in data ? { value: data.value ?? null, label: typeof data.label === "string" ? data.label : "" } : null);
    if (!property || !row || !aimed) {
      holdCards();
      setLive("已取消拖动");
      return;
    }
    const next = aimed.value;
    const label = aimed.label;
    const current = cellString(row, property.id);
    setLive(`已放到${label}`);
    holdCards();
    if (current === next) {
      return;
    }
    void remember(row, property, next).catch(() => setLive(""));
  }

  let body: ReactNode = null;
  if (detail.type === "calendar") {
    body = dateOk ? (
      <CalendarView rows={rows} property={dateOk} pinId={activePin} onCommit={remember} />
    ) : (
      <p className="note">先选一个日期属性</p>
    );
  } else if (detail.type === "board" && !grouped) {
    body = <BoardEmpty detail={detail} />;
  } else if (!grouped) {
    body = (
      <PlainCards
        rows={rows}
        className={detail.type === "gallery" ? "db-gallery" : "db-list"}
        cardClass={detail.type === "gallery" ? "db-gcard" : "db-list-row"}
        cover={cover}
        pinId={activePin}
      />
    );
  } else if (detail.type === "board") {
    body = (
      <BucketStack
        buckets={bucketsFor(grouped, rows)}
        flow="x"
        className="db-board"
        sectionClass="db-column"
        cardClass="db-bcard"
        property={grouped}
        cover={null}
        pinId={activePin}
        onEdit={onEditGroup}
      />
    );
  } else if (detail.type === "list") {
    body = (
      <BucketStack
        buckets={bucketsFor(grouped, rows)}
        flow="y"
        className="db-sections"
        sectionClass="db-lsection"
        cardClass="db-list-row"
        property={grouped}
        cover={null}
        pinId={activePin}
        onEdit={onEditGroup}
      />
    );
  } else {
    body = (
      <BucketStack
        buckets={bucketsFor(grouped, rows)}
        flow="y"
        className="db-sections"
        sectionClass="db-gsection"
        cardClass="db-gcard"
        property={grouped}
        cover={cover?.type === "file" ? cover : null}
        pinId={activePin}
        onEdit={onEditGroup}
      />
    );
  }

  return (
    <DndContext
      sensors={sensors}
      collisionDetection={closestCenter}
      accessibility={{
        announcements: {
          onDragStart: () => "已拿起",
          onDragOver: () => "",
          onDragEnd: () => "",
          onDragCancel: () => "已取消拖动",
        },
        screenReaderInstructions: { draggable: "按空格拿起，方向键移动，再按空格放下，按 Esc 取消。" },
      }}
      onDragStart={() => {
        aimRef.current = null;
        setLive("已拿起");
      }}
      onDragCancel={() => {
        holdCards();
        aimRef.current = null;
        setLive("已取消拖动");
      }}
      onDragEnd={onDragEnd}
    >
      <p className="db-live" role="status">
        {live}
      </p>
      <div ref={bodyRef}>{body}</div>
    </DndContext>
  );
}
