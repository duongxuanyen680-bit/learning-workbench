// 用 TypeScript 实现生成 desktop/src/data_dir_cases.json，供 Rust 单元测试核对。用法：node rust/cases/data-dir.mjs
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadSource, root } from "../../scripts/repo.mjs";

const { inspectDataDir, writeDataDir } = await loadSource("apps/desktop/src/data-dir.ts");
const dir = await mkdtemp(path.join(tmpdir(), "workbench-pointer-cases-"));
const file = path.join(dir, "desktop-settings.json");

const written = [];
for (const dataDir of ["/home/a/学习资料", "C:\\Users\\张 三\\Documents\\工作台", '/tmp/带"引号"', "/tmp/换行\n和制表\t", "/tmp/表情😀\u2028"]) {
  await writeDataDir(dir, dataDir);
  written.push({ dataDir, text: await readFile(file, "utf8") });
}

const inspected = [];
for (const text of [
  "", "{", "null", "5", '"dataDir"', "[]", "{}", '{"dataDir":null}', '{"dataDir":5}', '{"dataDir":""}', '{"dataDir":" \\u3000 "}',
  '{"dataDir":"relative/dir"}', '\ufeff{"dataDir":"/nonexistent-workbench"}', '{"dataDir":"/nonexistent-workbench/a/../b/"}',
  '{"dataDir":"/nonexistent-workbench","dataDir":"/nonexistent-workbench/last","extra":1}', '{"dataDir":"/dev/null"}', '{"dataDir":"/dev/null/x"}',
]) {
  await writeFile(file, text);
  const { status, configuredPath, message } = await inspectDataDir(dir);
  inspected.push({ text, status, configuredPath, message });
}
await rm(dir, { recursive: true, force: true });
writeFileSync(path.join(root, "rust/desktop/src/data_dir_cases.json"), `${JSON.stringify({ written, inspected })}\n`);
