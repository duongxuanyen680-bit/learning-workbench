// 新建和修改字段的对话框，含公式、关联和汇总的设置。
import { ROLLUP_FNS, type DatabaseProperty, type RollupFn, type DatabaseQueryRow, type FormulaFunction, type PropertyType } from "@workbench/domain";
import { useCallback, useRef, useId, useState, useEffect, useLayoutEffect } from "react";
import {
  formulaResultText,
  formulaLiteral,
  ROLLUP_LABEL,
  CHOICE_TYPES,
  formulaPreviewFailed,
  formulaFailureText,
  CREATABLE_TYPES,
  TYPE_LABEL,
} from "./database-cells";
import { loadVisibleDatabases, loadDatabase, updateDatabaseProperty, type PropertyWrite } from "../api/databases";
import { pageLabel } from "../pages/page-tree";
import { Modal, DialogCancel } from "../ui/dialog";

const FORMULA_GROUPS = {
  算术: "对数字取绝对值、四舍五入、最大最小和余数。",
  逻辑: "按条件选择，或者把几个是否组合起来。",
  文本: "拼接、长度、截取、查找和大小写。",
  日期: "今天、加减日期、相隔多久。",
} as const;

/** 每个函数归在哪一组。漏掉一个时编译不过。引用属性另有按钮，不列 prop。 */
const FORMULA_GROUP_OF: Record<Exclude<FormulaFunction, "prop">, keyof typeof FORMULA_GROUPS> = {
  abs: "算术", round: "算术", min: "算术", max: "算术", mod: "算术",
  if: "逻辑", and: "逻辑", or: "逻辑", not: "逻辑", empty: "逻辑",
  concat: "文本", length: "文本", slice: "文本", contains: "文本", replace: "文本", lower: "文本", upper: "文本",
  now: "日期", dateAdd: "日期", dateBetween: "日期", formatDate: "日期", year: "日期", month: "日期", day: "日期",
};

export const GROUP_LABEL = { todo: "未开始", doing: "进行中", done: "完成" } as const;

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

function FormulaFields({
  source,
  onSource,
  properties,
  row,
  alert,
}: {
  source: string;
  onSource: (next: string) => void;
  properties: readonly DatabaseProperty[];
  row: DatabaseQueryRow | null;
  /** 公式还不能用的原因。 */
  alert: string | null;
}) {
  const box = useRef<HTMLTextAreaElement>(null);
  const resultId = useId();
  const alertId = useId();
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
          aria-invalid={alert !== null || undefined}
          aria-describedby={alert !== null ? alertId : undefined}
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
      {Object.entries(FORMULA_GROUPS).map(([group, note]) => (
        <div key={group}>
          <p className="db-label">
            {group}。{note}
          </p>
          <div className="db-chips">
            {Object.entries(FORMULA_GROUP_OF).filter(([, of]) => of === group).map(([fn]) => (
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

/** 汇总列的三项设置。fn 是 count 时用不到目标属性。 */
type RollupDraft = { relationPropertyId: string; fn: RollupFn; targetPropertyId: string };

/** 还不能保存时要说的话。formula 为真时说的是公式，显示在公式旁边。 */
type Problem = { text: string; formula?: true };

const isProblem = (value: object): value is Problem => "text" in value;

function rollupChange({ relationPropertyId, fn, targetPropertyId }: RollupDraft): Pick<PropertyWrite, "rollup"> | Problem {
  if (relationPropertyId === "") {
    return { text: "先有一列关联" };
  }
  if (fn !== "count" && targetPropertyId === "") {
    return { text: "先选对方的一列" };
  }
  return { rollup: { relationPropertyId, targetPropertyId: fn === "count" ? null : targetPropertyId, fn } };
}

function formulaChange(source: string, properties: readonly DatabaseProperty[], row: DatabaseQueryRow | null): Pick<PropertyWrite, "formula"> | Problem {
  if (source.trim() === "") {
    return { text: "先写公式", formula: true };
  }
  const preview = formulaResultText(source, properties, row);
  return formulaPreviewFailed(preview) ? { text: preview, formula: true } : { formula: { source } };
}

function useRollupDraft(initial: RollupDraft) {
  const [draft, setDraft] = useState(initial);
  // RollupFields 读到对方的列之后会在 effect 里改目标属性，所以这个函数要保持不变。
  const change = useCallback((next: Partial<RollupDraft>) => setDraft((current) => ({ ...current, ...next })), []);
  return [draft, change] as const;
}

function RollupFields({ properties, draft, onChange }: {
  properties: readonly DatabaseProperty[];
  draft: RollupDraft;
  onChange: (change: Partial<RollupDraft>) => void;
}) {
  const { relationPropertyId, fn, targetPropertyId } = draft;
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
    onChange({ targetPropertyId: next[0]?.id ?? "" });
  }, [fn, loadedFor, onChange, targetDatabaseId, targetProperties, targetPropertyId]);
  return (
    <>
      {failed ? <p role="alert">{failed}</p> : null}
      {relations.length === 0 ? <p className="note">先有一列关联，才能汇总。</p> : null}
      <label className="db-field">
        关联列
        <select aria-label="关联列" value={relationPropertyId} onChange={(event) => onChange({ relationPropertyId: event.currentTarget.value })}>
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
          <select aria-label="目标属性" value={targetPropertyId} onChange={(event) => onChange({ targetPropertyId: event.currentTarget.value })}>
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
            const next = ROLLUP_FNS.find((item) => item === event.currentTarget.value);
            if (next) {
              onChange({ fn: next });
            }
          }}
        >
          {ROLLUP_FNS.map((item) => (
            <option key={item} value={item}>
              {ROLLUP_LABEL[item]}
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
  const [rollup, changeRollup] = useRollupDraft({
    relationPropertyId: properties.find((item) => item.type === "relation")?.id ?? "",
    fn: "count",
    targetPropertyId: "",
  });
  const [formula, setFormula] = useState("");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);

  /** 按现在填的内容拼出要新建的列，没填全时返回要提示的话。 */
  function draft(): PropertyWrite | Problem {
    const trimmed = name.trim();
    if (trimmed === "") {
      return { text: "先写下列名" };
    }
    if (type === "relation") {
      return targetId === "" ? { text: "先选一个数据库" } : { name: trimmed, type, relation: { targetDatabaseId: targetId, twoWay } };
    }
    if (type === "rollup" || type === "formula") {
      const change = type === "rollup" ? rollupChange(rollup) : formulaChange(formula, properties, previewRow);
      return isProblem(change) ? change : { name: trimmed, type, ...change };
    }
    if (!CHOICE_TYPES.has(type)) {
      return { name: trimmed, type };
    }
    const names = options.split(",").map((item) => item.trim()).filter((item) => item !== "");
    if (names.length === 0) {
      return { text: "先写下选项" };
    }
    const groups = ["todo", "doing", "done"] as const;
    return {
      name: trimmed,
      type,
      options: names.map((optionName, index) =>
        type === "status" ? { name: optionName, group: groups[Math.min(index, groups.length - 1)] ?? "done" } : { name: optionName },
      ),
    };
  }

  async function create() {
    const input = draft();
    if (isProblem(input)) {
      setProblem(input);
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      await onCreate(input);
    } catch (error) {
      setProblem(type === "formula" ? { text: formulaFailureText(error), formula: true } : { text: "没能新建列" });
      setBusy(false);
    }
  }

  return (
    <Modal title="新列" onClose={onClose}>
      {problem && !problem.formula ? <p role="alert">{problem.text}</p> : null}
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
              setProblem(null);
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
          draft={rollup}
          onChange={changeRollup}
        />
      ) : null}
      {type === "formula" ? (
        <FormulaFields
          source={formula}
          onSource={(next) => {
            setFormula(next);
            if (!isProblem(formulaChange(next, properties, previewRow))) {
              setProblem(null);
            }
          }}
          properties={properties}
          row={previewRow}
          alert={problem?.formula ? problem.text : null}
        />
      ) : null}
      <div className="dialog-actions">
        <DialogCancel />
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
  const [rollup, changeRollup] = useRollupDraft({
    relationPropertyId: property.rollup?.relationPropertyId ?? "",
    fn: property.rollup?.fn ?? "count",
    targetPropertyId: property.rollup?.targetPropertyId ?? "",
  });
  const [formula, setFormula] = useState(property.formula?.source ?? "");
  const [problem, setProblem] = useState<Problem | null>(null);
  const [busy, setBusy] = useState(false);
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
    const change = property.type === "relation" ? { relation: { twoWay } }
      : property.type === "rollup" ? rollupChange(rollup)
      : property.type === "formula" ? formulaChange(formula, properties, previewRow)
      : null;
    if (change && isProblem(change)) {
      setProblem(change);
      return;
    }
    setBusy(true);
    setProblem(null);
    try {
      if (change) {
        await updateDatabaseProperty(databaseId, property.id, change);
      }
      await onSaved();
    } catch (error) {
      setProblem(property.type === "formula" ? { text: formulaFailureText(error), formula: true } : { text: "没能保存这一列" });
      setBusy(false);
    }
  }

  return (
    <Modal title={`编辑${property.name}`} onClose={onClose}>
      {problem && !problem.formula ? <p role="alert">{problem.text}</p> : null}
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
          draft={rollup}
          onChange={changeRollup}
        />
      ) : null}
      {property.type === "formula" ? (
        <FormulaFields
          source={formula}
          onSource={(next) => {
            setFormula(next);
            if (!isProblem(formulaChange(next, properties, previewRow))) {
              setProblem(null);
            }
          }}
          properties={properties}
          row={previewRow}
          alert={problem?.formula ? problem.text : null}
        />
      ) : null}
      <div className="dialog-actions">
        <DialogCancel />
        <button type="button" className="ghost" disabled={busy} onClick={() => void save()}>
          保存
        </button>
      </div>
    </Modal>
  );
}

function isPropertyTypeValue(value: string): value is PropertyType {
  return Object.prototype.hasOwnProperty.call(TYPE_LABEL, value);
}
