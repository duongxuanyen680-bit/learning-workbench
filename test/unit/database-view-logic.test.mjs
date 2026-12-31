import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSource } from "../../scripts/repo.mjs";

const { monthCells, shiftMonth, shortDateLabel } = await loadSource("apps/web/src/database/month.ts");
const { advancedPatch, blankDraft, draftFromDetail, filterChips, leafAt, packFilter } = await loadSource("apps/web/src/database/filter-draft.ts");

const properties = [
  { id: "name", name: "名称", type: "text", options: [] },
  { id: "score", name: "分数", type: "number", options: [] },
  { id: "done", name: "完成", type: "checkbox", options: [] },
];
const detailOf = (view) => ({ properties, filters: [], filter: null, sorts: [], ...view });
const contains = (value) => ({ propertyId: "name", operator: "contains", value });

test("月历从周一开始补满整周，只有本月的日子算在内", () => {
  // 2024-02 是闰月，1 日是周四，29 日也是周四。
  const cells = monthCells(2024, 2);
  assert.equal(cells.length, 35);
  assert.deepEqual(cells[0], { key: "2024-01-29", inMonth: false });
  assert.deepEqual(cells.at(-1), { key: "2024-03-03", inMonth: false });
  const inMonth = cells.filter((cell) => cell.inMonth);
  assert.deepEqual([inMonth[0].key, inMonth.at(-1).key, inMonth.length], ["2024-02-01", "2024-02-29", 29]);
});

test("月历在正好四周和需要六周的月份都不多不少", () => {
  // 2027-02 从周一开始，正好 28 天；2026-08 从周六开始，要占六周。
  assert.equal(monthCells(2027, 2).length, 28);
  assert.ok(monthCells(2027, 2).every((cell) => cell.inMonth));
  assert.equal(monthCells(2026, 8).length, 42);
});

test("翻月跨年，日期短写去掉前导零", () => {
  assert.deepEqual(shiftMonth(2026, 1, -1), { year: 2025, month: 12 });
  assert.deepEqual(shiftMonth(2026, 12, 1), { year: 2027, month: 1 });
  assert.equal(shortDateLabel("2026-03-05"), "3月5日");
  assert.equal(shortDateLabel(null), "未定");
});

test("没填完整的条件不能保存", () => {
  const detail = detailOf({});
  assert.equal(packFilter(detail, { propertyId: "name", operator: "contains", text: "", bool: false }), null);
  assert.equal(packFilter(detail, { propertyId: "score", operator: "gt", text: "abc", bool: false }), null);
  assert.equal(packFilter(detail, { propertyId: "gone", operator: "contains", text: "a", bool: false }), null);
  assert.deepEqual(packFilter(detail, { propertyId: "score", operator: "gt", text: "60", bool: false }), { propertyId: "score", operator: "gt", value: 60 });
  assert.deepEqual(packFilter(detail, { propertyId: "name", operator: "is_empty", text: "留着的字", bool: true }), { propertyId: "name", operator: "is_empty" });
  assert.equal(blankDraft(properties[0]).propertyId, "name");
});

test("只有一层并且全部满足的条件存成平铺列表，其他存成条件树", () => {
  const flat = detailOf({ filters: [contains("a"), contains("b")] });
  assert.deepEqual(advancedPatch(flat, draftFromDetail(flat)), { filters: flat.filters, filter: null });

  const tree = { op: "or", items: [contains("a"), { op: "and", items: [contains("b")] }] };
  const nested = detailOf({ filter: tree });
  assert.deepEqual(advancedPatch(nested, draftFromDetail(nested)), { filter: tree, filters: [] }, "打开再保存不能改变条件树");
});

test("清空高级筛选只动正在用的那一种存法", () => {
  assert.deepEqual(advancedPatch(detailOf({ filter: { op: "or", items: [contains("a")] } }), null), { filter: null });
  assert.deepEqual(advancedPatch(detailOf({ filters: [contains("a")] }), null), { filters: [] });
  assert.deepEqual(advancedPatch(detailOf({}), null), {});
});

test("条件标签的序号对应条件树里的位置，分组不能当单条修改", () => {
  const detail = detailOf({ filter: { op: "and", items: [{ op: "or", items: [contains("a")] }, contains("b")] } });
  assert.deepEqual(filterChips(detail), [
    { kind: "group", key: "0" },
    { kind: "leaf", index: 1, filter: contains("b") },
  ]);
  assert.deepEqual(leafAt(detail, 1), contains("b"));
  assert.equal(leafAt(detail, 0), undefined);
});
