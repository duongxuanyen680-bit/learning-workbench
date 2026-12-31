import {
  MAX_FILTER_DEPTH,
  MAX_FILTER_NODES,
  propertyOption,
  appendViewFilter,
  replaceViewFilterLeaf,
  removeViewFilterLeaf,
  type DatabaseProperty,
  type ViewFilter,
  type DatabaseDetail,
  type ViewSort,
  type ViewConfig,
} from "@workbench/domain";
import { OPERATOR_LABEL, ValueFields, AdvancedDialog } from "./filter-fields";
import { useState, useRef, type ReactNode } from "react";
import { packFilter, filterChips, blankDraft, leafAt, draftFilter, type DraftFilter } from "./filter-draft";
import { Popover } from "./filter-popover";

type Pop =
  | { kind: "add-filter" }
  | { kind: "add-sort" }
  | { kind: "filter"; index: number }
  | { kind: "sort"; index: number }
  | { kind: "advanced" };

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
    return propertyOption(property, value)?.name ?? String(value);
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
  const [sortDraft, setSortDraft] = useState<ViewSort | null>(null);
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
    const one = packFilter(detail, picked);
    if (!one) {
      setFailed("把条件填完整");
      return;
    }
    const next = appendViewFilter(detail, one);
    if (!next) {
      setFailed(`筛选最多 ${MAX_FILTER_DEPTH} 层、${MAX_FILTER_NODES} 个条件，这条没有加上`);
      return;
    }
    await commit(next);
  }

  async function saveFilter(index: number, draft: DraftFilter) {
    const one = packFilter(detail, draft);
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
    await commit({ sorts: [...detail.sorts, sortDraft] });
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
                setPicked(blankDraft(property));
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
  const [draft, setDraft] = useState<DraftFilter | null>(() => (current ? draftFilter(current) : null));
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
