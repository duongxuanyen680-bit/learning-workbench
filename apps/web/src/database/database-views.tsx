import {
  propertyOption,
  type ViewType,
  type DatabaseQueryRow,
  type DatabaseDetail,
  type DatabaseProperty,
  type ViewConfig,
} from "@workbench/domain";
import { cellString, drawn, DropSpot, DragCard, Cover, MoreCards } from "./record-cards";
import { pageLabel } from "../pages/page-tree";
import { useRef, useState, type ReactNode } from "react";
import { useThumb, useFlip } from "../ui/motion";
import { useCardSensors, type DropData, type Flow } from "./card-keys";
import { closestCenter, DndContext, type DragEndEvent } from "@dnd-kit/core";
import { CalendarView } from "./calendar-view";

const VIEW_LABEL: Record<ViewType, string> = {
  table: "表格",
  board: "看板",
  list: "列表",
  gallery: "画廊",
  calendar: "日历",
};

type Bucket = {
  id: string;
  label: string;
  value: string | null;
  rows: DatabaseQueryRow[];
};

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

function GroupButton({ row, property, onEdit }: { row: DatabaseQueryRow; property: DatabaseProperty; onEdit: (row: DatabaseQueryRow, property: DatabaseProperty) => void }) {
  return (
    <button type="button" className="ghost db-hit" aria-label={`${pageLabel(row.title)}的${property.name}`} onClick={() => onEdit(row, property)}>
      {propertyOption(property, cellString(row, property.id))?.name ?? "未分组"}
    </button>
  );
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
  const { sensors, takeAim } = useCardSensors();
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
    const aim = takeAim();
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
        takeAim();
        setLive("已拿起");
      }}
      onDragCancel={() => {
        holdCards();
        takeAim();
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
