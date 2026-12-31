import {
  filterOperators,
  type ViewFilter,
  type DatabaseDetail,
  type DatabaseProperty,
  type FilterNode,
  type FilterGroup,
  type ViewConfig,
} from "@workbench/domain";

export type DraftFilter = {
  propertyId: string;
  operator: string;
  text: string;
  bool: boolean;
};

type DraftNode = { kind: "filter"; filter: DraftFilter } | { kind: "group"; group: DraftGroup };

export type DraftGroup = {
  op: "and" | "or";
  items: DraftNode[];
};

export function draftFilter(filter: ViewFilter): DraftFilter {
  return {
    propertyId: filter.propertyId,
    operator: filter.operator,
    text: typeof filter.value === "string" || typeof filter.value === "number" ? String(filter.value) : "",
    bool: filter.value === true,
  };
}

/** 条件没填完整，或属性与运算已经对不上时返回 null。 */
export function packFilter(detail: DatabaseDetail, draft: DraftFilter): ViewFilter | null {
  const { propertyId, operator } = draft;
  const property = detail.properties.find((item) => item.id === propertyId);
  const spec = property && filterOperators(property.type).find((item) => item.operator === operator);
  if (!spec) {
    return null;
  }
  if (spec.value === "none") {
    return { propertyId, operator };
  }
  if (spec.value === "boolean") {
    return { propertyId, operator, value: draft.bool };
  }
  if (spec.value === "number") {
    const value = Number(draft.text);
    return Number.isFinite(value) ? { propertyId, operator, value } : null;
  }
  return draft.text === "" ? null : { propertyId, operator, value: draft.text };
}

/** 刚选中一个属性时的空白条件，用它的第一种运算。 */
export function blankDraft(property: DatabaseProperty): DraftFilter {
  return { propertyId: property.id, operator: filterOperators(property.type)[0]?.operator ?? "is_empty", text: "", bool: false };
}

function draftNode(node: FilterNode): DraftNode {
  return isGroupNode(node) ? { kind: "group", group: draftGroup(node) } : { kind: "filter", filter: draftFilter(node) };
}

function draftGroup(group: FilterGroup): DraftGroup {
  return { op: group.op, items: group.items.map(draftNode) };
}

function packGroup(detail: DatabaseDetail, group: DraftGroup): FilterGroup | null {
  const items: FilterNode[] = [];
  for (const node of group.items) {
    const packed = node.kind === "filter" ? packFilter(detail, node.filter) : packGroup(detail, node.group);
    if (!packed) {
      return null;
    }
    items.push(packed);
  }
  return items.length === 0 ? null : { op: group.op, items };
}

function storesTree(group: DraftGroup): boolean {
  if (group.op === "or") {
    return true;
  }
  return group.items.some((item) => item.kind === "group");
}

export function draftFromDetail(detail: DatabaseDetail): DraftGroup | null {
  if (detail.filter) {
    return draftGroup(detail.filter);
  }
  if (detail.filters.length === 0) {
    return null;
  }
  return { op: "and", items: detail.filters.map((filter) => draftNode(filter)) };
}

export function advancedPatch(detail: DatabaseDetail, tree: DraftGroup | null): Partial<ViewConfig> | null {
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

function isGroupNode(node: FilterNode): node is FilterGroup {
  return "items" in node;
}

export function leafAt(detail: DatabaseDetail, index: number): ViewFilter | undefined {
  if (detail.filter?.op === "and") {
    const item = detail.filter.items[index];
    return item && !isGroupNode(item) ? item : undefined;
  }
  return detail.filters[index];
}

type FilterChip = { kind: "leaf"; index: number; filter: ViewFilter } | { kind: "group"; key: string };

export function filterChips(detail: DatabaseDetail): FilterChip[] {
  const tree = detail.filter;
  if (!tree) {
    return detail.filters.map((filter, index) => ({ kind: "leaf", index, filter }));
  }
  if (tree.op === "or") {
    return [{ kind: "group", key: "or" }];
  }
  return tree.items.map((item, index) => (isGroupNode(item) ? { kind: "group", key: String(index) } : { kind: "leaf", index, filter: item }));
}
