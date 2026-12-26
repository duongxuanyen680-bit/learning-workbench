import {
  PROPERTY_TYPES,
  ROLLUP_FNS as DOMAIN_ROLLUP_FNS,
  compileFormula,
  evaluateFormula,
  type DatabaseProperty,
  type DatabaseQueryRow,
  type PropertyType,
  type PublicCell,
  type RollupFn,
} from "@workbench/domain";
import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import {
  claimIntent,
  createDatabaseProperty,
  importDatabaseCsv,
  loadAllFiles,
  loadDatabase,
  loadDatabaseRows,
  loadVisibleDatabases,
  settleIntent,
  updateDatabaseProperty,
  type PropertyWrite,
  type StoredFile,
} from "./api";
import { Modal } from "./modal";
import { deletedClock, pageLabel } from "./page-tree";

const TYPE_LABEL: Record<PropertyType, string> = {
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

const CREATABLE_TYPES: readonly PropertyType[] = PROPERTY_TYPES;

const FORMULA_ERROR_TEXT = {
  type: "类型不对",
  divide: "不能除以 0",
  cycle: "循环引用",
  missing: "找不到这个属性",
  syntax: "公式写错了",
} as const;

const ROLLUP_LABEL: Record<RollupFn, string> = {
  count: "计数",
  sum: "求和",
  average: "平均",
  min: "最小",
  max: "最大",
  percent: "百分比",
};

const ROLLUP_OPTIONS: readonly (readonly [RollupFn, string])[] = DOMAIN_ROLLUP_FNS.map((fn) => [fn, ROLLUP_LABEL[fn]]);

const FORMULA_GROUPS = [
  { label: "算术", note: "对数字取绝对值、四舍五入、最大最小和余数。", fns: ["abs", "round", "min", "max", "mod"] },
  { label: "逻辑", note: "按条件选择，或者把几个是否组合起来。", fns: ["if", "and", "or", "not", "empty"] },
  { label: "文本", note: "拼接、长度、截取、查找和大小写。", fns: ["concat", "length", "slice", "contains", "replace", "lower", "upper"] },
  { label: "日期", note: "今天、加减日期、相隔多久。", fns: ["now", "dateAdd", "dateBetween", "formatDate", "year", "month", "day"] },
] as const;

export const GROUP_LABEL = { todo: "未开始", doing: "进行中", done: "完成" } as const;

const FORMULA_ERROR_SENTENCES: readonly string[] = Object.values(FORMULA_ERROR_TEXT);

function formulaLiteral(name: string): string {
  return name.replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formulaResultText(source: string, properties: readonly DatabaseProperty[], row: DatabaseQueryRow | null): string {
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

function formulaPreviewFailed(text: string): boolean {
  return FORMULA_ERROR_SENTENCES.includes(text);
}

function formulaAlertText(failed: string | null, formula: boolean): string | null {
  if (!formula || failed === null) {
    return null;
  }
  if (failed === "先写公式" || failed === "没能保存公式" || formulaPreviewFailed(failed)) {
    return failed;
  }
  return null;
}

function formulaFailureText(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  if (message === "Cycle") {
    return FORMULA_ERROR_TEXT.cycle;
  }
  if (message === "Invalid formula" || message === "Invalid property") {
    return FORMULA_ERROR_TEXT.syntax;
  }
  return "没能保存公式";
}

function rollupTargets(properties: readonly DatabaseProperty[], fn: RollupFn): DatabaseProperty[] {
  if (fn === "count") {
    return [];
  }
  if (fn === "percent") {
    return [...properties];
  }
  if (fn === "min" || fn === "max") {
    return properties.filter((item) => item.type === "number" || item.type === "formula" || item.type === "rollup" || item.type === "date");
  }
  return properties.filter((item) => item.type === "number" || item.type === "formula" || item.type === "rollup");
}

const CHOICE_TYPES = new Set<PropertyType>(["select", "multi_select", "status"]);


export function optionOf(property: DatabaseProperty, id: string) {
  return property.options.find((option) => option.id === id);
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
    return ids.map((id) => optionOf(property, id)?.name ?? "未命名选项").join("、");
  }
  if (property.type === "select" || property.type === "status") {
    return typeof value === "string" ? (optionOf(property, value)?.name ?? "") : "";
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
    return typeof value === "string" && value !== "" ? (optionOf(property, value)?.name ?? null) : null;
  }
  if (property.type === "multi_select" && Array.isArray(value)) {
    return value.flatMap((id) => {
      if (typeof id !== "string") {
        return [];
      }
      const name = optionOf(property, id)?.name;
      return name ? [name] : [];
    });
  }
  return value;
}

function formulaDateIds(properties: readonly DatabaseProperty[]): Set<string> {
  const ids = new Set<string>();
  for (const property of properties) {
    if (property.type === "date" || property.type === "formula" || property.type === "rollup") {
      ids.add(property.id);
    }
  }
  return ids;
}


function FormulaFields({
  source,
  onSource,
  properties,
  row,
  invalid,
  alert,
  alertId,
}: {
  source: string;
  onSource: (next: string) => void;
  properties: readonly DatabaseProperty[];
  row: DatabaseQueryRow | null;
  invalid: boolean;
  alert: string | null;
  alertId?: string;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  const resultId = useId();
  const preview = formulaResultText(source, properties, row);

  function insert(snippet: string) {
    const node = box.current;
    const start = node?.selectionStart ?? source.length;
    const end = node?.selectionEnd ?? source.length;
    onSource(source.slice(0, start) + snippet + source.slice(end));
    const caret = snippet.endsWith("()") ? start + snippet.length - 1 : start + snippet.length;
    const focused = document.activeElement;
    window.setTimeout(() => {
      const area = box.current;
      if (!area) {
        return;
      }
      // The caret restore is for the chip that was just used. If focus already left it, that key belongs elsewhere.
      if (document.activeElement !== focused && document.activeElement !== area) {
        return;
      }
      // If a keystroke already selected text in the formula, keep that selection.
      if (document.activeElement === area && area.selectionStart !== area.selectionEnd) {
        return;
      }
      area.focus();
      area.setSelectionRange(caret, caret);
    }, 0);
  }

  return (
    <>
      <label className="db-field">
        公式
        <textarea
          ref={box}
          aria-label="公式"
          aria-invalid={invalid || undefined}
          aria-describedby={invalid && alertId ? alertId : undefined}
          value={source}
          onChange={(event) => onSource(event.currentTarget.value)}
        />
      </label>
      {alert ? (
        <p id={alertId} role="alert">
          {alert}
        </p>
      ) : null}
      <p className="note">今天按台北时间</p>
      <p className="db-label" id={resultId}>
        结果
      </p>
      <p className="db-result" aria-live="polite" aria-labelledby={resultId}>
        {preview}
      </p>
      {FORMULA_GROUPS.map((group) => (
        <div key={group.label}>
          <p className="db-label">
            {group.label}。{group.note}
          </p>
          <div className="db-chips">
            {group.fns.map((fn) => (
              <button key={fn} type="button" className="db-chip" onClick={() => insert(`${fn}()`)}>
                {fn}
              </button>
            ))}
          </div>
        </div>
      ))}
      <div>
        <p className="db-label">属性。插入这一列现在的名字。</p>
        <div className="db-chips">
          {properties.map((property) => (
            <button key={property.id} type="button" className="db-chip" onClick={() => insert(`prop("${formulaLiteral(property.name)}")`)}>
              {property.name}
            </button>
          ))}
        </div>
      </div>
    </>
  );
}

function RelationTargetFields({
  databaseId,
  targetId,
  onTarget,
  twoWay,
  onTwoWay,
}: {
  databaseId: string;
  targetId: string;
  onTarget: (id: string) => void;
  twoWay: boolean;
  onTwoWay: (next: boolean) => void;
}) {
  const [databases, setDatabases] = useState<{ id: string; title: string }[]>([]);
  const [more, setMore] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    loadVisibleDatabases()
      .then((page) => {
        if (!alive) {
          return;
        }
        setDatabases(page.databases);
        setMore(page.nextCursor !== null);
        const preferred = page.databases.some((item) => item.id === databaseId) ? databaseId : (page.databases[0]?.id ?? "");
        onTarget(preferred);
      })
      .catch(() => {
        if (alive) {
          setFailed("没能读取数据库");
        }
      });
    return () => {
      alive = false;
    };
  }, [databaseId, onTarget]);
  return (
    <>
      {failed ? <p role="alert">{failed}</p> : null}
      <label className="db-field">
        目标库
        <select aria-label="目标库" value={targetId} onChange={(event) => onTarget(event.currentTarget.value)}>
          {databases.map((item) => (
            <option key={item.id} value={item.id}>
              {pageLabel(item.title)}
            </option>
          ))}
        </select>
      </label>
      {more ? <p className="note">还有更多，这里先显示 50 个</p> : null}
      <label className="db-choice">
        <input className="db-check" type="checkbox" checked={twoWay} onChange={(event) => onTwoWay(event.currentTarget.checked)} />
        在对方也显示
      </label>
      <p className="note">勾上后，对方那一行也会连回来。</p>
    </>
  );
}

function RollupFields({
  properties,
  relationPropertyId,
  onRelation,
  fn,
  onFn,
  targetPropertyId,
  onTarget,
}: {
  properties: readonly DatabaseProperty[];
  relationPropertyId: string;
  onRelation: (id: string) => void;
  fn: RollupFn;
  onFn: (fn: RollupFn) => void;
  targetPropertyId: string;
  onTarget: (id: string) => void;
}) {
  const relations = properties.filter((item) => item.type === "relation" && item.relation);
  const relation = relations.find((item) => item.id === relationPropertyId) ?? null;
  const targetDatabaseId = relation?.relation?.targetDatabaseId ?? null;
  const [targetProperties, setTargetProperties] = useState<DatabaseProperty[]>([]);
  const [loadedFor, setLoadedFor] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  useEffect(() => {
    if (!targetDatabaseId) {
      setTargetProperties([]);
      setLoadedFor(null);
      return;
    }
    let alive = true;
    setLoadedFor(null);
    loadDatabase(targetDatabaseId)
      .then((detail) => {
        if (alive) {
          setFailed(null);
          setTargetProperties(detail.properties);
          setLoadedFor(targetDatabaseId);
        }
      })
      .catch(() => {
        if (alive) {
          setFailed("没能读取对方的列");
        }
      });
    return () => {
      alive = false;
    };
  }, [targetDatabaseId]);
  const eligible = rollupTargets(loadedFor === targetDatabaseId ? targetProperties : [], fn);
  // The select already shows the first match. A passive effect loses the next Enter, and create() still sees "".
  useLayoutEffect(() => {
    if (fn === "count" || loadedFor !== targetDatabaseId) {
      return;
    }
    const next = rollupTargets(targetProperties, fn);
    if (next.some((item) => item.id === targetPropertyId)) {
      return;
    }
    onTarget(next[0]?.id ?? "");
  }, [fn, loadedFor, onTarget, targetDatabaseId, targetProperties, targetPropertyId]);
  return (
    <>
      {failed ? <p role="alert">{failed}</p> : null}
      {relations.length === 0 ? <p className="note">先有一列关联，才能汇总。</p> : null}
      <label className="db-field">
        关联列
        <select aria-label="关联列" value={relationPropertyId} onChange={(event) => onRelation(event.currentTarget.value)}>
          {relations.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      {fn === "count" ? null : (
        <label className="db-field">
          目标属性
          <select aria-label="目标属性" value={targetPropertyId} onChange={(event) => onTarget(event.currentTarget.value)}>
            {eligible.map((item) => (
              <option key={item.id} value={item.id}>
                {item.name}
              </option>
            ))}
          </select>
        </label>
      )}
      {fn !== "count" && eligible.length === 0 ? <p className="note">对方没有能用来计算的列。</p> : null}
      <label className="db-field">
        计算方式
        <select
          aria-label="计算方式"
          value={fn}
          onChange={(event) => {
            const next = ROLLUP_OPTIONS.find((item) => item[0] === event.currentTarget.value);
            if (next) {
              onFn(next[0]);
            }
          }}
        >
          {ROLLUP_OPTIONS.map((item) => (
            <option key={item[0]} value={item[0]}>
              {item[1]}
            </option>
          ))}
        </select>
      </label>
    </>
  );
}

export function ColumnDialog({
  databaseId,
  properties,
  previewRow,
  onClose,
  onCreate,
}: {
  databaseId: string;
  properties: readonly DatabaseProperty[];
  previewRow: DatabaseQueryRow | null;
  onClose: () => void;
  onCreate: (input: PropertyWrite) => Promise<void>;
}) {
  const [name, setName] = useState("");
  const [type, setType] = useState<PropertyType>("text");
  const [options, setOptions] = useState("");
  const [targetId, setTargetId] = useState("");
  const [twoWay, setTwoWay] = useState(true);
  const [relationPropertyId, setRelationPropertyId] = useState(properties.find((item) => item.type === "relation")?.id ?? "");
  const [fn, setFn] = useState<RollupFn>("count");
  const [targetPropertyId, setTargetPropertyId] = useState("");
  const [formula, setFormula] = useState("");
  const [formulaInvalid, setFormulaInvalid] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alertId = useId();

  async function create() {
    const trimmed = name.trim();
    if (trimmed === "") {
      setFailed("先写下列名");
      return;
    }
    if (CHOICE_TYPES.has(type) && options.split(",").every((item) => item.trim() === "")) {
      setFailed("先写下选项");
      return;
    }
    let input: PropertyWrite;
    if (type === "relation") {
      if (targetId === "") {
        setFailed("先选一个数据库");
        return;
      }
      input = { name: trimmed, type, relation: { targetDatabaseId: targetId, twoWay } };
    } else if (type === "rollup") {
      if (relationPropertyId === "") {
        setFailed("先有一列关联");
        return;
      }
      if (fn !== "count" && targetPropertyId === "") {
        setFailed("先选对方的一列");
        return;
      }
      input = {
        name: trimmed,
        type,
        rollup: { relationPropertyId, targetPropertyId: fn === "count" ? null : targetPropertyId, fn },
      };
    } else if (type === "formula") {
      if (formula.trim() === "") {
        setFailed("先写公式");
        setFormulaInvalid(true);
        return;
      }
      const preview = formulaResultText(formula, properties, previewRow);
      if (formulaPreviewFailed(preview)) {
        setFailed(preview);
        setFormulaInvalid(true);
        return;
      }
      input = { name: trimmed, type, formula: { source: formula } };
    } else if (CHOICE_TYPES.has(type)) {
      const names = options
        .split(",")
        .map((item) => item.trim())
        .filter((item) => item !== "");
      const groups = ["todo", "doing", "done"] as const;
      input = {
        name: trimmed,
        type,
        options: names.map((optionName, index) =>
          type === "status" ? { name: optionName, group: groups[Math.min(index, groups.length - 1)] ?? "done" } : { name: optionName },
        ),
      };
    } else {
      input = { name: trimmed, type };
    }
    setBusy(true);
    setFailed(null);
    try {
      await onCreate(input);
    } catch (error) {
      setFailed(type === "formula" ? formulaFailureText(error) : "没能新建列");
      if (type === "formula") {
        setFormulaInvalid(true);
      }
      setBusy(false);
    }
  }

  const formulaAlert = formulaAlertText(failed, type === "formula");
  return (
    <Modal title="新列" onClose={onClose}>
      {failed && !formulaAlert ? (
        <p id={alertId} role="alert">
          {failed}
        </p>
      ) : null}
      <label className="db-field">
        列名
        <input aria-label="列名" value={name} onChange={(event) => setName(event.currentTarget.value)} />
      </label>
      <label className="db-field">
        类型
        <select
          aria-label="列类型"
          value={type}
          onChange={(event) => {
            const next = event.currentTarget.value;
            if (isPropertyTypeValue(next)) {
              setType(next);
              setFailed(null);
              setFormulaInvalid(false);
            }
          }}
        >
          {CREATABLE_TYPES.map((item) => (
            <option key={item} value={item}>
              {TYPE_LABEL[item]}
            </option>
          ))}
        </select>
      </label>
      {CHOICE_TYPES.has(type) ? (
        <label className="db-field">
          选项，用逗号分开
          <input aria-label="选项" value={options} onChange={(event) => setOptions(event.currentTarget.value)} />
        </label>
      ) : null}
      {type === "status" ? <p className="note">按顺序标成未开始、进行中、完成</p> : null}
      {type === "relation" ? (
        <RelationTargetFields databaseId={databaseId} targetId={targetId} onTarget={setTargetId} twoWay={twoWay} onTwoWay={setTwoWay} />
      ) : null}
      {type === "rollup" ? (
        <RollupFields
          properties={properties}
          relationPropertyId={relationPropertyId}
          onRelation={setRelationPropertyId}
          fn={fn}
          onFn={setFn}
          targetPropertyId={targetPropertyId}
          onTarget={setTargetPropertyId}
        />
      ) : null}
      {type === "formula" ? (
        <FormulaFields
          source={formula}
          onSource={(next) => {
            setFormula(next);
            const preview = formulaResultText(next, properties, previewRow);
            if (next.trim() !== "" && !formulaPreviewFailed(preview)) {
              setFormulaInvalid(false);
              setFailed(null);
            }
          }}
          properties={properties}
          row={previewRow}
          invalid={formulaInvalid}
          alert={formulaAlert}
          alertId={alertId}
        />
      ) : null}
      <div className="dialog-actions">
        <button type="button" className="ghost" onClick={onClose}>
          取消
        </button>
        <button type="button" className="ghost" disabled={busy} onClick={() => void create()}>
          添加
        </button>
      </div>
    </Modal>
  );
}

export function PropertyEditDialog({
  databaseId,
  property,
  properties,
  previewRow,
  onClose,
  onSaved,
}: {
  databaseId: string;
  property: DatabaseProperty;
  properties: readonly DatabaseProperty[];
  previewRow: DatabaseQueryRow | null;
  onClose: () => void;
  onSaved: () => Promise<void>;
}) {
  const [twoWay, setTwoWay] = useState(property.relation?.twoWay ?? true);
  const [targetTitle, setTargetTitle] = useState("");
  const [relationPropertyId, setRelationPropertyId] = useState(property.rollup?.relationPropertyId ?? "");
  const [fn, setFn] = useState<RollupFn>(property.rollup?.fn ?? "count");
  const [targetPropertyId, setTargetPropertyId] = useState(property.rollup?.targetPropertyId ?? "");
  const [formula, setFormula] = useState(property.formula?.source ?? "");
  const [formulaInvalid, setFormulaInvalid] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const alertId = useId();
  useEffect(() => {
    const targetDatabaseId = property.relation?.targetDatabaseId;
    if (!targetDatabaseId) {
      return;
    }
    let alive = true;
    loadVisibleDatabases()
      .then((page) => {
        if (!alive) {
          return;
        }
        const found = page.databases.find((item) => item.id === targetDatabaseId);
        setTargetTitle(found ? pageLabel(found.title) : "目标库");
      })
      .catch(() => {
        if (alive) {
          setTargetTitle("目标库");
        }
      });
    return () => {
      alive = false;
    };
  }, [property.relation?.targetDatabaseId]);

  async function save() {
    setBusy(true);
    setFailed(null);
    try {
      if (property.type === "relation") {
        await updateDatabaseProperty(databaseId, property.id, { relation: { twoWay } });
      } else if (property.type === "rollup") {
        if (relationPropertyId === "") {
          setFailed("先有一列关联");
          setBusy(false);
          return;
        }
        if (fn !== "count" && targetPropertyId === "") {
          setFailed("先选对方的一列");
          setBusy(false);
          return;
        }
        await updateDatabaseProperty(databaseId, property.id, {
          rollup: { relationPropertyId, targetPropertyId: fn === "count" ? null : targetPropertyId, fn },
        });
      } else if (property.type === "formula") {
        if (formula.trim() === "") {
          setFailed("先写公式");
          setFormulaInvalid(true);
          setBusy(false);
          return;
        }
        const preview = formulaResultText(formula, properties, previewRow);
        if (formulaPreviewFailed(preview)) {
          setFailed(preview);
          setFormulaInvalid(true);
          setBusy(false);
          return;
        }
        await updateDatabaseProperty(databaseId, property.id, { formula: { source: formula } });
      }
      await onSaved();
    } catch (error) {
      setFailed(property.type === "formula" ? formulaFailureText(error) : "没能保存这一列");
      if (property.type === "formula") {
        setFormulaInvalid(true);
      }
      setBusy(false);
    }
  }

  const formulaAlert = formulaAlertText(failed, property.type === "formula");
  return (
    <Modal title={`编辑${property.name}`} onClose={onClose}>
      {failed && !formulaAlert ? (
        <p id={alertId} role="alert">
          {failed}
        </p>
      ) : null}
      {property.type === "relation" ? (
        <>
          <p className="note">目标库是{targetTitle === "" ? "…" : targetTitle}</p>
          <label className="db-choice">
            <input className="db-check" type="checkbox" checked={twoWay} onChange={(event) => setTwoWay(event.currentTarget.checked)} />
            在对方也显示
          </label>
          <p className="note">勾上后，对方那一行也会连回来。</p>
        </>
      ) : null}
      {property.type === "rollup" ? (
        <RollupFields
          properties={properties}
          relationPropertyId={relationPropertyId}
          onRelation={setRelationPropertyId}
          fn={fn}
          onFn={setFn}
          targetPropertyId={targetPropertyId}
          onTarget={setTargetPropertyId}
        />
      ) : null}
      {property.type === "formula" ? (
        <FormulaFields
          source={formula}
          onSource={(next) => {
            setFormula(next);
            const preview = formulaResultText(next, properties, previewRow);
            if (next.trim() !== "" && !formulaPreviewFailed(preview)) {
              setFormulaInvalid(false);
              setFailed(null);
            }
          }}
          properties={properties}
          row={previewRow}
          invalid={formulaInvalid}
          alert={formulaAlert}
          alertId={alertId}
        />
      ) : null}
      <div className="dialog-actions">
        <button type="button" className="ghost" onClick={onClose}>
          取消
        </button>
        <button type="button" className="ghost" disabled={busy} onClick={() => void save()}>
          保存
        </button>
      </div>
    </Modal>
  );
}

export function RelationDialog({
  property,
  value,
  onClose,
  onSave,
}: {
  property: DatabaseProperty;
  value: PublicCell | null;
  onClose: () => void;
  onSave: (ids: string[]) => Promise<void>;
}) {
  const targetId = property.relation?.targetDatabaseId ?? "";
  const [items, setItems] = useState<{ id: string; title: string }[] | null>(null);
  const [more, setMore] = useState(false);
  const [initialOrder] = useState(() => {
    const ids: string[] = [];
    if (Array.isArray(value)) {
      for (const item of value) {
        if (item && typeof item === "object" && "pageId" in item && typeof item.pageId === "string") {
          ids.push(item.pageId);
        }
      }
    }
    return ids;
  });
  const [picked, setPicked] = useState<Set<string>>(() => new Set(initialOrder));
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (targetId === "") {
      setFailed("没能读取行");
      return;
    }
    let alive = true;
    async function load() {
      const collected: { id: string; title: string }[] = [];
      let cursor: string | null = null;
      let extra = false;
      for (let hop = 0; hop < 6 && collected.length < 200; hop += 1) {
        const page = await loadDatabaseRows(targetId, cursor, true);
        for (const item of page.rows) {
          if (collected.length >= 200) {
            break;
          }
          collected.push({ id: item.id, title: pageLabel(item.title) });
        }
        if (!page.nextCursor || collected.length >= 200) {
          extra = page.nextCursor !== null && collected.length >= 200;
          break;
        }
        cursor = page.nextCursor;
      }
      if (!alive) {
        return;
      }
      setItems(collected);
      setMore(extra);
    }
    load().catch(() => {
      if (alive) {
        setFailed("没能读取行");
      }
    });
    return () => {
      alive = false;
    };
  }, [targetId]);

  async function save() {
    if (!items) {
      return;
    }
    setBusy(true);
    setFailed(null);
    try {
      const kept = initialOrder.filter((id) => picked.has(id));
      const keptSet = new Set(kept);
      const added = items.filter((item) => picked.has(item.id) && !keptSet.has(item.id)).map((item) => item.id);
      await onSave([...kept, ...added]);
    } catch {
      setFailed("没能保存关联");
      setBusy(false);
    }
  }

  return (
    <Modal title={property.name} onClose={onClose}>
      {failed ? <p role="alert">{failed}</p> : null}
      <p className="note">勾上要连上的行。</p>
      {items === null && !failed ? <p className="note">正在读取</p> : null}
      {items && items.length === 0 ? <p className="note">还没有行</p> : null}
      <div className="db-choices">
        {items?.map((item) => (
          <label key={item.id} className="db-choice">
            <input
              className="db-check"
              type="checkbox"
              checked={picked.has(item.id)}
              onChange={(event) => {
                const on = event.currentTarget.checked;
                setPicked((current) => {
                  const next = new Set(current);
                  if (on) {
                    next.add(item.id);
                  } else {
                    next.delete(item.id);
                  }
                  return next;
                });
              }}
            />
            {item.title}
          </label>
        ))}
      </div>
      {more ? <p className="note">还有更多，这里先显示 200 行</p> : null}
      <div className="dialog-actions">
        <button type="button" className="ghost" onClick={onClose}>
          取消
        </button>
        <button type="button" className="ghost" disabled={busy || items === null} onClick={() => void save()}>
          保存
        </button>
      </div>
    </Modal>
  );
}

function isPropertyTypeValue(value: string): value is PropertyType {
  return Object.prototype.hasOwnProperty.call(TYPE_LABEL, value);
}

export function ChoiceDialog({
  property,
  value,
  onClose,
  onSave,
}: {
  property: DatabaseProperty;
  value: PublicCell | null;
  onClose: () => void;
  onSave: (value: string | string[] | null) => Promise<void>;
}) {
  const initial = Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : [];
  const [picked, setPicked] = useState<string[]>(initial);
  const [single, setSingle] = useState(typeof value === "string" ? value : "");
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const multi = property.type === "multi_select";

  async function save(next: string | string[] | null) {
    setBusy(true);
    setFailed(false);
    try {
      await onSave(next);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <Modal title={property.name} onClose={onClose}>
      {failed ? <p role="alert">没能保存这一格</p> : null}
      <div className="db-choices">
        {property.options.map((option) => (
          <label key={option.id} className="db-choice">
            <input
              type={multi ? "checkbox" : "radio"}
              name={property.id}
              checked={multi ? picked.includes(option.id) : single === option.id}
              onChange={() => {
                if (multi) {
                  setPicked((current) => (current.includes(option.id) ? current.filter((id) => id !== option.id) : [...current, option.id]));
                  return;
                }
                setSingle(option.id);
              }}
            />
            <span className="db-badge">{option.name}</span>
            {option.group ? <span>{GROUP_LABEL[option.group]}</span> : null}
          </label>
        ))}
      </div>
      <div className="dialog-actions">
        <button type="button" className="ghost" onClick={onClose}>
          取消
        </button>
        <button type="button" className="ghost" disabled={busy} onClick={() => void save(null)}>
          清空
        </button>
        <button type="button" className="ghost" disabled={busy} onClick={() => void save(multi ? picked : single === "" ? null : single)}>
          保存
        </button>
      </div>
    </Modal>
  );
}

export function FileDialog({ onClose, onSave }: { onClose: () => void; onSave: (fileId: string | null) => Promise<void> }) {
  const [files, setFiles] = useState<StoredFile[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    let alive = true;
    loadAllFiles().then(
      (next) => {
        if (alive) {
          setFiles(next);
        }
      },
      () => {
        if (alive) {
          setFailed(true);
        }
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  async function save(fileId: string | null) {
    setBusy(true);
    setFailed(false);
    try {
      await onSave(fileId);
    } catch {
      setFailed(true);
      setBusy(false);
    }
  }

  return (
    <Modal title="选择文件" onClose={onClose}>
      {failed ? <p role="alert">没能读取资料库</p> : null}
      {files === null && !failed ? <p role="status">正在读取</p> : null}
      {files !== null && files.length === 0 ? <p className="note">资料库里还没有文件</p> : null}
      <div className="db-choices">
        {files?.map((file) => (
          <button key={file.id} type="button" className="ghost" disabled={busy} onClick={() => void save(file.id)}>
            {file.name}
          </button>
        ))}
      </div>
      <div className="dialog-actions">
        <button type="button" className="ghost" onClick={onClose}>
          取消
        </button>
        <button type="button" className="ghost" disabled={busy} onClick={() => void save(null)}>
          清空
        </button>
      </div>
    </Modal>
  );
}


export function AnchorMenu({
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
      ref={ref}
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


export function CsvImportDialog({
  databaseId,
  onClose,
  onImported,
}: {
  databaseId: string;
  onClose: () => void;
  onImported: () => Promise<void>;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const [paste, setPaste] = useState("");
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  async function submit() {
    if (busy) {
      setFailed("正在导入，稍等一下");
      return;
    }
    const intentId = `import-csv:${databaseId}`;
    const key = claimIntent(intentId);
    if (key === null) {
      setFailed("上一次还在处理，稍后再试");
      return;
    }
    setBusy(true);
    setFailed(null);
    try {
      const picked = fileRef.current?.files?.[0];
      const text = picked ? await picked.text() : paste;
      await importDatabaseCsv(databaseId, text, key);
      settleIntent(intentId, true);
      await onImported();
    } catch {
      settleIntent(intentId, false);
      setFailed("没能导入");
      setBusy(false);
    }
  }

  return (
    <Modal title="导入 CSV" onClose={onClose}>
      <label className="db-field">
        CSV 文件
        <input ref={fileRef} type="file" accept=".csv,text/csv,text/plain" />
      </label>
      <label className="db-field">
        粘贴 CSV
        <textarea value={paste} onChange={(event) => setPaste(event.currentTarget.value)} />
      </label>
      {failed ? <p role="alert">{failed}</p> : null}
      <div className="dialog-actions">
        <button type="button" className="ghost hit" disabled={busy} onClick={() => void submit()}>
          导入
        </button>
      </div>
    </Modal>
  );
}

