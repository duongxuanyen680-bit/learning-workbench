import {
  propertyWritable,
  propertyOption,
  type DatabaseDetail,
  type ViewConfig,
  type DatabaseQueryRow,
  type PropertyType,
  type DatabaseProperty,
} from "@workbench/domain";
import { useEffect, useId, useLayoutEffect, useRef, useState, type UIEvent } from "react";
import { useLeave } from "../ui/motion";
import { loadDatabaseCsv } from "../api/databases";
import { CLIENT_ROW_CAP, useDatabaseSheet, type DatabaseSheet } from "./database-sheet";
import { ViewBar, RecordViews } from "./database-views";
import { useNarrow } from "../ui/narrow";
import { CsvImportDialog, RelationDialog, ChoiceDialog, FileDialog } from "./database-pickers";
import { FilterControls } from "./view-filters";
import { downloadText } from "../platform/download";
import { isNumeric, shownValue, cellText, CellEditor } from "./database-cells";
import { pageLabel } from "../pages/page-tree";
import { Grip } from "../ui/icon";
import { pageHref } from "../platform/nav";
import { GROUP_LABEL, ColumnDialog, PropertyEditDialog } from "./database-columns";
import { Modal, DialogCancel } from "../ui/dialog";

function boardGroupHint(detail: DatabaseDetail): string | undefined {
  if (detail.type !== "board") {
    return undefined;
  }
  const property = detail.properties.find((item) => item.id === detail.groupPropertyId);
  if (property && (property.type === "select" || property.type === "status")) {
    return undefined;
  }
  return "board-group-note";
}

const WINDOW_ROWS = 30;
const OVERSCAN = 4;

function AnchorMenu({
  label,
  top,
  left,
  onDismiss,
  onEscape,
  onDelete,
  onEdit,
}: {
  label: string;
  top: number;
  left: number;
  onDismiss: () => void;
  onEscape: () => void;
  onDelete: () => void;
  onEdit?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const menu = useLeave(ref, "menu");
  useEffect(() => {
    ref.current?.querySelector<HTMLElement>("[role=menuitem]")?.focus();
  }, []);
  useEffect(() => {
    function onPointer(event: PointerEvent) {
      const target = event.target;
      if (target instanceof Node && ref.current?.contains(target)) {
        return;
      }
      const element = target instanceof Element ? target : target instanceof Node ? target.parentElement : null;
      if (element?.closest(".db-row-handle, .db-col-btn")) {
        return;
      }
      onDismiss();
    }
    document.addEventListener("pointerdown", onPointer, true);
    return () => document.removeEventListener("pointerdown", onPointer, true);
  }, [onDismiss]);
  return (
    <div
      ref={menu}
      id="db-menu"
      role="menu"
      aria-label={label}
      className="db-menu"
      style={{ top, left }}
      onKeyDown={(event) => {
        const items = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>("[role=menuitem]"));
        const at = items.indexOf(document.activeElement as HTMLButtonElement);
        if (event.key === "ArrowDown" || event.key === "ArrowUp") {
          event.preventDefault();
          const next = event.key === "ArrowDown" ? (at + 1) % items.length : (at - 1 + items.length) % items.length;
          items[next]?.focus();
        } else if (event.key === "Escape") {
          event.preventDefault();
          onEscape();
        }
      }}
      onBlur={(event) => {
        const next = event.relatedTarget;
        if (next instanceof Node && event.currentTarget.contains(next)) {
          return;
        }
        if (next instanceof Element && next.closest(".db-row-handle, .db-col-btn")) {
          return;
        }
        if (next === null) {
          return;
        }
        onDismiss();
      }}
    >
      {onEdit ? (
        <button type="button" role="menuitem" onClick={onEdit}>
          编辑
        </button>
      ) : null}
      <button type="button" role="menuitem" onClick={onDelete}>
        删除
      </button>
    </div>
  );
}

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

const NAME_COLUMN_MIN = 160;

type TableProps = { databaseId: string; variant: "page" | "inline" };

export function DatabaseTable(props: TableProps) {
  return <OpenDatabase key={props.databaseId} {...props} />;
}

function OpenDatabase({ databaseId, variant }: TableProps) {
  const state = useDatabaseSheet(databaseId);
  if (state.phase === "loading") {
    return <p role="status" className="loading">正在读取</p>;
  }
  if (state.phase === "error") {
    return (
      <p role="alert">
        没能读取表格。
        <button type="button" className="ghost" onClick={state.retry}>
          重试
        </button>
      </p>
    );
  }
  return <Sheet databaseId={databaseId} variant={variant} sheet={state.sheet} />;
}

/** 读好的表。重新读取时整个重建，所以打开的菜单、对话框和滚动位置不用逐个清掉。 */
function Sheet({ databaseId, variant, sheet }: TableProps & { sheet: DatabaseSheet }) {
  const { detail, rows } = sheet;
  const rowPx = useNarrow() ? 44 : 40;
  const [scrollIndex, setScrollIndex] = useState(0);
  const [csvOpen, setCsvOpen] = useState(false);
  const [imported, setImported] = useState<string | null>(null);
  const [dialog, setDialog] = useState<
    | null
    | { kind: "column" }
    | { kind: "delete-row"; row: DatabaseQueryRow }
    | { kind: "delete-column"; property: DatabaseProperty }
    | { kind: "choice"; row: DatabaseQueryRow; property: DatabaseProperty }
    | { kind: "file"; row: DatabaseQueryRow; property: DatabaseProperty }
    | { kind: "edit"; property: DatabaseProperty }
    | { kind: "relation"; row: DatabaseQueryRow; property: DatabaseProperty }
  >(null);
  const [edit, setEdit] = useState<{ rowId: string; propertyId: string } | null>(null);
  const [menu, setMenu] = useState<{ kind: "row" | "column"; id: string; label: string; top: number; left: number } | null>(null);
  const [columnsOverflow, setColumnsOverflow] = useState(false);
  const scrollHintId = useId();
  const returnFocusRef = useRef<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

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

  function onScroll(event: UIEvent<HTMLDivElement>) {
    const el = event.currentTarget;
    const index = Math.floor(el.scrollTop / rowPx);
    setScrollIndex((prev) => (prev === index ? prev : index));
    loadNearEnd(el);
  }

  function focusBack() {
    const id = returnFocusRef.current;
    returnFocusRef.current = null;
    window.setTimeout(() => {
      const node = id ? document.getElementById(id) : null;
      if (node instanceof HTMLElement) {
        node.focus();
        return;
      }
      scroller.current?.focus();
    }, 0);
  }

  function placeMenu(kind: "row" | "column", id: string, label: string, anchor: HTMLElement) {
    const rect = anchor.getBoundingClientRect();
    const left = Math.max(8, Math.min(rect.left, window.innerWidth - 168));
    const top = rect.bottom;
    setMenu((current) => (current?.kind === kind && current.id === id ? null : { kind, id, label, top, left }));
  }

  useEffect(() => {
    if (!menu) {
      return;
    }
    const kind = menu.kind;
    const id = menu.id;
    const anchorId = kind === "row" ? `db-row-menu-${id}` : `db-col-menu-${id}`;
    const scrollerEl = scroller.current;
    function place() {
      const button = document.getElementById(anchorId);
      const scrollBox = scroller.current;
      const rect = button instanceof HTMLElement ? button.getBoundingClientRect() : null;
      const box = scrollBox?.getBoundingClientRect();
      const outside =
        rect && box ? rect.bottom <= box.top || rect.top >= box.bottom || rect.right <= box.left || rect.left >= box.right : true;
      if (!(button instanceof HTMLElement) || !scrollBox || !rect || outside) {
        setMenu(null);
        window.setTimeout(() => {
          const node = document.getElementById(anchorId);
          if (node instanceof HTMLElement) {
            node.focus();
            return;
          }
          scroller.current?.focus();
        }, 0);
        return;
      }
      const left = Math.max(8, Math.min(rect.left, window.innerWidth - 168));
      const top = rect.bottom;
      setMenu((current) => {
        if (!current || current.kind !== kind || current.id !== id || (current.top === top && current.left === left)) {
          return current;
        }
        return { ...current, top, left };
      });
    }
    place();
    window.addEventListener("scroll", place, true);
    window.addEventListener("resize", place);
    scrollerEl?.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("scroll", place, true);
      window.removeEventListener("resize", place);
      scrollerEl?.removeEventListener("scroll", place, true);
    };
  }, [menu?.id, menu?.kind, scrollIndex, detail.type]);

  useEffect(() => {
    const el = scroller.current;
    if (!el || detail.type !== "table") {
      setColumnsOverflow(false);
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

  function closeMenu(restore: boolean) {
    const current = menu;
    setMenu(null);
    if (!restore || !current) {
      return;
    }
    const id = current.kind === "row" ? `db-row-menu-${current.id}` : `db-col-menu-${current.id}`;
    window.setTimeout(() => document.getElementById(id)?.focus(), 0);
  }

  function deleteFromMenu() {
    if (!menu) {
      return;
    }
    if (menu.kind === "row") {
      const row = rows.find((item) => item.id === menu.id);
      if (!row) {
        setMenu(null);
        return;
      }
      returnFocusRef.current = `db-row-menu-${row.id}`;
      setMenu(null);
      setDialog({ kind: "delete-row", row });
      return;
    }
    const property = detail.properties.find((item) => item.id === menu.id);
    if (!property) {
      setMenu(null);
      return;
    }
    returnFocusRef.current = `db-col-menu-${property.id}`;
    setMenu(null);
    setDialog({ kind: "delete-column", property });
  }

  function focusCell(rowId: string, propertyId: string) {
    const node = document.getElementById(`cell-${rowId}-${propertyId}`);
    node?.focus();
  }

  function closeCell(row: DatabaseQueryRow, property: DatabaseProperty) {
    setDialog(null);
    window.setTimeout(() => focusCell(row.id, property.id), 0);
  }

  function saveView(patch: Partial<ViewConfig>): Promise<void> {
    setMenu(null);
    return sheet.saveView(patch);
  }

  const start = Math.max(0, scrollIndex - OVERSCAN);
  const end = Math.min(rows.length, start + WINDOW_ROWS);
  const visible = rows.slice(start, end);
  const top = start * rowPx;
  const bottom = Math.max(0, rows.length - end) * rowPx;
  const columnWidths = detail.properties.map((property) => columnWidth(property.type));
  const tableMin = NAME_COLUMN_MIN + columnWidths.reduce((sum, width) => sum + width, 0);
  const createClass = variant === "page" ? "primary" : "ghost";
  const createButton = (
    <button type="button" className={createClass} disabled={sheet.addingRow} onClick={() => void sheet.addRow()}>
      新建
    </button>
  );

  return (
    <div
      className="db-block"
      onKeyDown={(event) => {
        if (event.target instanceof Element && event.target.closest("[data-db-drag]")) {
          return;
        }
        event.stopPropagation();
      }}
      onPointerDown={(event) => event.stopPropagation()}
      onMouseDown={(event) => event.stopPropagation()}
    >
      {imported ? <p role="status">{imported}</p> : null}
      {sheet.notice ? <p role="alert">{sheet.notice}</p> : null}
      {csvOpen ? (
        <CsvImportDialog
          databaseId={databaseId}
          onClose={() => setCsvOpen(false)}
          onImported={async () => {
            await sheet.reloadRows();
            setCsvOpen(false);
            setImported("已追加到这个库");
          }}
        />
      ) : null}
      {sheet.capped ? <p role="status">还有更多，这里先显示 {CLIENT_ROW_CAP} 行</p> : null}
      <FilterControls
        detail={detail}
        onSave={saveView}
        leading={
          <ViewBar
            detail={detail}
            groupDescribedBy={boardGroupHint(detail)}
            onPatch={(patch) => {
              void saveView(patch);
            }}
          />
        }
        trailing={
          <>
            <button
              type="button"
              className="ghost"
              onClick={() => {
                void loadDatabaseCsv(databaseId).then(
                  (csv) => downloadText("数据库.csv", csv, "text/csv;charset=utf-8"),
                  () => sheet.setNotice("没能导出"),
                );
              }}
            >
              导出 CSV
            </button>
            <button type="button" className="ghost" onClick={() => setCsvOpen(true)}>
              导入 CSV
            </button>
            <button type="button" className="ghost" onClick={() => setDialog({ kind: "column" })}>
              新列
            </button>
            {rows.length > 0 ? createButton : null}
          </>
        }
      />
      {rows.length === 0 ? (
        <div className="db-empty">
          <p className="note">还没有行</p>
          {createButton}
        </div>
      ) : null}
      {detail.type === "table" ? (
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
        onScroll={onScroll}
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
                {detail.properties.map((property) => {
                  const open = menu?.kind === "column" && menu.id === property.id;
                  return (
                    <th key={property.id} scope="col" className={isNumeric(property.type) ? "num" : undefined}>
                      <button
                        type="button"
                        id={`db-col-menu-${property.id}`}
                        className="db-col-btn"
                        aria-haspopup="menu"
                        aria-expanded={open}
                        aria-controls={open ? "db-menu" : undefined}
                        onClick={(event) => placeMenu("column", property.id, `${property.name}的列菜单`, event.currentTarget)}
                      >
                        {property.name}
                      </button>
                    </th>
                  );
                })}
              </tr>
            </thead>
            <tbody>
              {top > 0 ? (
                <tr aria-hidden="true">
                  <td colSpan={detail.properties.length + 1} style={{ height: top, padding: 0, border: 0 }} />
                </tr>
              ) : null}
              {visible.map((row) => {
                const label = pageLabel(row.title);
                return (
                  <tr key={row.id} data-db-row="" style={{ height: rowPx }}>
                    <td className="db-sticky">
                      <div className="db-name-row">
                        <button
                          type="button"
                          id={`db-row-menu-${row.id}`}
                          className="db-row-handle"
                          aria-label={`${label}的行菜单`}
                          aria-haspopup="menu"
                          aria-expanded={menu?.kind === "row" && menu.id === row.id}
                          aria-controls={menu?.kind === "row" && menu.id === row.id ? "db-menu" : undefined}
                          onClick={(event) => placeMenu("row", row.id, `${label}的行菜单`, event.currentTarget)}
                        >
                          <Grip size="card" />
                        </button>
                        <a className="db-name" href={pageHref(row.id)}>
                          {label}
                        </a>
                      </div>
                    </td>
                    {detail.properties.map((property) => {
                      const value = shownValue(row, property);
                      const numeric = isNumeric(property.type) || typeof value === "number";
                      const editing = edit?.rowId === row.id && edit.propertyId === property.id;
                      if (property.type === "relation") {
                        const shown = cellText(property, value);
                        const visible = shown === "" ? "选择要关联的行" : shown;
                        return (
                          <td key={property.id}>
                            <button
                              type="button"
                              id={`cell-${row.id}-${property.id}`}
                              className="db-cell"
                              aria-label={`${property.name} ${label} ${visible}`}
                              onClick={() => setDialog({ kind: "relation", row, property })}
                            >
                              {visible}
                            </button>
                          </td>
                        );
                      }
                      if (!propertyWritable(property.type)) {
                        return (
                          <td key={property.id} className={numeric ? "num" : undefined}>
                            <span className="db-read">{cellText(property, value)}</span>
                          </td>
                        );
                      }
                      if (property.type === "checkbox") {
                        return (
                          <td key={property.id}>
                            <label className="db-check-hit">
                            <input
                              className="db-check"
                              type="checkbox"
                              aria-label={`${property.name} ${label}`}
                              checked={value === true}
                              onChange={(event) => {
                                void sheet.saveValue(row, property, event.currentTarget.checked).catch(() => undefined);
                              }}
                            />
                            </label>
                          </td>
                        );
                      }
                      if (editing && (property.type === "text" || property.type === "number" || property.type === "url" || property.type === "email" || property.type === "phone" || property.type === "date")) {
                        return (
                          <td key={property.id} className={numeric ? "num" : undefined}>
                            <CellEditor
                              label={`${property.name} ${label}`}
                              property={property}
                              value={value}
                              onCancel={() => {
                                setEdit(null);
                                window.setTimeout(() => focusCell(row.id, property.id), 0);
                              }}
                              onCommit={(text) => {
                                setEdit(null);
                                void sheet.saveText(row, property, text);
                              }}
                            />
                          </td>
                        );
                      }
                      return (
                        <td key={property.id} className={numeric ? "num" : undefined}>
                          <button
                            type="button"
                            id={`cell-${row.id}-${property.id}`}
                            className="db-cell"
                            aria-label={`${property.name} ${label}`}
                            onClick={() => {
                              if (property.type === "select" || property.type === "multi_select" || property.type === "status") {
                                setDialog({ kind: "choice", row, property });
                                return;
                              }
                              if (property.type === "file") {
                                setDialog({ kind: "file", row, property });
                                return;
                              }
                              setEdit({ rowId: row.id, propertyId: property.id });
                            }}
                          >
                            {property.type === "status" && typeof value === "string" ? (
                              <>
                                <span className="db-badge">{propertyOption(property, value)?.name ?? ""}</span>
                                <span>{propertyOption(property, value)?.group ? GROUP_LABEL[propertyOption(property, value)!.group!] : ""}</span>
                              </>
                            ) : (
                              cellText(property, value)
                            )}
                          </button>
                        </td>
                      );
                    })}
                  </tr>
                );
              })}
              {bottom > 0 ? (
                <tr aria-hidden="true">
                  <td colSpan={detail.properties.length + 1} style={{ height: bottom, padding: 0, border: 0 }} />
                </tr>
              ) : null}
            </tbody>
          </table>
        </div>
      </>
      ) : (
        <RecordViews
          detail={detail}
          rows={rows}
          onCommit={sheet.saveValue}
          onEditGroup={(row, property) => setDialog({ kind: "choice", row, property })}
          onPatch={(patch) => {
            void saveView(patch);
          }}
        />
      )}
      {dialog?.kind === "column" ? (
        <ColumnDialog
          databaseId={databaseId}
          properties={detail.properties}
          previewRow={rows[0] ?? null}
          onClose={() => setDialog(null)}
          onCreate={async (input) => {
            await sheet.addColumn(input);
            setDialog(null);
          }}
        />
      ) : null}
      {menu ? (
        <AnchorMenu
          label={menu.label}
          top={menu.top}
          left={menu.left}
          onDismiss={() => closeMenu(false)}
          onEscape={() => closeMenu(true)}
          onDelete={deleteFromMenu}
          onEdit={
            menu.kind === "column" &&
            detail.properties.some((item) => item.id === menu.id && (item.type === "relation" || item.type === "rollup" || item.type === "formula"))
              ? () => {
                  const property = detail.properties.find((item) => item.id === menu.id);
                  if (!property) {
                    return;
                  }
                  returnFocusRef.current = `db-col-menu-${property.id}`;
                  setMenu(null);
                  setDialog({ kind: "edit", property });
                }
              : undefined
          }
        />
      ) : null}
      {dialog?.kind === "edit" ? (
        <PropertyEditDialog
          databaseId={databaseId}
          property={dialog.property}
          properties={detail.properties}
          previewRow={rows[0] ?? null}
          onClose={() => {
            setDialog(null);
            focusBack();
          }}
          onSaved={async () => {
            await sheet.refresh();
            setDialog(null);
            focusBack();
          }}
        />
      ) : null}
      {dialog?.kind === "relation" ? (
        <RelationDialog
          property={dialog.property}
          value={shownValue(dialog.row, dialog.property)}
          onClose={() => closeCell(dialog.row, dialog.property)}
          onSave={async (ids) => {
            await sheet.saveRelation(dialog.row.id, dialog.property.id, ids);
            closeCell(dialog.row, dialog.property);
          }}
        />
      ) : null}
      {dialog?.kind === "delete-row" ? (
        <Modal title="删除行" onClose={() => { setDialog(null); focusBack(); }}>
          <p>把「{pageLabel(dialog.row.title)}」放进垃圾箱。</p>
          <div className="dialog-actions">
            <DialogCancel />
            <button
              type="button"
              className="ghost"
              onClick={() => {
                const row = dialog.row;
                setDialog(null);
                returnFocusRef.current = null;
                window.setTimeout(() => scroller.current?.focus(), 0);
                void sheet.deleteRow(row.id);
              }}
            >
              删除
            </button>
          </div>
        </Modal>
      ) : null}
      {dialog?.kind === "delete-column" ? (
        <Modal title="删除列" onClose={() => { setDialog(null); focusBack(); }}>
          <p>删除列「{dialog.property.name}」。这一列的格子会一起去掉。</p>
          <div className="dialog-actions">
            <DialogCancel />
            <button
              type="button"
              className="ghost"
              onClick={() => {
                const property = dialog.property;
                setDialog(null);
                returnFocusRef.current = null;
                window.setTimeout(() => scroller.current?.focus(), 0);
                void sheet.deleteColumn(property.id);
              }}
            >
              删除
            </button>
          </div>
        </Modal>
      ) : null}
      {dialog?.kind === "choice" ? (
        <ChoiceDialog
          property={dialog.property}
          value={shownValue(dialog.row, dialog.property)}
          onClose={() => closeCell(dialog.row, dialog.property)}
          onSave={async (value) => {
            await sheet.saveValue(dialog.row, dialog.property, value);
            closeCell(dialog.row, dialog.property);
          }}
        />
      ) : null}
      {dialog?.kind === "file" ? (
        <FileDialog
          onClose={() => closeCell(dialog.row, dialog.property)}
          onSave={async (fileId) => {
            await sheet.saveValue(dialog.row, dialog.property, fileId);
            closeCell(dialog.row, dialog.property);
          }}
        />
      ) : null}
    </div>
  );
}
