import assert from "node:assert/strict";
import { test } from "node:test";
import { loadSource } from "../../scripts/repo.mjs";

const { compileFormula, evaluateFormula } = await loadSource("packages/domain/src/index.ts");

const cells = { n: 3, text: "甲乙", empty: null, broken: { error: "cycle" } };
const result = (source) => evaluateFormula(source, (id) => cells[id] ?? null, Date.UTC(2026, 0, 9));

test("只有表里的函数能用，对象自带的名字不算", () => {
  for (const name of ["constructor", "toString", "hasOwnProperty", "nope"]) {
    assert.throws(() => compileFormula(`${name}(1)`, () => null), name);
  }
});

test("没用到的分支不求值，用到的错误原样传出", () => {
  assert.equal(result('if(true, 1, prop("broken"))'), 1);
  assert.equal(result('or(true, prop("broken"))'), true);
  assert.equal(result('false && prop("broken")'), false);
  assert.deepEqual(result('concat("a", prop("broken"))'), { error: "cycle" });
  assert.deepEqual(result('empty(prop("broken"))'), { error: "cycle" });
});

test("空值大多得空，长度、是否为空和包含除外", () => {
  for (const source of ['abs(prop("empty"))', 'mod(2, prop("empty"))', 'upper(prop("empty"))', 'year(prop("empty"))', 'not(prop("empty"))']) {
    assert.equal(result(source), null, source);
  }
  assert.equal(result('length(prop("empty"))'), 0);
  assert.equal(result('empty(prop("empty"))'), true);
  assert.equal(result('contains(prop("empty"), "a")'), false);
});
