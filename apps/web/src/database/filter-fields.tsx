import { filterOperators, MAX_FILTER_DEPTH, type DatabaseDetail, type ViewConfig } from "@workbench/domain";
import { blankDraft, draftFromDetail, advancedPatch, type DraftFilter, type DraftGroup } from "./filter-draft";
import { useState, type ReactNode } from "react";
import { Modal, DialogCancel } from "../ui/dialog";

export const OPERATOR_LABEL: Record<string, string> = {
  equals: "等于",
  contains: "包含",
  is_empty: "为空",
  is_not_empty: "不为空",
  eq: "等于",
  gt: "大于",
  lt: "小于",
  is: "是",
  is_not: "不是",
  on: "当天",
  before: "早于",
  after: "晚于",
};

/** 一条条件的"操作"和"值"两个控件，标签由调用方加。运算不需要值时 value 为 null。 */
function ruleControls(detail: DatabaseDetail, draft: DraftFilter, prefix: string, onChange: (next: DraftFilter) => void): { operator: ReactNode; value: ReactNode } {
  const property = detail.properties.find((item) => item.id === draft.propertyId) ?? detail.properties[0];
  const operators = property ? filterOperators(property.type) : [];
  const kind = (operators.find((item) => item.operator === draft.operator) ?? operators[0])?.value ?? "none";
  const label = `${prefix} 值`;
  let value: ReactNode = null;
  if (kind === "boolean") {
    value = (
      <select aria-label={label} value={draft.bool ? "true" : "false"} onChange={(event) => onChange({ ...draft, bool: event.currentTarget.value === "true" })}>
        <option value="true">是</option>
        <option value="false">否</option>
      </select>
    );
  } else if (kind === "option" && property) {
    value = (
      <select aria-label={label} value={draft.text} onChange={(event) => onChange({ ...draft, text: event.currentTarget.value })}>
        <option value="">选择</option>
        {property.options.map((option) => (
          <option key={option.id} value={option.id}>
            {option.name}
          </option>
        ))}
      </select>
    );
  } else if (kind !== "none") {
    value = (
      <input
        aria-label={label}
        type={kind === "date" ? "date" : "text"}
        inputMode={kind === "number" ? "decimal" : undefined}
        value={draft.text}
        onChange={(event) => onChange({ ...draft, text: event.currentTarget.value })}
      />
    );
  }
  const operator = (
    <select aria-label={`${prefix} 操作`} value={draft.operator} onChange={(event) => onChange({ ...draft, operator: event.currentTarget.value })}>
      {operators.map((item) => (
        <option key={item.operator} value={item.operator}>
          {OPERATOR_LABEL[item.operator] ?? item.operator}
        </option>
      ))}
    </select>
  );
  return { operator, value };
}

function RuleFields({
  detail,
  filter,
  prefix,
  onChange,
  onRemove,
}: {
  detail: DatabaseDetail;
  filter: DraftFilter;
  prefix: string;
  onChange: (next: DraftFilter) => void;
  onRemove: () => void;
}) {
  const { operator, value } = ruleControls(detail, filter, prefix, onChange);
  return (
    <div className="db-rule">
      <label>
        <span className="db-label">{prefix}</span>
        <select
          aria-label={`${prefix} 属性`}
          value={filter.propertyId}
          onChange={(event) => {
            const property = detail.properties.find((item) => item.id === event.currentTarget.value);
            if (property) {
              onChange({ ...blankDraft(property), bool: filter.bool });
            }
          }}
        >
          {detail.properties.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      {operator}
      {value}
      <button type="button" className="ghost db-hit" onClick={onRemove}>
        移除
      </button>
    </div>
  );
}

function GroupEditor({
  detail,
  depth,
  group,
  onChange,
  onRemove,
}: {
  detail: DatabaseDetail;
  depth: number;
  group: DraftGroup;
  onChange: (next: DraftGroup) => void;
  onRemove: () => void;
}) {
  const first = detail.properties[0];
  let condition = 0;
  return (
    <div className="db-group">
      <p className="db-label">第{depth}层</p>
      <div className="db-group-actions">
        <button type="button" className="ghost db-hit" aria-pressed={group.op === "and"} onClick={() => onChange({ ...group, op: "and" })}>
          满足全部
        </button>
        <button type="button" className="ghost db-hit" aria-pressed={group.op === "or"} onClick={() => onChange({ ...group, op: "or" })}>
          满足任一
        </button>
        <button
          type="button"
          className="ghost db-hit db-secondary"
          disabled={!first}
          onClick={() => {
            if (first) {
              onChange({ ...group, items: [...group.items, { kind: "filter", filter: blankDraft(first) }] });
            }
          }}
        >
          添加条件
        </button>
        <button
          type="button"
          className="ghost db-hit db-secondary"
          disabled={depth >= MAX_FILTER_DEPTH || !first}
          onClick={() => {
            if (first) {
              onChange({ ...group, items: [...group.items, { kind: "group", group: { op: "and", items: [{ kind: "filter", filter: blankDraft(first) }] } }] });
            }
          }}
        >
          添加一组
        </button>
        <button type="button" className="ghost db-hit" onClick={onRemove}>
          移除这组
        </button>
      </div>
      {group.items.map((node, index) => {
        if (node.kind === "group") {
          return (
            <GroupEditor
              key={`group-${depth}-${index}`}
              detail={detail}
              depth={depth + 1}
              group={node.group}
              onChange={(next) => onChange({ ...group, items: group.items.map((item, itemIndex) => (itemIndex === index ? { kind: "group", group: next } : item)) })}
              onRemove={() => onChange({ ...group, items: group.items.filter((_, itemIndex) => itemIndex !== index) })}
            />
          );
        }
        condition += 1;
        const prefix = `第${depth}层 条件 ${condition}`;
        return (
          <RuleFields
            key={`filter-${depth}-${index}`}
            detail={detail}
            filter={node.filter}
            prefix={prefix}
            onChange={(next) => onChange({ ...group, items: group.items.map((item, itemIndex) => (itemIndex === index ? { kind: "filter", filter: next } : item)) })}
            onRemove={() => onChange({ ...group, items: group.items.filter((_, itemIndex) => itemIndex !== index) })}
          />
        );
      })}
    </div>
  );
}

export function ValueFields({
  detail,
  draft,
  prefix,
  onChange,
}: {
  detail: DatabaseDetail;
  draft: DraftFilter;
  prefix: string;
  onChange: (next: DraftFilter) => void;
}) {
  const { operator, value } = ruleControls(detail, draft, prefix, onChange);
  return (
    <>
      <label className="db-field">操作{operator}</label>
      {value ? <label className="db-field">值{value}</label> : null}
    </>
  );
}

export function AdvancedDialog({ detail, onClose, onSave }: { detail: DatabaseDetail; onClose: () => void; onSave: (patch: Partial<ViewConfig>) => Promise<void> }) {
  const [tree, setTree] = useState<DraftGroup | null>(() => draftFromDetail(detail));
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const first = detail.properties[0];

  async function save() {
    const patch = advancedPatch(detail, tree);
    if (!patch) {
      setFailed("把条件填完整");
      return;
    }
    setBusy(true);
    setFailed(null);
    try {
      await onSave(patch);
      onClose();
    } catch {
      setFailed("没能保存筛选");
      setBusy(false);
    }
  }

  return (
    <Modal title="高级筛选" onClose={onClose}>
      {failed ? <p role="alert">{failed}</p> : null}
      <p className="note">可以把条件分组。组与组之间选满足全部，或满足任一。</p>
      {tree ? (
        <GroupEditor detail={detail} depth={1} group={tree} onChange={setTree} onRemove={() => setTree(null)} />
      ) : (
        <button
          type="button"
          className="ghost db-hit db-secondary"
          disabled={!first}
          onClick={() => {
            if (first) {
              setTree({ op: "and", items: [{ kind: "filter", filter: blankDraft(first) }] });
            }
          }}
        >
          添加一组
        </button>
      )}
      <div className="dialog-actions">
        <DialogCancel className="ghost db-hit" />
        <button type="button" className="primary db-hit" disabled={busy} onClick={() => void save()}>
          保存
        </button>
      </div>
    </Modal>
  );
}
