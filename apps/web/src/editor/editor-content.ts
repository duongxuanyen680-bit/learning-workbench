// 编辑器文档与已保存内容块之间的转换和比较。不涉及界面。
import {
  BLOCK_TYPES,
  isFileBlockType,
  ROW_ID_PATTERN,
  sortKeyBetween,
  siblingsOf,
  type PlacedBlock,
  type PageBlock,
} from "@workbench/domain";
import { plainToString, schema } from "./editor-schema";
import type { BlockChanges } from "../api/blocks";

const BLOCK_TYPES_SET = new Set<string>(BLOCK_TYPES);
const INLINE_TYPES = new Set([
  "paragraph",
  "heading",
  "bulletListItem",
  "numberedListItem",
  "checkListItem",
  "toggleListItem",
  "quote",
  "callout",
]);
const PLAIN_TYPES = new Set(["codeBlock", "mathBlock"]);
const NONE_TYPES = new Set(["divider", "databaseBlock", "columnList", "column"]);
const STYLE_KEYS = new Set(["bold", "italic", "underline", "strike", "code"]);

export type EditorNode = {
  id: string;
  type: string;
  props: Record<string, unknown>;
  content?: unknown;
  children?: EditorNode[];
};

export type Snap = PlacedBlock & { version: number | null; loaded: boolean };

function normalize(value: unknown): unknown {
  if (Array.isArray(value)) {
    return value.map(normalize);
  }
  if (value && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const item = (value as Record<string, unknown>)[key];
      if (item !== undefined) {
        out[key] = normalize(item);
      }
    }
    return out;
  }
  return value;
}

function canon(value: unknown): string {
  return JSON.stringify(normalize(value));
}

function canonicalInline(content: unknown): unknown {
  if (!Array.isArray(content)) {
    return content ?? [];
  }
  return content.map((item) => {
    if (!item || typeof item !== "object") {
      return item;
    }
    const node = item as Record<string, unknown>;
    if (node.type === "mathInline") {
      const props = node.props && typeof node.props === "object" ? (node.props as Record<string, unknown>) : {};
      const formula = typeof props.formula === "string" ? props.formula : plainToString(node.content);
      return { type: "mathInline", props: { formula } };
    }
    if (node.type === "link") {
      return { ...normalize(node) as Record<string, unknown>, content: canonicalInline(node.content ?? []) };
    }
    return normalize(node);
  });
}

function storedProps(type: string, props: Record<string, unknown>): Record<string, unknown> {
  if (type === "columnList" || type === "column") {
    return {};
  }
  if (type === "databaseBlock") {
    return { databaseId: typeof props.databaseId === "string" ? props.databaseId : "" };
  }
  if (!isFileBlockType(type)) {
    return props;
  }
  return {
    fileId: typeof props.fileId === "string" ? props.fileId : "",
    name: typeof props.name === "string" ? props.name : "",
    contentType: typeof props.contentType === "string" ? props.contentType : "",
  };
}

function canonicalContent(type: string, content: unknown): unknown {
  if (PLAIN_TYPES.has(type)) {
    return plainToString(content);
  }
  if (NONE_TYPES.has(type) || isFileBlockType(type)) {
    return null;
  }
  if (INLINE_TYPES.has(type)) {
    return content == null ? [] : canonicalInline(content);
  }
  return content == null ? null : normalize(content);
}

function stylesOk(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  return Object.keys(value).every((key) => STYLE_KEYS.has(key));
}

function inlineOk(value: unknown): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  for (const item of value) {
    if (!item || typeof item !== "object") {
      return false;
    }
    const node = item as Record<string, unknown>;
    if (node.type === "text") {
      if (typeof node.text !== "string" || (node.styles != null && !stylesOk(node.styles))) {
        return false;
      }
    } else if (node.type === "link") {
      const props = node.props;
      const href = node.href ?? (props && typeof props === "object" ? (props as Record<string, unknown>).href : undefined);
      if (typeof href !== "string" || !inlineOk(node.content ?? [])) {
        return false;
      }
    } else if (node.type === "mathInline") {
      const props = node.props;
      const formula = props && typeof props === "object" && !Array.isArray(props) ? (props as Record<string, unknown>).formula : undefined;
      const legacy = typeof node.content === "string" || Array.isArray(node.content);
      if (typeof formula !== "string" && !legacy && formula != null) {
        return false;
      }
      if (props != null && (typeof props !== "object" || Array.isArray(props))) {
        return false;
      }
    } else if (node.type === "pageMention") {
      const props = node.props;
      if (!props || typeof props !== "object" || typeof (props as Record<string, unknown>).pageId !== "string") {
        return false;
      }
    } else {
      return false;
    }
  }
  return true;
}

function contentShapeOk(block: PageBlock): boolean {
  if (block.type === "heading" && "level" in block.props) {
    const level = block.props.level;
    if (level !== 1 && level !== 2 && level !== 3) {
      return false;
    }
  }
  if (INLINE_TYPES.has(block.type)) {
    return block.content == null || inlineOk(block.content);
  }
  if (PLAIN_TYPES.has(block.type)) {
    return block.content == null || typeof block.content === "string" || Array.isArray(block.content);
  }
  if (block.type === "databaseBlock") {
    return block.content == null && Object.keys(block.props).length === 1 && typeof block.props.databaseId === "string" && block.props.databaseId.length > 0;
  }
  if (block.type === "columnList" || block.type === "column") {
    return block.content == null && Object.keys(block.props).length === 0;
  }
  if (NONE_TYPES.has(block.type)) {
    return block.content == null;
  }
  if (isFileBlockType(block.type)) {
    if (block.content != null) {
      return false;
    }
    const keys = Object.keys(block.props);
    return keys.length === 3 && typeof block.props.fileId === "string" && typeof block.props.name === "string" && typeof block.props.contentType === "string";
  }
  if (block.type === "table") {
    return block.content == null || (typeof block.content === "object" && !Array.isArray(block.content));
  }
  return false;
}

export function readable(blocks: readonly PageBlock[]): boolean {
  const ids = new Set<string>();
  for (const block of blocks) {
    if (!ROW_ID_PATTERN.test(block.id) || ids.has(block.id) || !BLOCK_TYPES_SET.has(block.type)) {
      return false;
    }
    ids.add(block.id);
  }
  const parentOf = new Map(blocks.map((block) => [block.id, block.parentBlockId]));
  for (const parent of parentOf.values()) {
    if (parent !== null && !ids.has(parent)) {
      return false;
    }
  }
  const mark = new Map<string, number>();
  function visit(id: string): boolean {
    const state = mark.get(id) ?? 0;
    if (state === 1) {
      return true;
    }
    if (state === 2) {
      return false;
    }
    mark.set(id, 1);
    const parent = parentOf.get(id);
    if (parent && visit(parent)) {
      return true;
    }
    mark.set(id, 2);
    return false;
  }
  for (const id of ids) {
    if (visit(id)) {
      return false;
    }
  }
  return blocks.every(contentShapeOk);
}

function canKeep(key: string, prev: string | null): boolean {
  if (prev !== null && key <= prev) {
    return false;
  }
  try {
    sortKeyBetween(key, null);
    return true;
  } catch {
    return false;
  }
}

function assignKeys(nodes: readonly { id: string }[], previous: ReadonlyMap<string, Snap>): string[] {
  const assigned: string[] = [];
  let prev: string | null = null;
  for (let index = 0; index < nodes.length; index += 1) {
    const existing = previous.get(nodes[index]!.id)?.sortKey;
    if (existing && canKeep(existing, prev)) {
      assigned.push(existing);
      prev = existing;
      continue;
    }
    let upper: string | null = null;
    for (let next = index + 1; next < nodes.length; next += 1) {
      const candidate = previous.get(nodes[next]!.id)?.sortKey;
      if (candidate && canKeep(candidate, prev)) {
        upper = candidate;
        break;
      }
    }
    const key = sortKeyBetween(prev, upper);
    assigned.push(key);
    prev = key;
  }
  return assigned;
}

export function asBlocks(value: unknown): EditorNode[] {
  return Array.isArray(value) ? (value as EditorNode[]) : [];
}

export function serverRows(blocks: readonly PageBlock[]): Map<string, Snap> {
  const map = new Map<string, Snap>();
  for (const block of blocks) {
    map.set(block.id, {
      id: block.id,
      parentBlockId: block.parentBlockId,
      sortKey: block.sortKey,
      type: block.type,
      props: storedProps(block.type, (normalize(block.props) as Record<string, unknown>) ?? {}),
      content: canonicalContent(block.type, block.content),
      version: block.version,
      loaded: true,
    });
  }
  return map;
}

export function rowsFromDocument(nodes: readonly EditorNode[], previous: ReadonlyMap<string, Snap>): Snap[] {
  const out: Snap[] = [];
  function walk(children: readonly EditorNode[], parent: string | null) {
    const keys = assignKeys(children, previous);
    children.forEach((node, index) => {
      const prev = previous.get(node.id);
      out.push({
        id: node.id,
        parentBlockId: parent,
        sortKey: keys[index] ?? sortKeyBetween(null, null),
        type: node.type,
        props: storedProps(node.type, (normalize(node.props) as Record<string, unknown>) ?? {}),
        content: canonicalContent(node.type, node.content),
        version: prev?.version ?? null,
        loaded: prev?.loaded ?? false,
      });
      walk(node.children ?? [], node.id);
    });
  }
  walk(nodes, null);
  return out;
}

export function baseline(rows: ReadonlyMap<string, Snap>) {
  return JSON.stringify([...rows.values()].filter((row) => row.loaded).map((row) => [row.id, row.version]).sort());
}

export function draftBlocks(rows: Snap[]): PageBlock[] {
  return rows.map((row) => ({ ...row, version: row.version ?? 0, updatedAt: "" }));
}

export function emptyUnsaved(row: Snap, rows: readonly Snap[]): boolean {
  if (row.loaded || row.type !== "paragraph" || rows.some((item) => item.parentBlockId === row.id)) {
    return false;
  }
  return row.content == null || row.content === "" || (Array.isArray(row.content) && row.content.length === 0);
}

export function userEdited(saved: Snap, row: Snap): boolean {
  return saved.parentBlockId !== row.parentBlockId
    || saved.sortKey !== row.sortKey
    || saved.type !== row.type
    || canon(saved.content) !== canon(row.content);
}

export function orderServer(blocks: readonly PageBlock[]): PageBlock[] {
  const childrenOf = siblingsOf(blocks);
  const out: PageBlock[] = [];
  function walk(parent: string | null) {
    for (const block of childrenOf(parent)) {
      out.push(block);
      walk(block.id);
    }
  }
  walk(null);
  return out;
}

function visibleProps(type: string, props: Record<string, unknown>) {
  // BlockNote materializes defaults on undo, even when older server rows omit them.
  const spec = schema.blockSchema[type as keyof typeof schema.blockSchema];
  const result = { ...props };
  for (const [name, property] of Object.entries(spec?.propSchema ?? {})) {
    if (result[name] === property.default) delete result[name];
  }
  return canon(result);
}

export function sameVisible(server: readonly PageBlock[], local: readonly Snap[]): boolean {
  const filtered = local.filter((row) => !emptyUnsaved(row, local));
  const ordered = orderServer(server);
  if (ordered.length !== filtered.length) {
    return false;
  }
  for (let index = 0; index < ordered.length; index += 1) {
    const left = ordered[index]!;
    const right = filtered[index]!;
    if (left.id !== right.id || left.parentBlockId !== right.parentBlockId || left.type !== right.type) {
      return false;
    }
    if (visibleProps(left.type, left.props) !== visibleProps(right.type, right.props)
      || canon(canonicalContent(left.type, left.content)) !== canon(right.content)) {
      return false;
    }
  }
  return true;
}

export function diffRows(current: readonly Snap[], previous: ReadonlyMap<string, Snap>): BlockChanges {
  const upserts: BlockChanges["upserts"] = [];
  const seen = new Set<string>();
  for (const row of current) {
    seen.add(row.id);
    const prev = previous.get(row.id);
    const changed = !prev || prev.parentBlockId !== row.parentBlockId || prev.sortKey !== row.sortKey || prev.type !== row.type || canon(prev.props) !== canon(row.props) || canon(prev.content) !== canon(row.content);
    if (!changed) {
      continue;
    }
    upserts.push({
      id: row.id,
      parentBlockId: row.parentBlockId,
      sortKey: row.sortKey,
      type: row.type,
      props: row.props,
      content: row.content === undefined ? null : row.content,
      baseVersion: prev?.version ?? null,
    });
  }
  const deletes: BlockChanges["deletes"] = [];
  for (const [id, prev] of previous) {
    if (prev.loaded && !seen.has(id) && prev.version !== null) {
      deletes.push({ id, baseVersion: prev.version });
    }
  }
  return { upserts, deletes };
}

export function recordBytes(props: unknown, content: unknown): number {
  return new TextEncoder().encode(JSON.stringify({ props, content })).length;
}

export function toInitial(blocks: readonly PageBlock[]): EditorNode[] {
  const childrenOf = siblingsOf(blocks);
  function contentOf(block: PageBlock): unknown {
    if (PLAIN_TYPES.has(block.type)) {
      return plainToString(block.content);
    }
    if (NONE_TYPES.has(block.type) || isFileBlockType(block.type)) {
      return undefined;
    }
    if (block.content == null && INLINE_TYPES.has(block.type)) {
      return [];
    }
    return block.content;
  }
  function walk(parent: string | null): EditorNode[] {
    return childrenOf(parent).map((block) => {
      const node: EditorNode = {
        id: block.id,
        type: block.type,
        props: block.props,
        children: walk(block.id),
      };
      const content = contentOf(block);
      if (content !== undefined) {
        node.content = content;
      }
      return node;
    });
  }
  return walk(null);
}

export function blockTreeHasDatabase(value: unknown, databaseId: string): boolean {
  if (!Array.isArray(value)) {
    return false;
  }
  for (const item of value) {
    if (!item || typeof item !== "object") {
      continue;
    }
    const block = item as { type?: string; props?: { databaseId?: unknown }; children?: unknown };
    if (block.type === "databaseBlock" && block.props?.databaseId === databaseId) {
      return true;
    }
    if (blockTreeHasDatabase(block.children, databaseId)) {
      return true;
    }
  }
  return false;
}
