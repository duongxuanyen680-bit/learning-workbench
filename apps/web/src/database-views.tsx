import {
  DndContext,
  KeyboardSensor,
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
import { useState, type ReactNode } from "react";
import { fileContentPath } from "./api";
import { pageLabel } from "./page-tree";

// shortcut: 单列或单月最多画 200 张，再多就沿用表格那套固定行高窗口。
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

function fileOf(value: PublicCell | null | undefined): { fileId: string; name: string | null } | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || typeof value.fileId !== "string") {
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

function drawn(rows: readonly DatabaseQueryRow[]): { shown: DatabaseQueryRow[]; more: boolean } {
  if (rows.length <= DRAW_CAP) {
    return { shown: [...rows], more: false };
  }
  return { shown: rows.slice(0, DRAW_CAP), more: true };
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

const viewKeyboardCoordinates: KeyboardCoordinateGetter = (event, { currentCoordinates, context }) => {
  const code = event.code;
  if (code !== "ArrowRight" && code !== "ArrowLeft" && code !== "ArrowDown" && code !== "ArrowUp") {
    return;
  }
  event.preventDefault();
  const horizontal = code === "ArrowLeft" || code === "ArrowRight";
  const dir = code === "ArrowRight" || code === "ArrowDown" ? 1 : -1;
  const spots = context.droppableContainers.getEnabled().flatMap((container) => {
    const data = container.data.current;
    const rect = context.droppableRects.get(container.id) ?? container.rect.current;
    if (!data || typeof data.index !== "number" || (data.flow !== "x" && data.flow !== "y" && data.flow !== "grid") || !rect) {
      return [];
    }
    return [{ data: data as DropData, rect }];
  });
  const collision = context.collisionRect;
  if (!collision || spots.length === 0) {
    const step = (horizontal ? 240 : 96) * dir;
    return horizontal ? { x: currentCoordinates.x + step, y: currentCoordinates.y } : { x: currentCoordinates.x, y: currentCoordinates.y + step };
  }
  const here = { x: collision.left + collision.width / 2, y: collision.top + collision.height / 2 };
  const inside = spots.filter((spot) => contains(spot.rect, here));
  const nearest = closestSpot(inside.length > 0 ? inside : spots, here);
  let nextIndex = nearest.data.index;
  if (nearest.data.flow === "x" && horizontal) {
    nextIndex += dir;
  } else if (nearest.data.flow === "y" && !horizontal) {
    nextIndex += dir;
  } else if (nearest.data.flow === "grid") {
    const columns = nearest.data.columns ?? 7;
    if (code === "ArrowRight") {
      nextIndex += 1;
    } else if (code === "ArrowLeft") {
      nextIndex -= 1;
    } else if (code === "ArrowDown") {
      nextIndex += columns;
    } else {
      nextIndex -= columns;
    }
  }
  const target = spots.find((spot) => spot.data.flow === nearest.data.flow && spot.data.index === nextIndex) ?? nearest;
  return {
    x: currentCoordinates.x + (target.rect.left + target.rect.width / 2 - here.x),
    y: currentCoordinates.y + (target.rect.top + target.rect.height / 2 - here.y),
  };
};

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
      {handle ? (
        <button type="button" className="db-grip" ref={setActivatorNodeRef} aria-label={`拖动${label}`} data-db-drag="" {...listeners} {...attributes}>
          <Grip />
        </button>
      ) : null}
      <a className="db-card-title" href={`#/library/${encodeURIComponent(row.id)}`}>
        {label}
      </a>
      {children}
    </>
  );
  return (
    <article ref={setNodeRef} className={isDragging ? `${className} is-dragging` : className} style={style} data-db-drag={handle ? "" : undefined}>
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

export function ViewBar({ detail, onPatch }: { detail: DatabaseDetail; onPatch: (patch: Partial<ViewConfig>) => void }) {
  const type = detail.type;
  const grouped = type === "board" || type === "list" || type === "gallery";
  const groupChoices = detail.properties.filter((property) => property.type === "select" || property.type === "status");
  const fileChoices = detail.properties.filter((property) => property.type === "file");
  const dateChoices = detail.properties.filter((property) => property.type === "date");
  return (
    <>
      <div className="db-views" role="group" aria-label="视图">
        {(Object.keys(VIEW_LABEL) as ViewType[]).map((item) => (
          <button key={item} type="button" className="ghost db-hit" aria-pressed={type === item} onClick={() => onPatch({ type: item })}>
            {VIEW_LABEL[item]}
          </button>
        ))}
      </div>
      {grouped ? (
        <label className="db-inline-field">
          分组
          <select aria-label="分组" value={detail.groupPropertyId ?? ""} onChange={(event) => onPatch({ groupPropertyId: event.currentTarget.value === "" ? null : event.currentTarget.value })}>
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
  onEdit,
}: {
  buckets: Bucket[];
  flow: Flow;
  className: string;
  sectionClass: string;
  cardClass: string;
  property: DatabaseProperty;
  cover: DatabaseProperty | null;
  onEdit: (row: DatabaseQueryRow, property: DatabaseProperty) => void;
}) {
  return (
    <div className={className}>
      {buckets.map((bucket, index) => {
        const slice = drawn(bucket.rows);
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
}: {
  rows: readonly DatabaseQueryRow[];
  className: string;
  cardClass: string;
  cover: DatabaseProperty | null;
}) {
  const slice = drawn(rows);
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

function CalendarView({
  rows,
  property,
  onCommit,
}: {
  rows: readonly DatabaseQueryRow[];
  property: DatabaseProperty;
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
    if (budget.left <= 0) {
      dayCards.set(cell.key, []);
      if (list.length > 0) {
        monthMore = true;
      }
      continue;
    }
    if (list.length <= budget.left) {
      dayCards.set(cell.key, list);
      budget.left -= list.length;
    } else {
      dayCards.set(cell.key, list.slice(0, budget.left));
      budget.left = 0;
      monthMore = true;
    }
  }
  const undatedSlice = drawn(undated);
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
                    <label className="db-date-field">
                      日期
                      <input
                        type="date"
                        aria-label={`${pageLabel(row.title)}的日期`}
                        value={cellString(row, property.id) ?? ""}
                        onChange={(event) => {
                          const next = event.currentTarget.value;
                          void onCommit(row, property, next === "" ? null : next);
                        }}
                      />
                    </label>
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
            <label className="db-date-field">
              日期
              <input
                type="date"
                aria-label={`${pageLabel(row.title)}的日期`}
                value=""
                onChange={(event) => {
                  const next = event.currentTarget.value;
                  void onCommit(row, property, next === "" ? null : next);
                }}
              />
            </label>
          </DragCard>
        ))}
        {undatedSlice.more ? <MoreCards /> : null}
      </section>
    </div>
  );
}

function BoardEmpty({ detail, onPatch }: { detail: DatabaseDetail; onPatch: (patch: Partial<ViewConfig>) => void }) {
  const choices = detail.properties.filter((property) => property.type === "select" || property.type === "status");
  return (
    <div className="db-board-empty">
      <p className="note">看板按一个单选或状态属性分成几列。</p>
      <label className="db-inline-field">
        分组属性
        <select
          aria-label="看板分组属性"
          value={detail.groupPropertyId ?? ""}
          disabled={choices.length === 0}
          onChange={(event) => onPatch({ groupPropertyId: event.currentTarget.value === "" ? null : event.currentTarget.value })}
        >
          <option value="">{choices.length === 0 ? "还没有单选或状态" : "选择属性"}</option>
          {choices.map((property) => (
            <option key={property.id} value={property.id}>
              {property.name}
            </option>
          ))}
        </select>
      </label>
    </div>
  );
}

export function RecordViews({
  detail,
  rows,
  onCommit,
  onEditGroup,
  onPatch,
}: {
  detail: DatabaseDetail;
  rows: readonly DatabaseQueryRow[];
  onCommit: (row: DatabaseQueryRow, property: DatabaseProperty, value: unknown) => Promise<void>;
  onEditGroup: (row: DatabaseQueryRow, property: DatabaseProperty) => void;
  onPatch: (patch: Partial<ViewConfig>) => void;
}) {
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: viewKeyboardCoordinates,
      keyboardCodes: { start: ["Space"], cancel: ["Escape"], end: ["Space"] },
    }),
  );
  const [live, setLive] = useState("");
  if (detail.type === "table") {
    return null;
  }
  const grouped = groupProperty(detail);
  const cover = detail.type === "gallery" ? propertyById(detail, detail.coverPropertyId) : null;
  const dateProperty = detail.type === "calendar" ? propertyById(detail, detail.datePropertyId) : null;
  const dateOk = dateProperty?.type === "date" ? dateProperty : null;

  function onDragEnd(event: DragEndEvent) {
    const property = detail.type === "calendar" ? dateOk : grouped;
    const rowId = String(event.active.id).startsWith("card:") ? String(event.active.id).slice(5) : "";
    const row = rows.find((item) => item.id === rowId);
    const data = event.over?.data.current as Partial<DropData> | undefined;
    if (!property || !row || !event.over || !data || !("value" in data)) {
      setLive("已取消拖动");
      return;
    }
    const next = data.value ?? null;
    const label = typeof data.label === "string" ? data.label : "";
    const current = cellString(row, property.id);
    if (current === next) {
      setLive(`已放到${label}`);
      return;
    }
    void onCommit(row, property, next).then(
      () => setLive(`已放到${label}`),
      () => setLive(""),
    );
  }

  let body: ReactNode = null;
  if (detail.type === "calendar") {
    body = dateOk ? (
      <CalendarView rows={rows} property={dateOk} onCommit={onCommit} />
    ) : (
      <p className="note">先选一个日期属性</p>
    );
  } else if (detail.type === "board" && !grouped) {
    body = <BoardEmpty detail={detail} onPatch={onPatch} />;
  } else if (!grouped) {
    body = (
      <PlainCards rows={rows} className={detail.type === "gallery" ? "db-gallery" : "db-list"} cardClass={detail.type === "gallery" ? "db-gcard" : "db-list-row"} cover={cover} />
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
      onDragStart={() => setLive("已拿起")}
      onDragCancel={() => setLive("已取消拖动")}
      onDragEnd={onDragEnd}
    >
      <p className="db-live" role="status">
        {live}
      </p>
      {body}
    </DndContext>
  );
}
