import type { DatabaseProperty, DatabaseQueryRow } from "@workbench/domain";
import { pageLabel } from "../pages/page-tree";
import { ConfirmDialog } from "../ui/dialog";
import { menuButtonId } from "./anchor-menu";
import { shownValue } from "./database-cells";
import { ColumnDialog, PropertyEditDialog } from "./database-columns";
import { ChoiceDialog, FileDialog, RelationDialog } from "./database-pickers";
import type { DatabaseSheet } from "./database-sheet";

type OnColumn = { property: DatabaseProperty };
type OnCell = { row: DatabaseQueryRow; property: DatabaseProperty };

export type SheetDialog =
  | { kind: "column" }
  | ({ kind: "edit" } & OnColumn)
  | ({ kind: "delete-column" } & OnColumn)
  | { kind: "delete-row"; row: DatabaseQueryRow }
  | ({ kind: "choice" } & OnCell)
  | ({ kind: "file" } & OnCell)
  | ({ kind: "relation" } & OnCell);

export function cellId(rowId: string, propertyId: string): string {
  return `cell-${rowId}-${propertyId}`;
}

/** 打开对话框的那个按钮。新列的按钮由对话框自己记着。 */
function openerId(dialog: Exclude<SheetDialog, { kind: "column" }>): string {
  if (dialog.kind === "delete-row") {
    return menuButtonId("row", dialog.row.id);
  }
  if (dialog.kind === "delete-column" || dialog.kind === "edit") {
    return menuButtonId("column", dialog.property.id);
  }
  return cellId(dialog.row.id, dialog.property.id);
}

/** 表里打开的对话框。关闭后焦点回到打开它的地方，那里已经不在时回到表格。 */
export function SheetDialogs({
  databaseId,
  sheet,
  dialog,
  onClose,
  focusSoon,
}: {
  databaseId: string;
  sheet: DatabaseSheet;
  dialog: SheetDialog;
  onClose: () => void;
  focusSoon: (id: string | null) => void;
}) {
  const { properties } = sheet.detail;
  const previewRow = sheet.rows[0] ?? null;
  if (dialog.kind === "column") {
    return (
      <ColumnDialog
        databaseId={databaseId}
        properties={properties}
        previewRow={previewRow}
        onClose={onClose}
        onCreate={async (input) => {
          await sheet.addColumn(input);
          onClose();
        }}
      />
    );
  }

  const back = () => {
    onClose();
    focusSoon(openerId(dialog));
  };
  /** 删掉以后按钮也没了，直接回到表格。 */
  const confirmDelete = (run: () => Promise<void>) => () => {
    onClose();
    focusSoon(null);
    void run();
  };

  if (dialog.kind === "edit") {
    return (
      <PropertyEditDialog
        databaseId={databaseId}
        property={dialog.property}
        properties={properties}
        previewRow={previewRow}
        onClose={back}
        onSaved={async () => {
          await sheet.refresh();
          back();
        }}
      />
    );
  }
  if (dialog.kind === "delete-row") {
    const { row } = dialog;
    return (
      <ConfirmDialog title="删除行" action="删除" onClose={back} onConfirm={confirmDelete(() => sheet.deleteRow(row.id))}>
        <p>把「{pageLabel(row.title)}」放进垃圾箱。</p>
      </ConfirmDialog>
    );
  }
  if (dialog.kind === "delete-column") {
    const { property } = dialog;
    return (
      <ConfirmDialog title="删除列" action="删除" danger onClose={back} onConfirm={confirmDelete(() => sheet.deleteColumn(property.id))}>
        <p>删除列「{property.name}」。这一列的格子会一起去掉。</p>
      </ConfirmDialog>
    );
  }

  const { row, property } = dialog;
  const saveValue = async (value: unknown) => {
    await sheet.saveValue(row, property, value);
    back();
  };
  if (dialog.kind === "choice") {
    return <ChoiceDialog property={property} value={shownValue(row, property)} onClose={back} onSave={saveValue} />;
  }
  if (dialog.kind === "file") {
    return <FileDialog onClose={back} onSave={saveValue} />;
  }
  return (
    <RelationDialog
      property={property}
      value={shownValue(row, property)}
      onClose={back}
      onSave={async (ids) => {
        await sheet.saveRelation(row.id, property.id, ids);
        back();
      }}
    />
  );
}
