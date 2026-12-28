import { useLeave, useSheet } from "./motion";
import {
  appendViewFilter,
  filterOperators,
  removeViewFilterLeaf,
  replaceViewFilterLeaf,
  type DatabaseDetail,
  type DatabaseProperty,
  type FilterGroup,
  type FilterNode,
  type ViewConfig,
  type ViewFilter,
  type ViewSort,
} from "@workbench/domain";
import { useEffect, useId, useRef, useState, type ReactNode } from "react";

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

type Pop =
  | { kind: "add-filter" }
  | { kind: "add-sort" }
  | { kind: "filter"; index: number }
  | { kind: "sort"; index: number }
  | { kind: "advanced" };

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

function draftFromDetail(detail: DatabaseDetail): DraftGroup | null {
  if (detail.filter) {
    return draftGroup(detail.filter);
  }
  if (detail.filters.length === 0) {
    return null;
  }
  return { op: "and", items: detail.filters.map((filter) => draftNode(filter)) };
}

function advancedPatch(detail: DatabaseDetail, tree: DraftGroup | null): Partial<ViewConfig> | null {
  if (!tree) {
    const patch: Partial<ViewConfig> = {};
    if (detail.filter) {
      patch.filter = null;
    } else if (detail.filters.length > 0) {
      patch.filters = [];
    }
    return patch;
  }
  const packedTree = packGroup(detail, tree);
  if (!packedTree) {
    return null;
  }
  if (storesTree(tree)) {
    return { filter: packedTree, filters: [] };
  }
  const leaves = packedTree.items.filter((item): item is ViewFilter => !("items" in item));
  return { filters: leaves, filter: null };
}

function valueLabel(property: DatabaseProperty | undefined, value: ViewFilter["value"]): string {
  if (value === true) {
    return "是";
  }
  if (value === false) {
    return "否";
  }
  if (value === undefined) {
    return "";
  }
  if (property && (property.type === "select" || property.type === "multi_select" || property.type === "status")) {
    return property.options.find((option) => option.id === value)?.name ?? String(value);
  }
  return String(value);
}

function filterLabel(detail: DatabaseDetail, filter: ViewFilter): string {
  const property = detail.properties.find((item) => item.id === filter.propertyId);
  const name = property?.name ?? "属性";
  const op = OPERATOR_LABEL[filter.operator] ?? filter.operator;
  const shown = valueLabel(property, filter.value);
  return shown === "" ? `${name} ${op}` : `${name} ${op} ${shown}`;
}

function sortLabel(detail: DatabaseDetail, sort: ViewSort): string {
  const property = detail.properties.find((item) => item.id === sort.propertyId);
  return `${property?.name ?? "属性"} ${sort.direction === "desc" ? "降序" : "升序"}`;
}

function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  const sheet = useSheet(ref);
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
      ref={sheet}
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
          className="ghost db-hit db-secondary"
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

function placeBox(anchor: HTMLElement | null): { top: number; left: number } {
  const rect = anchor?.getBoundingClientRect();
  if (!rect) {
    return { top: 48, left: 16 };
  }
  const width = 320;
  const left = Math.max(8, Math.min(rect.left, window.innerWidth - width - 8));
  return { top: rect.bottom + 4, left };
}

function Popover({
  anchor,
  label,
  role,
  onClose,
  onSubmit,
  children,
}: {
  anchor: HTMLElement | null;
  label: string;
  role: "menu" | "dialog";
  onClose: () => void;
  onSubmit?: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const menu = useLeave(ref, "menu");
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  const spot = placeBox(anchor);
  useEffect(() => {
    const node = ref.current;
    const focusable = node?.querySelector<HTMLElement>("input, select, button, [role=menuitem]");
    focusable?.focus();
    function onPointer(event: PointerEvent) {
      const target = event.target;
      if (!(target instanceof Node) || node?.contains(target)) {
        return;
      }
      if (target instanceof Element && target.closest("[data-filter-anchor]")) {
        return;
      }
      closeRef.current();
    }
    function onKey(event: KeyboardEvent) {
      if (event.key !== "Escape") {
        return;
      }
      event.preventDefault();
      event.stopPropagation();
      closeRef.current();
    }
    window.addEventListener("pointerdown", onPointer);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("pointerdown", onPointer);
      window.removeEventListener("keydown", onKey);
    };
  }, []);
  return (
    <div
      ref={menu}
      className="db-pop"
      role={role}
      aria-label={label}
      style={{ top: spot.top, left: spot.left }}
      onKeyDown={(event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeRef.current();
          return;
        }
        if (event.key === "Enter" && onSubmit) {
          const target = event.target;
          if (target instanceof HTMLButtonElement || target instanceof HTMLTextAreaElement) {
            return;
          }
          event.preventDefault();
          event.stopPropagation();
          onSubmit();
          return;
        }
        if (event.key !== "Tab") {
          return;
        }
        const node = ref.current;
        if (!node) {
          return;
        }
        const items = Array.from(node.querySelectorAll<HTMLElement>("input, select, button, [role=menuitem], [href]")).filter((item) => !item.hasAttribute("disabled"));
        const first = items[0];
        const last = items[items.length - 1];
        if (!first || !last) {
          return;
        }
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      }}
    >
      {children}
    </div>
  );
}

function ValueFields({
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
  const property = detail.properties.find((item) => item.id === draft.propertyId);
  const operators = property ? filterOperators(property.type) : [];
  const spec = operators.find((item) => item.operator === draft.operator) ?? operators[0];
  return (
    <>
      <label className="db-field">
        操作
        <select aria-label={`${prefix} 操作`} value={draft.operator} onChange={(event) => onChange({ ...draft, operator: event.currentTarget.value })}>
          {operators.map((item) => (
            <option key={item.operator} value={item.operator}>
              {OPERATOR_LABEL[item.operator] ?? item.operator}
            </option>
          ))}
        </select>
      </label>
      {spec && spec.value !== "none" ? (
        spec.value === "boolean" ? (
          <label className="db-field">
            值
            <select aria-label={`${prefix} 值`} value={draft.bool ? "true" : "false"} onChange={(event) => onChange({ ...draft, bool: event.currentTarget.value === "true" })}>
              <option value="true">是</option>
              <option value="false">否</option>
            </select>
          </label>
        ) : spec.value === "option" && property ? (
          <label className="db-field">
            值
            <select aria-label={`${prefix} 值`} value={draft.text} onChange={(event) => onChange({ ...draft, text: event.currentTarget.value })}>
              <option value="">选择</option>
              {property.options.map((option) => (
                <option key={option.id} value={option.id}>
                  {option.name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <label className="db-field">
            值
            <input
              aria-label={`${prefix} 值`}
              type={spec.value === "date" ? "date" : "text"}
              inputMode={spec.value === "number" ? "decimal" : undefined}
              value={draft.text}
              onChange={(event) => onChange({ ...draft, text: event.currentTarget.value })}
            />
          </label>
        )
      ) : null}
    </>
  );
}

export function FilterControls({
  detail,
  onSave,
  leading,
  trailing,
}: {
  detail: DatabaseDetail;
  onSave: (patch: Partial<ViewConfig>) => Promise<void>;
  leading?: ReactNode;
  trailing?: ReactNode;
}) {
  const [pop, setPop] = useState<Pop | null>(null);
  const [query, setQuery] = useState("");
  const [picked, setPicked] = useState<DraftFilter | null>(null);
  const [sortDraft, setSortDraft] = useState<DraftSort | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const filterAnchor = useRef<HTMLButtonElement>(null);
  const sortAnchor = useRef<HTMLButtonElement>(null);
  const chipAnchors = useRef(new Map<string, HTMLButtonElement>());
  const returnFocus = useRef<HTMLElement | null>(null);

  function closePop() {
    const back = returnFocus.current;
    setPop(null);
    setQuery("");
    setPicked(null);
    setSortDraft(null);
    setFailed(null);
    window.setTimeout(() => back?.focus(), 0);
  }

  function openPop(next: Pop, anchor: HTMLElement | null) {
    returnFocus.current = anchor;
    setFailed(null);
    setQuery("");
    setPicked(null);
    setSortDraft(next.kind === "add-sort" ? { propertyId: "", direction: "asc" } : null);
    setPop(next);
  }

  const needle = query.trim().toLowerCase();
  const properties = detail.properties.filter((property) => needle === "" || property.name.toLowerCase().includes(needle));
  const showChips = detail.filters.length > 0 || detail.sorts.length > 0 || detail.filter !== null;

  async function commit(patch: Partial<ViewConfig>) {
    setFailed(null);
    closePop();
    try {
      await onSave(patch);
    } catch {
      // 保存失败时表格上会留下提示，标签回到上一份配置。
    }
  }

  async function addFilter() {
    if (!picked) {
      return;
    }
    const packed = packFilters(detail, [picked]);
    const one = packed?.[0];
    if (!one) {
      setFailed("把条件填完整");
      return;
    }
    const next = appendViewFilter(detail, one);
    if (!next) {
      setFailed("筛选最多 3 层、30 个条件，这条没有加上");
      return;
    }
    await commit(next);
  }

  async function saveFilter(index: number, draft: DraftFilter) {
    const packed = packFilters(detail, [draft]);
    const one = packed?.[0];
    if (!one) {
      setFailed("把条件填完整");
      return;
    }
    if (detail.filter) {
      const next = replaceViewFilterLeaf(detail, index, one);
      if (!next) {
        setFailed("把条件填完整");
        return;
      }
      await commit(next);
      return;
    }
    const filters = detail.filters.map((item, itemIndex) => (itemIndex === index ? one : item));
    await commit({ filters });
  }

  async function removeFilter(index: number) {
    if (detail.filter) {
      const next = removeViewFilterLeaf(detail, index);
      if (!next) {
        return;
      }
      await commit(next);
      return;
    }
    await commit({ filters: detail.filters.filter((_, itemIndex) => itemIndex !== index) });
  }

  async function addSort() {
    if (!sortDraft?.propertyId) {
      setFailed("先选一个属性");
      return;
    }
    await commit({ sorts: [...detail.sorts, { propertyId: sortDraft.propertyId, direction: sortDraft.direction }] });
  }

  async function saveSort(index: number, sort: ViewSort) {
    const sorts = detail.sorts.map((item, itemIndex) => (itemIndex === index ? sort : item));
    await commit({ sorts });
  }

  async function moveSort(index: number, delta: number) {
    const next = detail.sorts.slice();
    const swap = next[index + delta];
    const item = next[index];
    if (!swap || !item) {
      return;
    }
    next[index + delta] = item;
    next[index] = swap;
    await commit({ sorts: next });
  }

  const anchor =
    pop?.kind === "add-filter"
      ? filterAnchor.current
      : pop?.kind === "add-sort"
        ? sortAnchor.current
        : pop?.kind === "filter"
          ? (chipAnchors.current.get(`f-${pop.index}`) ?? null)
          : pop?.kind === "sort"
            ? (chipAnchors.current.get(`s-${pop.index}`) ?? null)
            : null;

  return (
    <>
      <div className="db-toolbar">
        <div className="db-views-slot">{leading}</div>
        <div className="db-actions">
          <button
            ref={filterAnchor}
            type="button"
            className="ghost db-hit"
            data-filter-anchor=""
            aria-expanded={pop?.kind === "add-filter"}
            aria-haspopup="menu"
            onClick={() => (pop?.kind === "add-filter" ? closePop() : openPop({ kind: "add-filter" }, filterAnchor.current))}
          >
            筛选
          </button>
          <button
            ref={sortAnchor}
            type="button"
            className="ghost db-hit"
            data-filter-anchor=""
            aria-expanded={pop?.kind === "add-sort"}
            aria-haspopup="menu"
            onClick={() => (pop?.kind === "add-sort" ? closePop() : openPop({ kind: "add-sort" }, sortAnchor.current))}
          >
            排序
          </button>
          {trailing}
        </div>
      </div>
      {showChips ? (
        <div className="db-chips">
          {filterChips(detail).map((chip) =>
            chip.kind === "group" ? (
              <button
                key={`group-${chip.key}`}
                type="button"
                className="db-chip"
                data-filter-anchor=""
                onClick={() => openPop({ kind: "advanced" }, filterAnchor.current)}
              >
                一组条件
              </button>
            ) : (
              <button
                key={`filter-${chip.filter.propertyId}-${chip.index}`}
                ref={(node) => {
                  if (node) {
                    chipAnchors.current.set(`f-${chip.index}`, node);
                  }
                }}
                type="button"
                className="db-chip"
                data-filter-anchor=""
                aria-expanded={pop?.kind === "filter" && pop.index === chip.index}
                onClick={() => openPop({ kind: "filter", index: chip.index }, chipAnchors.current.get(`f-${chip.index}`) ?? null)}
              >
                {filterLabel(detail, chip.filter)}
              </button>
            ),
          )}
          {detail.sorts.map((sort, index) => (
            <button
              key={`sort-${sort.propertyId}-${index}`}
              ref={(node) => {
                if (node) {
                  chipAnchors.current.set(`s-${index}`, node);
                }
              }}
              type="button"
              className="db-chip"
              data-filter-anchor=""
              aria-expanded={pop?.kind === "sort" && pop.index === index}
              onClick={() => openPop({ kind: "sort", index }, chipAnchors.current.get(`s-${index}`) ?? null)}
            >
              {sortLabel(detail, sort)}
            </button>
          ))}
        </div>
      ) : null}
      {pop?.kind === "add-filter" && !picked ? (
        <Popover anchor={anchor} label="筛选" role="menu" onClose={closePop}>
          <label className="db-field">
            搜索属性
            <input aria-label="搜索属性" value={query} placeholder="搜索属性" onChange={(event) => setQuery(event.currentTarget.value)} />
          </label>
          {properties.length === 0 ? <p className="note">没有匹配的属性</p> : null}
          {properties.map((property) => (
            <button
              key={property.id}
              type="button"
              role="menuitem"
              onClick={() => {
                const operator = filterOperators(property.type)[0]?.operator ?? "is_empty";
                setPicked({ propertyId: property.id, operator, text: "", bool: false });
              }}
            >
              {property.name}
            </button>
          ))}
          <div className="block-menu-rule" role="separator" />
          <button type="button" role="menuitem" onClick={() => setPop({ kind: "advanced" })}>
            高级筛选
          </button>
        </Popover>
      ) : null}
      {pop?.kind === "add-filter" && picked ? (
        <Popover anchor={anchor} label="添加筛选条件" role="dialog" onClose={closePop} onSubmit={() => void addFilter()}>
          <p className="db-label">{detail.properties.find((item) => item.id === picked.propertyId)?.name}</p>
          {failed ? <p role="alert">{failed}</p> : null}
          <ValueFields detail={detail} draft={picked} prefix={`条件 ${detail.filters.length + 1}`} onChange={setPicked} />
          <div className="dialog-actions">
            <button type="button" className="ghost db-hit" onClick={() => setPicked(null)}>
              返回
            </button>
            <button type="button" className="primary db-hit" onClick={() => void addFilter()}>
              添加
            </button>
          </div>
        </Popover>
      ) : null}
      {pop?.kind === "add-sort" && sortDraft && !sortDraft.propertyId ? (
        <Popover anchor={anchor} label="排序" role="menu" onClose={closePop}>
          <label className="db-field">
            搜索属性
            <input aria-label="搜索属性" value={query} placeholder="搜索属性" onChange={(event) => setQuery(event.currentTarget.value)} />
          </label>
          {properties.length === 0 ? <p className="note">没有匹配的属性</p> : null}
          {properties.map((property) => (
            <button key={property.id} type="button" role="menuitem" onClick={() => setSortDraft({ propertyId: property.id, direction: "asc" })}>
              {property.name}
            </button>
          ))}
        </Popover>
      ) : null}
      {pop?.kind === "add-sort" && sortDraft?.propertyId ? (
        <Popover anchor={anchor} label="添加排序" role="dialog" onClose={closePop} onSubmit={() => void addSort()}>
          <p className="db-label">{detail.properties.find((item) => item.id === sortDraft.propertyId)?.name}</p>
          {failed ? <p role="alert">{failed}</p> : null}
          <label className="db-field">
            方向
            <select
              aria-label={`排序 ${detail.sorts.length + 1} 方向`}
              value={sortDraft.direction}
              onChange={(event) => setSortDraft({ ...sortDraft, direction: event.currentTarget.value === "desc" ? "desc" : "asc" })}
            >
              <option value="asc">升序</option>
              <option value="desc">降序</option>
            </select>
          </label>
          <div className="dialog-actions">
            <button type="button" className="ghost db-hit" onClick={() => setSortDraft({ propertyId: "", direction: sortDraft.direction })}>
              返回
            </button>
            <button type="button" className="primary db-hit" onClick={() => void addSort()}>
              添加
            </button>
          </div>
        </Popover>
      ) : null}
      {pop?.kind === "filter" ? (
        <FilterChipEditor
          detail={detail}
          index={pop.index}
          filter={leafAt(detail, pop.index)}
          anchor={anchor}
          failed={failed}
          onClose={closePop}
          onSave={(draft) => void saveFilter(pop.index, draft)}
          onRemove={() => void removeFilter(pop.index)}
        />
      ) : null}
      {pop?.kind === "sort" ? (
        <SortChipEditor
          detail={detail}
          index={pop.index}
          anchor={anchor}
          failed={failed}
          onClose={closePop}
          onSave={(sort) => void saveSort(pop.index, sort)}
          onMove={(delta) => void moveSort(pop.index, delta)}
          onRemove={() => void commit({ sorts: detail.sorts.filter((_, itemIndex) => itemIndex !== pop.index) })}
        />
      ) : null}
      {pop?.kind === "advanced" ? <AdvancedDialog detail={detail} onClose={closePop} onSave={onSave} /> : null}
    </>
  );
}

function isGroupNode(node: FilterNode): node is FilterGroup {
  return "items" in node;
}

function leafAt(detail: DatabaseDetail, index: number): ViewFilter | undefined {
  if (detail.filter?.op === "and") {
    const item = detail.filter.items[index];
    return item && !isGroupNode(item) ? item : undefined;
  }
  return detail.filters[index];
}

type FilterChip = { kind: "leaf"; index: number; filter: ViewFilter } | { kind: "group"; key: string };

function filterChips(detail: DatabaseDetail): FilterChip[] {
  const tree = detail.filter;
  if (!tree) {
    return detail.filters.map((filter, index) => ({ kind: "leaf", index, filter }));
  }
  if (tree.op === "or") {
    return [{ kind: "group", key: "or" }];
  }
  return tree.items.map((item, index) => (isGroupNode(item) ? { kind: "group", key: String(index) } : { kind: "leaf", index, filter: item }));
}

function FilterChipEditor({
  detail,
  index,
  filter,
  anchor,
  failed,
  onClose,
  onSave,
  onRemove,
}: {
  detail: DatabaseDetail;
  index: number;
  filter: ViewFilter | undefined;
  anchor: HTMLElement | null;
  failed: string | null;
  onClose: () => void;
  onSave: (draft: DraftFilter) => void;
  onRemove: () => void;
}) {
  const current = filter;
  const [draft, setDraft] = useState<DraftFilter | null>(() => (current ? (draftFilters([current])[0] ?? null) : null));
  if (!current || !draft) {
    return null;
  }
  return (
    <Popover anchor={anchor} label={filterLabel(detail, current)} role="dialog" onClose={onClose}>
      {failed ? <p role="alert">{failed}</p> : null}
      <ValueFields detail={detail} draft={draft} prefix={`条件 ${index + 1}`} onChange={setDraft} />
      <div className="dialog-actions">
        <button type="button" className="ghost db-hit" onClick={onRemove}>
          删除
        </button>
        <button type="button" className="ghost db-hit" onClick={() => onSave(draft)}>
          保存
        </button>
      </div>
    </Popover>
  );
}

function SortChipEditor({
  detail,
  index,
  anchor,
  failed,
  onClose,
  onSave,
  onMove,
  onRemove,
}: {
  detail: DatabaseDetail;
  index: number;
  anchor: HTMLElement | null;
  failed: string | null;
  onClose: () => void;
  onSave: (sort: ViewSort) => void;
  onMove: (delta: number) => void;
  onRemove: () => void;
}) {
  const current = detail.sorts[index];
  const [direction, setDirection] = useState<"asc" | "desc">(current?.direction ?? "asc");
  if (!current) {
    return null;
  }
  return (
    <Popover anchor={anchor} label={sortLabel(detail, current)} role="dialog" onClose={onClose}>
      {failed ? <p role="alert">{failed}</p> : null}
      <label className="db-field">
        方向
        <select
          aria-label={`排序 ${index + 1} 方向`}
          value={direction}
          onChange={(event) => {
            const next = event.currentTarget.value === "desc" ? "desc" : "asc";
            setDirection(next);
          }}
        >
          <option value="asc">升序</option>
          <option value="desc">降序</option>
        </select>
      </label>
      <div className="db-rule">
        <button type="button" className="ghost db-hit" aria-label={`排序 ${index + 1} 上移`} disabled={index === 0} onClick={() => onMove(-1)}>
          上移
        </button>
        <button type="button" className="ghost db-hit" aria-label={`排序 ${index + 1} 下移`} disabled={index === detail.sorts.length - 1} onClick={() => onMove(1)}>
          下移
        </button>
        <button type="button" className="ghost db-hit" onClick={onRemove}>
          删除
        </button>
      </div>
      <div className="dialog-actions">
        <button type="button" className="ghost db-hit" onClick={() => onSave({ propertyId: current.propertyId, direction })}>
          保存
        </button>
      </div>
    </Popover>
  );
}

function AdvancedDialog({ detail, onClose, onSave }: { detail: DatabaseDetail; onClose: () => void; onSave: (patch: Partial<ViewConfig>) => Promise<void> }) {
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
      <div className="dialog-actions">
        <button type="button" className="ghost db-hit" onClick={onClose}>
          取消
        </button>
        <button type="button" className="primary db-hit" disabled={busy} onClick={() => void save()}>
          保存
        </button>
      </div>
    </Modal>
  );
}
