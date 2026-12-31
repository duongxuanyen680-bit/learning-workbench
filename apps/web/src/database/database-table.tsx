import { csvExportNote, type DatabaseDetail } from "@workbench/domain";
import { useRef, useState } from "react";
import { loadDatabaseCsv } from "../api/databases";
import { downloadText } from "../platform/download";
import { returnFocusSoon } from "../ui/menu";
import { CsvImportDialog } from "./database-pickers";
import { CLIENT_ROW_CAP, useDatabaseSheet, type DatabaseSheet } from "./database-sheet";
import { RecordViews, ViewBar } from "./database-views";
import { SheetDialogs, type SheetDialog } from "./sheet-dialogs";
import { TableGrid } from "./table-grid";
import { FilterControls } from "./view-filters";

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
  const [csvOpen, setCsvOpen] = useState(false);
  const [outcome, setOutcome] = useState<string | null>(null);
  const [dialog, setDialog] = useState<SheetDialog | null>(null);
  const scroller = useRef<HTMLDivElement>(null);

  function focusSoon(id: string | null) {
    returnFocusSoon(() => (id === null ? null : document.getElementById(id)) ?? scroller.current);
  }

  const createButton = (
    <button type="button" className={variant === "page" ? "primary" : "ghost"} disabled={sheet.addingRow} onClick={() => void sheet.addRow()}>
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
      {outcome ? <p role="status">{outcome}</p> : null}
      {sheet.notice ? <p role="alert">{sheet.notice}</p> : null}
      {csvOpen ? (
        <CsvImportDialog
          databaseId={databaseId}
          onClose={() => setCsvOpen(false)}
          onImported={async () => {
            await sheet.reloadRows();
            setCsvOpen(false);
            setOutcome("已追加到这个库");
          }}
        />
      ) : null}
      {sheet.capped ? <p role="status">还有更多，这里先显示 {CLIENT_ROW_CAP} 行</p> : null}
      <FilterControls
        detail={detail}
        onSave={sheet.saveView}
        leading={
          <ViewBar
            detail={detail}
            groupDescribedBy={boardGroupHint(detail)}
            onPatch={(patch) => {
              void sheet.saveView(patch);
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
                  (csv) => {
                    downloadText("数据库.csv", csv, "text/csv;charset=utf-8");
                    setOutcome(csvExportNote(detail.properties));
                  },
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
        <TableGrid sheet={sheet} scroller={scroller} focusSoon={focusSoon} onOpen={setDialog} />
      ) : (
        <RecordViews detail={detail} rows={rows} onCommit={sheet.saveValue} onEditGroup={(row, property) => setDialog({ kind: "choice", row, property })} />
      )}
      {dialog ? <SheetDialogs databaseId={databaseId} sheet={sheet} dialog={dialog} onClose={() => setDialog(null)} focusSoon={focusSoon} /> : null}
    </div>
  );
}
