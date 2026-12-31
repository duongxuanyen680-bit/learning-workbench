// 视图设置：筛选、排序、视图类型，以及看板、画廊、日历各自依据的字段。
import type { ViewConfig } from "@workbench/domain";

/** 取出视图设置这几项，不带其他字段。 */
export function viewOf(source: ViewConfig): ViewConfig {
  const { filters, sorts, type, groupPropertyId, coverPropertyId, datePropertyId, filter } = source;
  return { filters, sorts, type, groupPropertyId, coverPropertyId, datePropertyId, filter };
}

/** 换掉给出的几项。值是 undefined 的项保持原样，null 表示清空。 */
export function withView<T extends ViewConfig>(base: T, patch: Partial<ViewConfig>): T {
  const given = Object.entries(patch).filter(([, value]) => value !== undefined);
  return { ...base, ...Object.fromEntries(given) };
}

/** 决定读到哪些行、按什么顺序的部分。两份设置的结果相同，就不用重新读取。 */
export function queryKeyOf(config: ViewConfig): string {
  return JSON.stringify({ filters: config.filters, sorts: config.sorts, filter: config.filter ?? null });
}
