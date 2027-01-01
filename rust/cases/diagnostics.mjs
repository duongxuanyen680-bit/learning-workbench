// 用 TypeScript 实现生成 desktop/src/diagnostics_cases.json，供 Rust 单元测试核对。用法：node rust/cases/diagnostics.mjs
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadSource, root } from "../../scripts/repo.mjs";

const { readRecentRecoveryLog } = await loadSource("apps/desktop/src/recovery-log.ts");

let seed = 5;
const random = (limit) => (seed = (seed * 1103515245 + 12345) % 2147483648) % limit;
const pick = (list) => list[random(list.length)];
const many = (count, make) => Array.from({ length: count }, make);

const at = () => pick(["2026-01-02T03:04:05.006Z", "2026-01-02T03:04:05Z", "2026-01-02 03:04:05.006Z", "昨天", 5, undefined, "2026-13-99T99:99:99.999Z"]);
const entry = () => ({
  extra: pick([undefined, "C:\\用户\\私人"]),
  at: pick([at(), "2026-01-02T03:04:05.006Z"]),
  version: pick(["0.1.0", "1.22.333", "1.2", "1.2.3-beta", "v1.2.3", 1, undefined]),
  operationId: pick(["01234567-89ab-cdef-0123-456789abcdef", "01234567-89AB-CDEF-0123-456789ABCDEF", "0123456789abcdef", "", 7, undefined]),
  phase: pick(["inspect", "write-settings", "window-state", "kaoyan-config", "restore", "backup", "unknown", "", undefined]),
  status: pick(["failed", "scheduled", "recovered", "done", undefined]),
  code: pick(["ENOSPC", "EDQUOT", "UNKNOWN", "WRITE_FAILED", "ERR_SQLITE_ERROR", "user@example.com", "", 0, 3, true, false, null, undefined]),
});
const junk = () => pick(["", "不是 JSON", "null", "5", "[]", "{", '{"phase":"open"}', " "]);

const logs = [
  "", "\n\n", "只有自由文本\n",
  ...many(40, () => many(1 + random(6), () => (random(5) ? JSON.stringify(entry()) : junk())).join(pick(["\n", "\r\n"])) + pick(["", "\n"])),
];

const cases = [];
const dir = await mkdtemp(path.join(tmpdir(), "workbench-log-cases-"));
for (const log of logs) {
  await writeFile(path.join(dir, "workbench-recovery.log"), log);
  const { lines } = await readRecentRecoveryLog(dir, 1000);
  const masked = lines.map((line) => {
    const id = JSON.parse(line).operationId;
    return log.includes(id) ? line : line.replace(id, "<new>");
  });
  cases.push({ log, lines: masked });
}
await rm(dir, { recursive: true, force: true });
writeFileSync(path.join(root, "rust/desktop/src/diagnostics_cases.json"), `${JSON.stringify(cases)}\n`);
