import {
  filterOperators,
  propertyWritable,
  type DatabaseDetail,
  type DatabaseProperty,
  type DatabaseQueryRow,
  type FilterGroup,
  type FilterNode,
  type PropertyType,
  type PublicCell,
  type ViewConfig,
  type ViewFilter,
  type ViewSort,
} from "@workbench/domain";
import { useEffect, useId, useRef, useState, type ReactNode, type UIEvent } from "react";
import {
  createDatabaseProperty,
  createDatabaseRow,
  deleteDatabaseProperty,
  deleteDatabaseRow,
  loadAllFiles,
  loadDatabase,
  loadDatabaseRows,
  saveDatabaseCell,
  saveDatabaseView,
  type StoredFile,
} from "./api";
import { RecordViews, ViewBar, applyView, viewPayload } from "./database-views";
import { deletedClock, pageLabel } from "./page-tree";

// shortcut: 客户端最多累积 2000 行，再多就要改成只保留窗口附近的游标页。
const CLIENT_ROW_CAP = 2000;

function rowCreateStorageKey(databaseId: string): string {
  return `wb:row-create:${databaseId}`;
}

async function withRowCreateLock<T>(databaseId: string, run: () => T): Promise<T> {
  const name = rowCreateStorageKey(databaseId);
  if (navigator.locks) {
    return navigator.locks.request(name, run);
  }
  return run();
}

async function claimRowCreateKey(databaseId: string): Promise<string> {
  return withRowCreateLock(databaseId, () => {
    const storageKey = rowCreateStorageKey(databaseId);
    try {
      const existing = localStorage.getItem(storageKey);
      if (existing) {
        return existing;
      }
      const created = crypto.randomUUID();
      localStorage.setItem(storageKey, created);
      return created;
    } catch {
      // shortcut: localStorage 不可用时这次点击用一次性键，两个窗口不再共用，存储恢复后改回读写同一个键。
      return crypto.randomUUID();
    }
  });
}

async function releaseRowCreateKey(databaseId: string, key: string): Promise<void> {
  await withRowCreateLock(databaseId, () => {
    try {
      if (localStorage.getItem(rowCreateStorageKey(databaseId)) === key) {
        localStorage.removeItem(rowCreateStorageKey(databaseId));
      }
    } catch {
      // 删不掉就留着这个键。下一次点击会重放已写上的行。
    }
  });
}
const WINDOW_ROWS = 30;
const OVERSCAN = 4;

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
};

const OPERATOR_LABEL: Record<string, string> = {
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

const GROUP_LABEL = { todo: "未开始", doing: "进行中", done: "完成" } as const;

const CHOICE_TYPES = new Set<PropertyType>(["select", "multi_select", "status"]);

type Phase = "loading" | "error" | "ready";

type DraftFilter = {
  propertyId: string;
  operator: string;
  text: string;
  bool: boolean;
};

type DraftSort = {
  propertyId: string;
  direction: "asc" | "desc";
};

type DraftNode = { kind: "filter"; filter: DraftFilter } | { kind: "group"; group: DraftGroup };

type DraftGroup = {
  op: "and" | "or";
  items: DraftNode[];
};

function pageHref(id: string): string {
  return `#/library/${encodeURIComponent(id)}`;
}

function rowPxNow(): number {
  return window.matchMedia("(max-width: 560px)").matches ? 44 : 40;
}

function isNumeric(type: PropertyType): boolean {
  return type === "number" || type === "date" || type === "created_time" || type === "edited_time";
}

function optionOf(property: DatabaseProperty, id: string) {
  return property.options.find((option) => option.id === id);
}

function cellText(property: DatabaseProperty, value: PublicCell | null | undefined): string {
  if (property.type === "checkbox") {
    return value === true ? "是" : "否";
  }
  if (property.type === "multi_select") {
    const ids = Array.isArray(value) ? value : [];
    return ids.map((id) => optionOf(property, id)?.name ?? "未命名选项").join("、");
  }
  if (property.type === "select" || property.type === "status") {
    return typeof value === "string" ? (optionOf(property, value)?.name ?? "") : "";
  }
  if (property.type === "file") {
    if (value === null || value === undefined) {
      return "";
    }
    if (typeof value === "object" && !Array.isArray(value)) {
      return value.name ?? "文件已删除";
    }
  }
  if (property.type === "created_time" || property.type === "edited_time") {
    return typeof value === "string" ? deletedClock(value) : "";
  }
  if (value === null || value === undefined) {
    return "";
  }
  return typeof value === "string" || typeof value === "number" ? String(value) : "";
}

function shownValue(row: DatabaseQueryRow, property: DatabaseProperty): PublicCell | null {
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

function capRows(rows: DatabaseQueryRow[], nextCursor: string | null): { rows: DatabaseQueryRow[]; nextCursor: string | null; capped: boolean } {
  if (rows.length < CLIENT_ROW_CAP) {
    return { rows, nextCursor, capped: false };
  }
  return { rows: rows.slice(0, CLIENT_ROW_CAP), nextCursor: null, capped: nextCursor !== null || rows.length > CLIENT_ROW_CAP };
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const titleId = useId();
  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) {
      return;
    }
    dialog.showModal();
    return () => {
      dialog.close();
    };
  }, []);
  return (
    <dialog
      ref={ref}
      className="db-dialog"
      aria-labelledby={titleId}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      <h2 id={titleId}>{title}</h2>
      {children}
    </dialog>
  );
}

function draftFilters(filters: readonly ViewFilter[]): DraftFilter[] {
  return filters.map((filter) => ({
    propertyId: filter.propertyId,
    operator: filter.operator,
    text: typeof filter.value === "string" || typeof filter.value === "number" ? String(filter.value) : "",
    bool: filter.value === true,
  }));
}

function packFilters(detail: DatabaseDetail, drafts: readonly DraftFilter[]): ViewFilter[] | null {
  const packed: ViewFilter[] = [];
  for (const draft of drafts) {
    const property = detail.properties.find((item) => item.id === draft.propertyId);
    if (!property) {
      return null;
    }
    const spec = filterOperators(property.type).find((item) => item.operator === draft.operator);
    if (!spec) {
      return null;
    }
    if (spec.value === "none") {
      packed.push({ propertyId: draft.propertyId, operator: draft.operator });
      continue;
    }
    if (spec.value === "boolean") {
      packed.push({ propertyId: draft.propertyId, operator: draft.operator, value: draft.bool });
      continue;
    }
    if (spec.value === "number") {
      const value = Number(draft.text);
      if (!Number.isFinite(value)) {
        return null;
      }
      packed.push({ propertyId: draft.propertyId, operator: draft.operator, value });
      continue;
    }
    if (draft.text === "") {
      return null;
    }
    packed.push({ propertyId: draft.propertyId, operator: draft.operator, value: draft.text });
  }
  return packed;
}

function blankDraft(detail: DatabaseDetail): DraftFilter | null {
  const first = detail.properties[0];
  if (!first) {
    return null;
  }
  return { propertyId: first.id, operator: filterOperators(first.type)[0]?.operator ?? "is_empty", text: "", bool: false };
}

function draftNode(node: FilterNode): DraftNode {
  if ("items" in node && (node.op === "and" || node.op === "or")) {
    return { kind: "group", group: { op: node.op, items: node.items.map(draftNode) } };
  }
  const filter = node as ViewFilter;
  return {
    kind: "filter",
    filter: {
      propertyId: filter.propertyId,
      operator: filter.operator,
      text: typeof filter.value === "string" || typeof filter.value === "number" ? String(filter.value) : "",
      bool: filter.value === true,
    },
  };
}

function draftGroup(group: FilterGroup): DraftGroup {
  return { op: group.op, items: group.items.map(draftNode) };
}

function packGroup(detail: DatabaseDetail, group: DraftGroup): FilterGroup | null {
  const items: FilterNode[] = [];
  for (const node of group.items) {
    if (node.kind === "filter") {
      const packed = packFilters(detail, [node.filter]);
      const one = packed?.[0];
      if (!one) {
        return null;
      }
      items.push(one);
      continue;
    }
    const child = packGroup(detail, node.group);
    if (!child) {
      return null;
    }
    items.push(child);
  }
  if (items.length === 0 || (group.op !== "and" && group.op !== "or")) {
    return null;
  }
  return { op: group.op, items };
}

function storesTree(group: DraftGroup): boolean {
  if (group.op === "or") {
    return true;
  }
  return group.items.some((item) => item.kind === "group");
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
  const property = detail.properties.find((item) => item.id === filter.propertyId) ?? detail.properties[0];
  const operators = property ? filterOperators(property.type) : [];
  const spec = operators.find((item) => item.operator === filter.operator) ?? operators[0];
  return (
    <div className="db-rule">
      <label>
        <span className="db-label">{prefix}</span>
        <select
          aria-label={`${prefix} 属性`}
          value={filter.propertyId}
          onChange={(event) => {
            const propertyId = event.currentTarget.value;
            const nextProperty = detail.properties.find((item) => item.id === propertyId);
            const operator = nextProperty ? (filterOperators(nextProperty.type)[0]?.operator ?? "is_empty") : filter.operator;
            onChange({ ...filter, propertyId, operator, text: "" });
          }}
        >
          {detail.properties.map((item) => (
            <option key={item.id} value={item.id}>
              {item.name}
            </option>
          ))}
        </select>
      </label>
      <select aria-label={`${prefix} 操作`} value={filter.operator} onChange={(event) => onChange({ ...filter, operator: event.currentTarget.value })}>
        {operators.map((item) => (
          <option key={item.operator} value={item.operator}>
            {OPERATOR_LABEL[item.operator] ?? item.operator}
          </option>
        ))}
      </select>
      {spec && spec.value !== "none" ? (
        spec.value === "boolean" ? (
          <select aria-label={`${prefix} 值`} value={filter.bool ? "true" : "false"} onChange={(event) => onChange({ ...filter, bool: event.currentTarget.value === "true" })}>
            <option value="true">是</option>
            <option value="false">否</option>
          </select>
        ) : spec.value === "option" && property ? (
          <select aria-label={`${prefix} 值`} value={filter.text} onChange={(event) => onChange({ ...filter, text: event.currentTarget.value })}>
            <option value="">选择</option>
            {property.options.map((option) => (
              <option key={option.id} value={option.id}>
                {option.name}
              </option>
            ))}
          </select>
        ) : (
          <input
            aria-label={`${prefix} 值`}
            type={spec.value === "date" ? "date" : "text"}
            inputMode={spec.value === "number" ? "decimal" : undefined}
            value={filter.text}
            onChange={(event) => onChange({ ...filter, text: event.currentTarget.value })}
          />
        )
      ) : null}
      <button type="button" className="ghost" onClick={onRemove}>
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
        <button type="button" className="ghost" aria-pressed={group.op === "and"} onClick={() => onChange({ ...group, op: "and" })}>
          满足全部
        </button>
        <button type="button" className="ghost" aria-pressed={group.op === "or"} onClick={() => onChange({ ...group, op: "or" })}>
          满足任一
        </button>
        <button
          type="button"
          className="ghost"
          disabled={!first}
          onClick={() => {
            const filter = blankDraft(detail);
            if (!filter) {
              return;
            }
            onChange({ ...group, items: [...group.items, { kind: "filter", filter }] });
          }}
        >
          添加条件
        </button>
        <button
          type="button"
          className="ghost"
          disabled={depth >= 3 || !first}
          onClick={() => {
            const filter = blankDraft(detail);
            if (!filter) {
              return;
            }
            onChange({ ...group, items: [...group.items, { kind: "group", group: { op: "and", items: [{ kind: "filter", filter }] } }] });
          }}
        >
          添加一组
        </button>
        <button type="button" className="ghost" onClick={onRemove}>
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

function FilterDialog({ detail, onClose, onSave }: { detail: DatabaseDetail; onClose: () => void; onSave: (config: ViewConfig) => Promise<void> }) {
  const [filters, setFilters] = useState<DraftFilter[]>(() => draftFilters(detail.filters));
  const [sorts, setSorts] = useState<DraftSort[]>(() => detail.sorts.map((sort) => ({ ...sort })));
  const [tree, setTree] = useState<DraftGroup | null>(() => (detail.filter ? draftGroup(detail.filter) : null));
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const first = detail.properties[0];

  function addFilter() {
    if (!first) {
      return;
    }
    const operator = filterOperators(first.type)[0]?.operator ?? "is_empty";
    setFilters((current) => [...current, { propertyId: first.id, operator, text: "", bool: false }]);
  }

  function addSort() {
    if (!first) {
      return;
    }
    setSorts((current) => [...current, { propertyId: first.id, direction: "asc" }]);
  }

  async function save() {
    const packed = packFilters(detail, filters);
    if (!packed || sorts.some((sort) => !detail.properties.some((property) => property.id === sort.propertyId))) {
      setFailed("把条件和排序填完整");
      return;
    }
    const patch: Partial<ViewConfig> = { filters: packed, sorts };
    if (tree) {
      const packedTree = packGroup(detail, tree);
      if (!packedTree) {
        setFailed("把条件和排序填完整");
        return;
      }
      if (storesTree(tree)) {
        patch.filter = packedTree;
      } else {
        const leaves = packedTree.items.filter((item): item is ViewFilter => !("items" in item));
        patch.filters = [...packed, ...leaves];
        if (detail.filter) {
          patch.filter = null;
        }
      }
    } else if (detail.filter) {
      patch.filter = null;
    }
    setBusy(true);
    setFailed(null);
    try {
      await onSave(viewPayload(detail, patch));
    } catch {
      setFailed("没能保存筛选");
      setBusy(false);
    }
  }

  return (
    <Modal title="筛选和排序" onClose={onClose}>
      {failed ? <p role="alert">{failed}</p> : null}
      <div className="db-rules">
        {filters.map((filter, index) => {
          const property = detail.properties.find((item) => item.id === filter.propertyId) ?? first;
          const operators = property ? filterOperators(property.type) : [];
          const spec = operators.find((item) => item.operator === filter.operator) ?? operators[0];
          return (
            <div className="db-rule" key={`filter-${index}`}>
              <label>
                <span className="db-label">条件 {index + 1}</span>
                <select
                  aria-label={`条件 ${index + 1} 属性`}
                  value={filter.propertyId}
                  onChange={(event) => {
                    const propertyId = event.currentTarget.value;
                    const nextProperty = detail.properties.find((item) => item.id === propertyId);
                    const nextOperator = nextProperty ? (filterOperators(nextProperty.type)[0]?.operator ?? "is_empty") : filter.operator;
                    setFilters((current) => current.map((item, itemIndex) => (itemIndex === index ? { ...item, propertyId, operator: nextOperator, text: "" } : item)));
                  }}
                >
                  {detail.properties.map((item) => (
                    <option key={item.id} value={item.id}>
                      {item.name}
                    </option>
                  ))}
                </select>
              </label>
              <select
                aria-label={`条件 ${index + 1} 操作`}
                value={filter.operator}
                onChange={(event) => {
                  const operator = event.currentTarget.value;
                  setFilters((current) => current.map((item, itemIndex) => (itemIndex === index ? { ...item, operator } : item)));
                }}
              >
                {operators.map((item) => (
                  <option key={item.operator} value={item.operator}>
                    {OPERATOR_LABEL[item.operator] ?? item.operator}
                  </option>
                ))}
              </select>
              {spec && spec.value !== "none" ? (
                spec.value === "boolean" ? (
                  <select
                    aria-label={`条件 ${index + 1} 值`}
                    value={filter.bool ? "true" : "false"}
                    onChange={(event) => {
                      const bool = event.currentTarget.value === "true";
                      setFilters((current) => current.map((item, itemIndex) => (itemIndex === index ? { ...item, bool } : item)));
                    }}
                  >
                    <option value="true">是</option>
                    <option value="false">否</option>
                  </select>
                ) : spec.value === "option" && property ? (
                  <select
                    aria-label={`条件 ${index + 1} 值`}
                    value={filter.text}
                    onChange={(event) => {
                      const text = event.currentTarget.value;
                      setFilters((current) => current.map((item, itemIndex) => (itemIndex === index ? { ...item, text } : item)));
                    }}
                  >
                    <option value="">选择</option>
                    {property.options.map((option) => (
                      <option key={option.id} value={option.id}>
                        {option.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    aria-label={`条件 ${index + 1} 值`}
                    type={spec.value === "date" ? "date" : "text"}
                    inputMode={spec.value === "number" ? "decimal" : undefined}
                    value={filter.text}
                    onChange={(event) => {
                      const text = event.currentTarget.value;
                      setFilters((current) => current.map((item, itemIndex) => (itemIndex === index ? { ...item, text } : item)));
                    }}
                  />
                )
              ) : null}
              <button
                type="button"
                className="ghost"
                onClick={() => setFilters((current) => current.filter((_, itemIndex) => itemIndex !== index))}
              >
                移除
              </button>
            </div>
          );
        })}
        <button type="button" className="ghost" onClick={addFilter} disabled={!first}>
          添加条件
        </button>
      </div>
      {tree ? (
        <GroupEditor detail={detail} depth={1} group={tree} onChange={setTree} onRemove={() => setTree(null)} />
      ) : (
        <button
          type="button"
          className="ghost"
          disabled={!first}
          onClick={() => {
            const filter = blankDraft(detail);
            if (!filter) {
              return;
            }
            setTree({ op: "and", items: [{ kind: "filter", filter }] });
          }}
        >
          添加一组
        </button>
      )}
      <div className="db-rules">
        {sorts.map((sort, index) => (
          <div className="db-rule" key={`sort-${index}`}>
            <label>
              <span className="db-label">排序 {index + 1}</span>
              <select
                aria-label={`排序 ${index + 1} 属性`}
                value={sort.propertyId}
                onChange={(event) => {
                  const propertyId = event.currentTarget.value;
                  setSorts((current) => current.map((item, itemIndex) => (itemIndex === index ? { ...item, propertyId } : item)));
                }}
              >
                {detail.properties.map((item) => (
                  <option key={item.id} value={item.id}>
                    {item.name}
                  </option>
                ))}
              </select>
            </label>
            <select
              aria-label={`排序 ${index + 1} 方向`}
              value={sort.direction}
              onChange={(event) => {
                const direction = event.currentTarget.value === "desc" ? "desc" : "asc";
                setSorts((current) => current.map((item, itemIndex) => (itemIndex === index ? { ...item, direction } : item)));
              }}
            >
              <option value="asc">升序</option>
              <option value="desc">降序</option>
            </select>
            <button
              type="button"
              className="ghost"
              aria-label={`排序 ${index + 1} 上移`}
              disabled={index === 0}
              onClick={() => {
                setSorts((current) => {
                  const next = current.slice();
                  const swap = next[index - 1];
                  const item = next[index];
                  if (!swap || !item) {
                    return current;
                  }
                  next[index - 1] = item;
                  next[index] = swap;
                  return next;
                });
              }}
            >
              上移
            </button>
            <button
              type="button"
              className="ghost"
              aria-label={`排序 ${index + 1} 下移`}
              disabled={index === sorts.length - 1}
              onClick={() => {
                setSorts((current) => {
                  const next = current.slice();
                  const swap = next[index + 1];
                  const item = next[index];
                  if (!swap || !item) {
                    return current;
                  }
                  next[index + 1] = item;
                  next[index] = swap;
                  return next;
                });
              }}
            >
              下移
            </button>
            <button type="button" className="ghost" onClick={() => setSorts((current) => current.filter((_, itemIndex) => itemIndex !== index))}>
              移除
            </button>
          </div>
        ))}
        <button type="button" className="ghost" onClick={addSort} disabled={!first}>
          添加排序
        </button>
      </div>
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

function ColumnDialog({ onClose, onCreate }: { onClose: () => void; onCreate: (name: string, type: PropertyType, options: string) => Promise<void> }) {
  const [name, setName] = useState("");
  const [type, setType] = useState<PropertyType>("text");
  const [options, setOptions] = useState("");
  const [failed, setFailed] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function create() {
    if (name.trim() === "") {
      setFailed("先写下列名");
      return;
    }
    if (CHOICE_TYPES.has(type) && options.split(",").every((item) => item.trim() === "")) {
      setFailed("先写下选项");
      return;
    }
    setBusy(true);
    setFailed(null);
    try {
      await onCreate(name.trim(), type, options);
    } catch {
      setFailed("没能新建列");
      setBusy(false);
    }
  }

  return (
    <Modal title="新列" onClose={onClose}>
      {failed ? <p role="alert">{failed}</p> : null}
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
            }
          }}
        >
          {(Object.keys(TYPE_LABEL) as PropertyType[]).map((item) => (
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

function isPropertyTypeValue(value: string): value is PropertyType {
  return Object.prototype.hasOwnProperty.call(TYPE_LABEL, value);
}

function ChoiceDialog({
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
  const initial = Array.isArray(value) ? value : [];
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

function FileDialog({ onClose, onSave }: { onClose: () => void; onSave: (fileId: string | null) => Promise<void> }) {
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

function RowGrip() {
  return (
    <svg viewBox="0 0 24 24" width="16" height="16" aria-hidden="true">
      <circle cx="9" cy="7" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="15" cy="7" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="9" cy="12" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="15" cy="12" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="9" cy="17" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
      <circle cx="15" cy="17" r="0.9" fill="none" stroke="currentColor" strokeWidth="1.6" />
    </svg>
  );
}

function AnchorMenu({
  label,
  top,
  left,
  onDismiss,
  onEscape,
  onDelete,
}: {
  label: string;
  top: number;
  left: number;
  onDismiss: () => void;
  onEscape: () => void;
  onDelete: () => void;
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

function CellEditor({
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

export function DatabaseTable({ databaseId, variant }: { databaseId: string; variant: "page" | "inline" }) {
  const [phase, setPhase] = useState<Phase>("loading");
  const [attempt, setAttempt] = useState(0);
  const [detail, setDetail] = useState<DatabaseDetail | null>(null);
  const [rows, setRows] = useState<DatabaseQueryRow[]>([]);
  const [capped, setCapped] = useState(false);
  const [scrollIndex, setScrollIndex] = useState(0);
  const [rowPx, setRowPx] = useState(40);
  const [notice, setNotice] = useState<string | null>(null);
  const [rowBusy, setRowBusy] = useState(false);
  const rowGate = useRef(false);
  const [dialog, setDialog] = useState<
    | null
    | { kind: "filter" }
    | { kind: "column" }
    | { kind: "delete-row"; row: DatabaseQueryRow }
    | { kind: "delete-column"; property: DatabaseProperty }
    | { kind: "choice"; row: DatabaseQueryRow; property: DatabaseProperty }
    | { kind: "file"; row: DatabaseQueryRow; property: DatabaseProperty }
  >(null);
  const [edit, setEdit] = useState<{ rowId: string; propertyId: string } | null>(null);
  const [menu, setMenu] = useState<{ kind: "row" | "column"; id: string; label: string; top: number; left: number } | null>(null);
  const returnFocusRef = useRef<string | null>(null);
  const moreRef = useRef<string | null>(null);
  const booted = useRef(false);
  const flight = useRef(false);
  const generation = useRef(0);
  const rowsRef = useRef<DatabaseQueryRow[]>([]);
  const scroller = useRef<HTMLDivElement>(null);
  const loadMoreRef = useRef<() => void>(() => {});

  useEffect(() => {
    const media = window.matchMedia("(max-width: 560px)");
    const apply = () => setRowPx(media.matches ? 44 : 40);
    apply();
    media.addEventListener("change", apply);
    return () => media.removeEventListener("change", apply);
  }, []);

  useEffect(() => {
    const ticket = generation.current + 1;
    generation.current = ticket;
    let alive = true;
    booted.current = false;
    moreRef.current = null;
    flight.current = false;
    rowsRef.current = [];
    setPhase("loading");
    setNotice(null);
    setEdit(null);
    setDialog(null);
    setMenu(null);
    setScrollIndex(0);
    loadDatabase(databaseId)
      .then(async (nextDetail) => {
        const page = await loadDatabaseRows(databaseId, null);
        if (!alive || generation.current !== ticket) {
          return;
        }
        const cappedPage = capRows(page.rows, page.nextCursor);
        moreRef.current = cappedPage.nextCursor;
        booted.current = true;
        rowsRef.current = cappedPage.rows;
        setDetail(nextDetail);
        setRows(cappedPage.rows);
        setCapped(cappedPage.capped);
        setRowBusy(false);
        setPhase("ready");
      })
      .catch(() => {
        if (alive) {
          setRowBusy(false);
          setPhase("error");
        }
      });
    return () => {
      alive = false;
    };
  }, [databaseId, attempt]);

  useEffect(() => {
    const el = scroller.current;
    if (!el || phase !== "ready") {
      return;
    }
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - rowPx * 12) {
      loadMoreRef.current();
    }
  }, [rows.length, phase, rowPx]);

  useEffect(() => {
    if (phase !== "ready" || detail?.type === "table" || !detail) {
      return;
    }
    loadMoreRef.current();
  }, [phase, detail, rows.length]);

  async function loadMore() {
    if (!booted.current || flight.current || moreRef.current === null) {
      return;
    }
    const ticket = generation.current;
    const cursor = moreRef.current;
    flight.current = true;
    try {
      const page = await loadDatabaseRows(databaseId, cursor);
      if (ticket !== generation.current) {
        return;
      }
      const seen = new Set(rowsRef.current.map((row) => row.id));
      const combined = rowsRef.current.concat(page.rows.filter((row) => !seen.has(row.id)));
      const cappedPage = capRows(combined, page.nextCursor);
      moreRef.current = cappedPage.nextCursor;
      rowsRef.current = cappedPage.rows;
      setRows(cappedPage.rows);
      setCapped(cappedPage.capped);
    } catch {
      if (ticket === generation.current) {
        setNotice("没能读取更多行");
      }
    } finally {
      if (ticket === generation.current) {
        flight.current = false;
      }
    }
  }

  loadMoreRef.current = () => {
    void loadMore();
  };

  async function reload() {
    setAttempt((value) => value + 1);
  }

  function onScroll(event: UIEvent<HTMLDivElement>) {
    const el = event.currentTarget;
    const index = Math.floor(el.scrollTop / rowPxNow());
    setScrollIndex((prev) => (prev === index ? prev : index));
    if (el.scrollTop + el.clientHeight >= el.scrollHeight - rowPxNow() * 12) {
      void loadMore();
    }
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
  }, [menu?.id, menu?.kind, scrollIndex, detail?.type]);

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
    if (!menu || !detail) {
      return;
    }
    if (menu.kind === "row") {
      const row = rowsRef.current.find((item) => item.id === menu.id);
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

  async function addRow() {
    if (rowGate.current) {
      return;
    }
    rowGate.current = true;
    setRowBusy(true);
    setNotice(null);
    try {
      const key = await claimRowCreateKey(databaseId);
      await createDatabaseRow(databaseId, "", key);
      try {
        await releaseRowCreateKey(databaseId, key);
      } catch {
        // 行已经写上。锁释放失败时键还在，下一次点击重放这一行。
      }
      await reload();
    } catch {
      setNotice("没能新建行");
      setRowBusy(false);
    } finally {
      rowGate.current = false;
    }
  }

  async function commitCell(row: DatabaseQueryRow, property: DatabaseProperty, text: string) {
    setEdit(null);
    let value: unknown = text;
    if (text === "") {
      value = null;
    } else if (property.type === "number") {
      const parsed = Number(text);
      if (!Number.isFinite(parsed)) {
        setNotice("这一格要填数字");
        return;
      }
      value = parsed;
    }
    setNotice(null);
    try {
      const saved = await saveDatabaseCell(databaseId, row.id, property.id, value);
      setRows((current) => {
        const next = current.map((item) => (item.id === saved.id ? saved : item));
        rowsRef.current = next;
        return next;
      });
    } catch {
      setNotice("没能保存这一格");
    }
  }

  async function commitValue(row: DatabaseQueryRow, property: DatabaseProperty, value: unknown) {
    setNotice(null);
    try {
      const saved = await saveDatabaseCell(databaseId, row.id, property.id, value);
      setRows((current) => {
        const next = current.map((item) => (item.id === saved.id ? saved : item));
        rowsRef.current = next;
        return next;
      });
      setDialog(null);
    } catch (error) {
      setNotice("没能保存这一格");
      throw error;
    }
  }

  function focusCell(rowId: string, propertyId: string) {
    const node = document.getElementById(`cell-${rowId}-${propertyId}`);
    node?.focus();
  }

  if (phase === "loading") {
    return <p role="status">正在读取</p>;
  }
  if (phase === "error" || !detail) {
    return (
      <p role="alert">
        没能读取表格。
        <button type="button" className="ghost" onClick={() => setAttempt((value) => value + 1)}>
          重试
        </button>
      </p>
    );
  }

  const start = Math.max(0, scrollIndex - OVERSCAN);
  const end = Math.min(rows.length, start + WINDOW_ROWS);
  const visible = rows.slice(start, end);
  const top = start * rowPx;
  const bottom = Math.max(0, rows.length - end) * rowPx;
  const columnWidths = detail.properties.map((property) => columnWidth(property.type));
  const tableMin = 220 + columnWidths.reduce((sum, width) => sum + width, 0);
  const createClass = variant === "page" ? "primary" : "ghost";
  const createButton = (
    <button type="button" className={createClass} disabled={rowBusy} onClick={() => void addRow()}>
      新建
    </button>
  );

  const ready = detail;
  async function persistView(patch: Partial<ViewConfig>) {
    if (patch.type !== undefined && Object.keys(patch).length === 1 && patch.type === ready.type) {
      return;
    }
    setNotice(null);
    setMenu(null);
    try {
      const saved = await saveDatabaseView(databaseId, viewPayload(ready, patch));
      setDetail((current) => (current ? applyView(current, saved) : current));
    } catch {
      setNotice("没能保存视图");
    }
  }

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
      {notice ? <p role="alert">{notice}</p> : null}
      {capped ? <p role="status">还有更多，这里先显示 2000 行</p> : null}
      <div className="db-toolbar">
        {rows.length > 0 ? createButton : null}
        <button type="button" className="ghost" onClick={() => setDialog({ kind: "column" })}>
          新列
        </button>
        <button type="button" className="ghost" onClick={() => setDialog({ kind: "filter" })}>
          筛选
        </button>
        <ViewBar
          detail={detail}
          onPatch={(patch) => {
            void persistView(patch);
          }}
        />
      </div>
      {rows.length === 0 ? (
        <p className="note">
          还没有行
          {createButton}
        </p>
      ) : null}
      {detail.type === "table" ? (
      <div
        ref={scroller}
        className="db-scroll"
        role="region"
        aria-label="表格"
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
                          <RowGrip />
                        </button>
                        <a className="db-name" href={pageHref(row.id)}>
                          {label}
                        </a>
                      </div>
                    </td>
                    {detail.properties.map((property) => {
                      const value = shownValue(row, property);
                      const numeric = isNumeric(property.type);
                      const editing = edit?.rowId === row.id && edit.propertyId === property.id;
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
                                const checked = event.currentTarget.checked;
                                const previous = value === true;
                                setRows((current) => {
                                  const next = current.map((item) =>
                                    item.id === row.id ? { ...item, cells: { ...item.cells, [property.id]: checked } } : item,
                                  );
                                  rowsRef.current = next;
                                  return next;
                                });
                                void commitValue(row, property, checked).catch(() => {
                                  setRows((current) => {
                                    const next = current.map((item) =>
                                      item.id === row.id ? { ...item, cells: { ...item.cells, [property.id]: previous } } : item,
                                    );
                                    rowsRef.current = next;
                                    return next;
                                  });
                                });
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
                              onCommit={(text) => void commitCell(row, property, text)}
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
                                <span className="db-badge">{optionOf(property, value)?.name ?? ""}</span>
                                <span>{optionOf(property, value)?.group ? GROUP_LABEL[optionOf(property, value)!.group!] : ""}</span>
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
      ) : (
        <RecordViews
          detail={detail}
          rows={rows}
          onCommit={commitValue}
          onEditGroup={(row, property) => setDialog({ kind: "choice", row, property })}
        />
      )}
      {dialog?.kind === "filter" ? (
        <FilterDialog
          detail={detail}
          onClose={() => setDialog(null)}
          onSave={async (config) => {
            const saved = await saveDatabaseView(databaseId, config);
            setDetail((current) => (current ? applyView(current, saved) : current));
            setDialog(null);
            await reload();
          }}
        />
      ) : null}
      {dialog?.kind === "column" ? (
        <ColumnDialog
          onClose={() => setDialog(null)}
          onCreate={async (name, type, options) => {
            const names = options
              .split(",")
              .map((item) => item.trim())
              .filter((item) => item !== "");
            const groups = ["todo", "doing", "done"] as const;
            const created = await createDatabaseProperty(
              databaseId,
              CHOICE_TYPES.has(type)
                ? {
                    name,
                    type,
                    options: names.map((optionName, index) =>
                      type === "status" ? { name: optionName, group: groups[Math.min(index, groups.length - 1)] ?? "done" } : { name: optionName },
                    ),
                  }
                : { name, type },
            );
            setDetail({ ...detail, properties: [...detail.properties, created] });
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
        />
      ) : null}
      {dialog?.kind === "delete-row" ? (
        <Modal title="删除行" onClose={() => { setDialog(null); focusBack(); }}>
          <p>把「{pageLabel(dialog.row.title)}」放进垃圾箱。</p>
          <div className="dialog-actions">
            <button type="button" className="ghost" onClick={() => { setDialog(null); focusBack(); }}>
              取消
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => {
                const row = dialog.row;
                setDialog(null);
                returnFocusRef.current = null;
                window.setTimeout(() => scroller.current?.focus(), 0);
                void deleteDatabaseRow(databaseId, row.id)
                  .then(() =>
                    setRows((current) => {
                      const next = current.filter((item) => item.id !== row.id);
                      rowsRef.current = next;
                      return next;
                    }),
                  )
                  .catch(() => setNotice("没能删除行"));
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
            <button type="button" className="ghost" onClick={() => { setDialog(null); focusBack(); }}>
              取消
            </button>
            <button
              type="button"
              className="ghost"
              onClick={() => {
                const property = dialog.property;
                setDialog(null);
                returnFocusRef.current = null;
                window.setTimeout(() => scroller.current?.focus(), 0);
                void deleteDatabaseProperty(databaseId, property.id)
                  .then(async () => {
                    const next = await loadDatabase(databaseId);
                    setDetail(next);
                  })
                  .catch(() => setNotice("没能删除列"));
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
          onClose={() => {
            const rowId = dialog.row.id;
            const propertyId = dialog.property.id;
            setDialog(null);
            window.setTimeout(() => focusCell(rowId, propertyId), 0);
          }}
          onSave={async (value) => {
            const rowId = dialog.row.id;
            const propertyId = dialog.property.id;
            await commitValue(dialog.row, dialog.property, value);
            window.setTimeout(() => focusCell(rowId, propertyId), 0);
          }}
        />
      ) : null}
      {dialog?.kind === "file" ? (
        <FileDialog
          onClose={() => {
            const rowId = dialog.row.id;
            const propertyId = dialog.property.id;
            setDialog(null);
            window.setTimeout(() => focusCell(rowId, propertyId), 0);
          }}
          onSave={async (fileId) => {
            const rowId = dialog.row.id;
            const propertyId = dialog.property.id;
            await commitValue(dialog.row, dialog.property, fileId);
            window.setTimeout(() => focusCell(rowId, propertyId), 0);
          }}
        />
      ) : null}
    </div>
  );
}
