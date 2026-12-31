import type { DatabaseQueryRow, PublicCell, DatabaseProperty } from "@workbench/domain";
import type { DropData } from "./card-keys";
import type { ReactNode } from "react";
import { useDroppable, useDraggable } from "@dnd-kit/core";
import { CSS } from "@dnd-kit/utilities";
import { pageLabel } from "../pages/page-tree";
import { Grip } from "../ui/icon";
import { pageHref } from "../platform/nav";
import { fileContentPath } from "../api/files";

// 单列或单月先画 200 张。刚放下的那张如果落在窗口外，多画这一张，避免拖进去却看不见。
export const DRAW_CAP = 200;

const IMAGE_EXT = /\.(png|jpe?g|webp|gif)$/i;

export function cellString(row: DatabaseQueryRow, propertyId: string): string | null {
  const value = row.cells[propertyId];
  return typeof value === "string" ? value : null;
}

function fileOf(value: PublicCell | null | undefined): { fileId: string; name: string | null } | null {
  if (!value || typeof value !== "object" || Array.isArray(value) || "error" in value || typeof value.fileId !== "string") {
    return null;
  }
  return { fileId: value.fileId, name: typeof value.name === "string" ? value.name : null };
}

export function takeWithPin(list: readonly DatabaseQueryRow[], budget: { left: number }, pinId: string | null): DatabaseQueryRow[] {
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

export function drawn(rows: readonly DatabaseQueryRow[], pinId: string | null): { shown: DatabaseQueryRow[]; more: boolean } {
  return { shown: takeWithPin(rows, { left: DRAW_CAP }, pinId), more: rows.length > DRAW_CAP };
}

export function MoreCards() {
  return <p role="status">还有更多，这里先显示 200 张</p>;
}

export function DropSpot({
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

export function DragCard({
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
            <Grip size="card" />
          </button>
        ) : null}
        <a className="db-card-title" href={pageHref(row.id)}>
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

export function Cover({ property, row }: { property: DatabaseProperty | null; row: DatabaseQueryRow }) {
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
