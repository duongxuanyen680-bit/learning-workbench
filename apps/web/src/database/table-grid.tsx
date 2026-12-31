import { propertyOption, propertyWritable, type DatabaseProperty, type DatabaseQueryRow, type PropertyType } from "@workbench/domain";
import { useEffect, useId, useLayoutEffect, useState, type RefObject } from "react";
import { pageLabel } from "../pages/page-tree";
import { pageHref } from "../platform/nav";
import { Grip } from "../ui/icon";
import { useNarrow } from "../ui/narrow";
import { AnchorMenu, menuButtonId, useAnchorMenu } from "./anchor-menu";
import { CellEditor, cellText, isNumeric, shownValue } from "./database-cells";
import { GROUP_LABEL } from "./database-columns";
import type { DatabaseSheet } from "./database-sheet";
import { cellId, type SheetDialog } from "./sheet-dialogs";

const WINDOW_ROWS = 30;
const OVERSCAN = 4;
const NAME_COLUMN_MIN = 160;

function columnWidth(type: PropertyType): number {
  if (type === "checkbox") {
    return 88;
  }
  if (type === "number") {
    return 120;
  }
  if (type === "date" || type === "created_time" || type === "edited_time") {
    return 140;
  }
  return 160;
}

/** 点开格子时要用的对话框。没有的直接在格子里改。 */
function dialogFor(type: PropertyType): "relation" | "choice" | "file" | null {
  if (type === "relation" || type === "file") {
    return type;
  }
  return type === "select" || type === "multi_select" || type === "status" ? "choice" : null;
}

function StatusText({ property, value }: { property: DatabaseProperty; value: string }) {
  const option = propertyOption(property, value);
  return (
    <>
      <span className="db-badge">{option?.name ?? ""}</span>
      <span>{option?.group ? GROUP_LABEL[option.group] : ""}</span>
    </>
  );
}

function TableCell({
  row,
  property,
  editing,
  onEdit,
  onOpen,
  onCheck,
  onCommit,
}: {
  row: DatabaseQueryRow;
  property: DatabaseProperty;
  editing: boolean;
  onEdit: (editing: boolean) => void;
  onOpen: (dialog: SheetDialog) => void;
  onCheck: (checked: boolean) => void;
  onCommit: (text: string) => void;
}) {
  const value = shownValue(row, property);
  const label = `${property.name} ${pageLabel(row.title)}`;
  const className = isNumeric(property.type) || typeof value === "number" ? "num" : undefined;
  const dialog = dialogFor(property.type);
  if (dialog === null && !propertyWritable(property.type)) {
    return (
      <td className={className}>
        <span className="db-read">{cellText(property, value)}</span>
      </td>
    );
  }
  if (property.type === "checkbox") {
    return (
      <td>
        <label className="db-check-hit">
          <input className="db-check" type="checkbox" aria-label={label} checked={value === true} onChange={(event) => onCheck(event.currentTarget.checked)} />
        </label>
      </td>
    );
  }
  if (editing) {
    return (
      <td className={className}>
        <CellEditor label={label} property={property} value={value} onCancel={() => onEdit(false)} onCommit={onCommit} />
      </td>
    );
  }
  const linked = property.type === "relation" ? cellText(property, value) || "选择要关联的行" : null;
  return (
    <td className={className}>
      <button
        type="button"
        id={cellId(row.id, property.id)}
        className="db-cell"
        aria-label={linked === null ? label : `${label} ${linked}`}
        onClick={() => (dialog === null ? onEdit(true) : onOpen({ kind: dialog, row, property }))}
      >
        {linked ?? (property.type === "status" && typeof value === "string" ? <StatusText property={property} value={value} /> : cellText(property, value))}
      </button>
    </td>
  );
}

function FillerRow({ height, columns }: { height: number; columns: number }) {
  return height > 0 ? (
    <tr aria-hidden="true">
      <td colSpan={columns} style={{ height, padding: 0, border: 0 }} />
    </tr>
  ) : null;
}

/** 表格视图：只画看得见的行，滚到底部附近时接着读，行和列的菜单也在这里。 */
export function TableGrid({
  sheet,
  scroller,
  focusSoon,
  onOpen,
}: {
  sheet: DatabaseSheet;
  scroller: RefObject<HTMLDivElement | null>;
  /** 把焦点放到这个元素上；它不在时放到表格上。 */
  focusSoon: (id: string) => void;
  onOpen: (dialog: SheetDialog) => void;
}) {
  const { detail, rows } = sheet;
  const rowPx = useNarrow() ? 44 : 40;
  const [scrollIndex, setScrollIndex] = useState(0);
  const [edit, setEdit] = useState<{ rowId: string; propertyId: string } | null>(null);
  const [columnsOverflow, setColumnsOverflow] = useState(false);
  const scrollHintId = useId();
  const { menu, isOpen, toggle, close } = useAnchorMenu(scroller, focusSoon, scrollIndex);

  useLayoutEffect(() => {
    setScrollIndex(0);
    if (scroller.current) {
      scroller.current.scrollTop = 0;
    }
  }, [sheet.batch]);

  function loadNearEnd(el: HTMLElement) {
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - rowPx * 12) {
      void sheet.loadMore();
    }
  }

  useEffect(() => {
    if (scroller.current) {
      loadNearEnd(scroller.current);
    }
  }, [sheet.batch, rows.length, rowPx]);

  useEffect(() => {
    const el = scroller.current;
    if (!el) {
      return;
    }
    const update = () => {
      const next = el.scrollWidth > el.clientWidth + 1;
      setColumnsOverflow((current) => (current === next ? current : next));
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    const table = el.querySelector("table");
    if (table) {
      observer.observe(table);
    }
    return () => observer.disconnect();
  }, [detail, rows.length]);

  const start = Math.max(0, scrollIndex - OVERSCAN);
  const end = Math.min(rows.length, start + WINDOW_ROWS);
  const columnWidths = detail.properties.map((property) => columnWidth(property.type));
  const tableMin = NAME_COLUMN_MIN + columnWidths.reduce((sum, width) => sum + width, 0);
  const menuRow = menu?.kind === "row" ? rows.find((row) => row.id === menu.id) : undefined;
  const menuColumn = menu?.kind === "column" ? detail.properties.find((property) => property.id === menu.id) : undefined;
  const editable = menuColumn && (menuColumn.type === "relation" || menuColumn.type === "rollup" || menuColumn.type === "formula") ? menuColumn : null;

  function openFromMenu(dialog: SheetDialog) {
    close();
    onOpen(dialog);
  }

  return (
    <>
      {columnsOverflow ? (
        <p className="db-label" id={scrollHintId}>
          左右滑动查看其余列
        </p>
      ) : null}
      <div
        ref={scroller}
        className="db-scroll"
        role="region"
        aria-label="表格"
        aria-describedby={columnsOverflow ? scrollHintId : undefined}
        tabIndex={0}
        data-row-count={rows.length}
        onScroll={(event) => {
          setScrollIndex(Math.floor(event.currentTarget.scrollTop / rowPx));
          loadNearEnd(event.currentTarget);
        }}
        onKeyDown={(event) => {
          if (event.target !== event.currentTarget) {
            return;
          }
          const el = event.currentTarget;
          if (event.key === "PageDown") {
            el.scrollTop += el.clientHeight;
            event.preventDefault();
          } else if (event.key === "PageUp") {
            el.scrollTop -= el.clientHeight;
            event.preventDefault();
          } else if (event.key === "Home") {
            el.scrollTop = 0;
            event.preventDefault();
          } else if (event.key === "End") {
            el.scrollTop = el.scrollHeight;
            event.preventDefault();
          } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
            el.scrollLeft += event.key === "ArrowRight" ? 80 : -80;
            event.preventDefault();
          }
        }}
      >
        <table className="db-table" style={{ minWidth: tableMin }}>
          <colgroup>
            <col />
            {detail.properties.map((property, index) => (
              <col key={property.id} style={{ width: columnWidths[index] }} />
            ))}
          </colgroup>
          <thead>
            <tr>
              <th scope="col" className="db-sticky">
                <span className="db-head-label">名称</span>
              </th>
              {detail.properties.map((property) => (
                <th key={property.id} scope="col" className={isNumeric(property.type) ? "num" : undefined}>
                  <button
                    type="button"
                    id={menuButtonId("column", property.id)}
                    className="db-col-btn"
                    aria-haspopup="menu"
                    aria-expanded={isOpen("column", property.id)}
                    aria-controls={isOpen("column", property.id) ? "db-menu" : undefined}
                    onClick={(event) => toggle("column", property.id, `${property.name}的列菜单`, event.currentTarget)}
                  >
                    {property.name}
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            <FillerRow height={start * rowPx} columns={detail.properties.length + 1} />
            {rows.slice(start, end).map((row) => {
              const label = pageLabel(row.title);
              return (
                <tr key={row.id} data-db-row="" style={{ height: rowPx }}>
                  <td className="db-sticky">
                    <div className="db-name-row">
                      <button
                        type="button"
                        id={menuButtonId("row", row.id)}
                        className="db-row-handle"
                        aria-label={`${label}的行菜单`}
                        aria-haspopup="menu"
                        aria-expanded={isOpen("row", row.id)}
                        aria-controls={isOpen("row", row.id) ? "db-menu" : undefined}
                        onClick={(event) => toggle("row", row.id, `${label}的行菜单`, event.currentTarget)}
                      >
                        <Grip size="card" />
                      </button>
                      <a className="db-name" href={pageHref(row.id)}>
                        {label}
                      </a>
                    </div>
                  </td>
                  {detail.properties.map((property) => (
                    <TableCell
                      key={property.id}
                      row={row}
                      property={property}
                      editing={edit?.rowId === row.id && edit.propertyId === property.id}
                      onEdit={(editing) => {
                        setEdit(editing ? { rowId: row.id, propertyId: property.id } : null);
                        if (!editing) {
                          focusSoon(cellId(row.id, property.id));
                        }
                      }}
                      onOpen={onOpen}
                      onCheck={(checked) => void sheet.saveValue(row, property, checked).catch(() => undefined)}
                      onCommit={(text) => {
                        setEdit(null);
                        void sheet.saveText(row, property, text);
                      }}
                    />
                  ))}
                </tr>
              );
            })}
            <FillerRow height={Math.max(0, rows.length - end) * rowPx} columns={detail.properties.length + 1} />
          </tbody>
        </table>
      </div>
      {menu ? (
        <AnchorMenu
          label={menu.label}
          top={menu.top}
          left={menu.left}
          onDismiss={close}
          onEscape={() => {
            close();
            focusSoon(menuButtonId(menu.kind, menu.id));
          }}
          onDelete={() => {
            if (menuRow) {
              openFromMenu({ kind: "delete-row", row: menuRow });
            } else if (menuColumn) {
              openFromMenu({ kind: "delete-column", property: menuColumn });
            } else {
              close();
            }
          }}
          onEdit={editable ? () => openFromMenu({ kind: "edit", property: editable }) : undefined}
        />
      ) : null}
    </>
  );
}
