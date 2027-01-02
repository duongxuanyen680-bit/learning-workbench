// 用 TypeScript 实现生成 desktop/src/window_state_cases.json，供 Rust 单元测试核对。用法：node rust/cases/window-state.mjs
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadSource, root } from "../../scripts/repo.mjs";

const { readWindowState, sanitizeWindowBounds, writeWindowState } = await loadSource("apps/desktop/src/window-state.ts");

let seed = 9;
const random = (limit) => (seed = (seed * 1103515245 + 12345) % 2147483648) % limit;
const pick = (list) => list[random(list.length)];
const many = (count, make) => Array.from({ length: count }, make);

const size = () => pick([399.4, 399.5, 400, 320, 319, 800.5, 1280, 2400, 5000, random(3000)]);
const place = () => pick([-2000, -40.5, -41, 0, 80.5, 1919, 4000, random(2500) - 300]);

const texts = [
  "", "{", "null", "[]", "5", '{"width":"1280","height":800}', '{"width":1280}', '{"width":1e999,"height":800}',
  '{"width":1280,"height":800,"x":5}', '{"width":1280,"height":800,"maximized":1,"x":1.5,"y":-1.5,"extra":true}',
  ...many(30, () => JSON.stringify({
    width: size(), height: size(), x: pick([place(), undefined, null]), y: pick([place(), undefined]), maximized: pick([true, false, "true", undefined]),
  })),
];

const dir = await mkdtemp(path.join(tmpdir(), "workbench-window-cases-"));
const file = path.join(dir, "window-state.json");
const files = [];
for (const stored of texts) {
  await writeFile(file, stored);
  const state = await readWindowState(dir);
  if (state) await writeWindowState(dir, state);
  files.push({ stored, read: state ? await readFile(file, "utf8") : "null" });
}
await rm(dir, { recursive: true, force: true });

const area = () => ({ x: pick([0, 1920, -1280]), y: pick([0, 25, -1024]), width: pick([300, 1280, 1920]), height: pick([200, 984, 1040]) });
const bounds = many(250, () => {
  const state = pick([null, undefined]) === null && random(10) === 0 ? null : {
    width: 400 + random(2600), height: 320 + random(1500), maximized: !random(3),
    ...(random(5) ? { x: place() | 0, y: place() | 0 } : {}),
  };
  const areas = many(random(4), area);
  return { state, areas, result: sanitizeWindowBounds(state, areas) };
});

// 生成器的低位几乎不变，上面的 bounds 因此一块屏幕都没有。这一组用高位，排在后面，不改动已有两组。
const high = (limit) => Math.floor((seed = (seed * 1103515245 + 12345) % 2147483648) / 65536) % limit;
const any = (list) => list[high(list.length)];
const screen = () => ({ x: any([0, 1920, -1280]), y: any([0, 25, -1024]), width: any([300, 1280, 1920, 2560]), height: any([200, 984, 1040, 1440]) });
const spot = () => any([-2000, -41, 0, 80, 1919, 4000, high(4000) - 1300]);
const screens = many(250, () => {
  const state = high(10) === 0 ? null : {
    width: 400 + high(2600), height: 320 + high(1500), maximized: !high(3),
    ...(high(5) ? { x: spot(), y: any([-1024, -40, -41, 0, 25, 500, 944, 1000, high(2000) - 500]) } : {}),
  };
  const areas = many(1 + high(3), screen);
  return { state, areas, result: sanitizeWindowBounds(state, areas) };
});

writeFileSync(path.join(root, "rust/desktop/src/window_state_cases.json"), `${JSON.stringify({ files, bounds, screens })}\n`);
