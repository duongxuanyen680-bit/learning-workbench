// 单元格：各字段类型的名称，值怎么显示，怎么就地编辑。
import {
  compileFormula,
  evaluateFormula,
  REFUSALS,
  propertyOption,
  type PropertyType,
  type RollupFn,
  type DatabaseProperty,
  type DatabaseQueryRow,
  type PublicCell,
} from "@workbench/domain";
import { ApiError } from "../api/http";
import { deletedClock } from "../pages/page-tree";
import { useRef, useEffect } from "react";

function formulaDateIds(properties: readonly DatabaseProperty[]): Set<string> {
  const ids = new Set<string>();
  for (const property of properties) {
    if (property.type === "date" || property.type === "formula" || property.type === "rollup") {
      ids.add(property.id);
    }
  }
  return ids;
}

export const TYPE_LABEL: Record<PropertyType, string> = {
  text: "文本",
  number: "数字",
  select: "单选",
  multi_select: "多选",
  status: "状态",
  date: "日期",
  checkbox: "复选框",
  url: "网址",
  email: "邮箱",
  phone: "电话",
  file: "文件",
  created_time: "创建时间",
  edited_time: "编辑时间",
  relation: "关联",
  rollup: "汇总",
  formula: "公式",
};

export const CREATABLE_TYPES = [
  "text",
  "number",
  "select",
  "multi_select",
  "status",
  "date",
  "checkbox",
  "url",
  "email",
  "phone",
  "file",
  "created_time",
  "edited_time",
  "relation",
  "rollup",
  "formula",
] as const satisfies readonly PropertyType[];

const FORMULA_ERROR_TEXT = {
  type: "类型不对",
  divide: "不能除以 0",
  cycle: "循环引用",
  missing: "找不到这个属性",
  syntax: "公式写错了",
} as const;

export const ROLLUP_LABEL: Record<RollupFn, string> = {
  count: "计数",
  sum: "求和",
  average: "平均",
  min: "最小",
  max: "最大",
  percent: "百分比",
};

const FORMULA_ERROR_SENTENCES: readonly string[] = Object.values(FORMULA_ERROR_TEXT);

export function formulaLiteral(name: string): string {
  return name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

export function formulaResultText(source: string, properties: readonly DatabaseProperty[], row: DatabaseQueryRow | null): string {
  if (source.trim() === "") {
    return "空";
  }
  const pattern = /prop\(\s*"((?:\\.|[^"\\])*)"\s*\)/g;
  for (const match of source.matchAll(pattern)) {
    const name = (match[1] ?? "").replace(/\\(.)/g, (_all, ch: string) => ch);
    if (properties.filter((item) => item.name === name).length !== 1) {
      return FORMULA_ERROR_TEXT.missing;
    }
  }
  let stored = source;
  try {
    stored = compileFormula(source, (name) => {
      const hits = properties.filter((item) => item.name === name);
      return hits.length === 1 ? hits[0]!.id : null;
    });
  } catch {
    return FORMULA_ERROR_TEXT.syntax;
  }
  let value: PublicCell | null;
  try {
    value = evaluateFormula(
      stored,
      (id) => {
        if (!row) {
          return null;
        }
        const property = properties.find((item) => item.id === id);
        return property ? previewCell(row, property) : null;
      },
      Date.now(),
      formulaDateIds(properties),
    );
  } catch {
    return FORMULA_ERROR_TEXT.syntax;
  }
  if (value && typeof value === "object" && !Array.isArray(value) && "error" in value) {
    return FORMULA_ERROR_TEXT[value.error];
  }
  if (value === null) {
    return "空";
  }
  if (typeof value === "boolean") {
    return value ? "是" : "否";
  }
  if (typeof value === "number" || typeof value === "string") {
    return String(value);
  }
  return "空";
}

export function formulaPreviewFailed(text: string): boolean {
  return FORMULA_ERROR_SENTENCES.includes(text);
}

export function formulaAlertText(failed: string | null, formula: boolean): string | null {
  if (!formula || failed === null) {
    return null;
  }
  if (failed === "先写公式" || failed === "没能保存公式" || formulaPreviewFailed(failed)) {
    return failed;
  }
  return null;
}

export function formulaFailureText(error: unknown): string {
  const message = error instanceof ApiError ? error.message : "";
  if (message === REFUSALS.formulaCycle) {
    return FORMULA_ERROR_TEXT.cycle;
  }
  if (message === REFUSALS.formulaSyntax || message === REFUSALS.property) {
    return FORMULA_ERROR_TEXT.syntax;
  }
  return "没能保存公式";
}

export const CHOICE_TYPES = new Set<PropertyType>(["select", "multi_select", "status"]);

export function isNumeric(type: PropertyType): boolean {
  return type === "number" || type === "date" || type === "created_time" || type === "edited_time";
}

export function cellText(property: DatabaseProperty, value: PublicCell | null | undefined): string {
  if (value && typeof value === "object" && !Array.isArray(value) && "error" in value) {
    return FORMULA_ERROR_TEXT[value.error];
  }
  if (property.type === "relation") {
    if (!Array.isArray(value)) {
      return "";
    }
    return value
      .map((item) => (item && typeof item === "object" && "title" in item ? item.title : ""))
      .filter((title) => title !== "")
      .join("、");
  }
  if (property.type === "checkbox") {
    return value === true ? "是" : "否";
  }
  if (property.type === "multi_select") {
    const ids = Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
    return ids.map((id) => propertyOption(property, id)?.name ?? "未命名选项").join("、");
  }
  if (property.type === "select" || property.type === "status") {
    return typeof value === "string" ? (propertyOption(property, value)?.name ?? "") : "";
  }
  if (property.type === "file") {
    if (value === null || value === undefined) {
      return "";
    }
    if (typeof value === "object" && !Array.isArray(value) && "fileId" in value) {
      return value.name ?? "文件已删除";
    }
  }
  if (property.type === "created_time" || property.type === "edited_time") {
    return typeof value === "string" ? deletedClock(value) : "";
  }
  if (value === null || value === undefined) {
    return "";
  }
  if (typeof value === "boolean") {
    return value ? "是" : "否";
  }
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

export function shownValue(row: DatabaseQueryRow, property: DatabaseProperty): PublicCell | null {
  if (property.type === "created_time") {
    return row.createdAt;
  }
  if (property.type === "edited_time") {
    return row.updatedAt;
  }
  if (property.type === "checkbox") {
    return row.cells[property.id] === true;
  }
  if (property.type === "multi_select") {
    const value = row.cells[property.id];
    return Array.isArray(value) ? value : [];
  }
  return row.cells[property.id] ?? null;
}

function previewCell(row: DatabaseQueryRow, property: DatabaseProperty): PublicCell | null {
  const value = shownValue(row, property);
  if (property.type === "select" || property.type === "status") {
    return typeof value === "string" && value !== "" ? (propertyOption(property, value)?.name ?? null) : null;
  }
  if (property.type === "multi_select" && Array.isArray(value)) {
    return value.flatMap((id) => {
      if (typeof id !== "string") {
        return [];
      }
      const name = propertyOption(property, id)?.name;
      return name ? [name] : [];
    });
  }
  return value;
}

export function CellEditor({
  label,
  property,
  value,
  onCommit,
  onCancel,
}: {
  label: string;
  property: DatabaseProperty;
  value: PublicCell | null;
  onCommit: (text: string) => void;
  onCancel: () => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const cancelled = useRef(false);
  useEffect(() => {
    ref.current?.focus();
    ref.current?.select();
  }, []);
  const shown = value === null || value === undefined ? "" : typeof value === "string" || typeof value === "number" ? String(value) : "";
  return (
    <input
      ref={ref}
      aria-label={label}
      type={property.type === "date" ? "date" : "text"}
      inputMode={property.type === "number" ? "decimal" : property.type === "phone" ? "tel" : property.type === "email" ? "email" : undefined}
      defaultValue={shown}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          cancelled.current = true;
          onCancel();
        }
        if (event.key === "Enter") {
          event.preventDefault();
          cancelled.current = true;
          onCommit(event.currentTarget.value);
        }
      }}
      onBlur={(event) => {
        if (!cancelled.current) {
          onCommit(event.currentTarget.value);
        }
      }}
    />
  );
}
