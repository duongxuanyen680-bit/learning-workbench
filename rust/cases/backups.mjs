// 用 TypeScript 实现生成 desktop/src/backups_cases.json，供 Rust 单元测试核对。用法：node rust/cases/backups.mjs
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { loadSource, root } from "../../scripts/repo.mjs";

const { BackupService } = await loadSource("apps/desktop/src/backup-service.ts");
const dir = await mkdtemp(path.join(tmpdir(), "workbench-backup-cases-"));
const file = path.join(dir, "backup-settings.json");
const service = new BackupService({ userDataDir: dir });

const last = { at: "2026-01-02T03:04:05.006Z", backupId: "20260102-030405-006-manual", targetDir: "/tmp/恢复" };
const stored = [
  "", "{", "null", "5", "[]", "{}",
  JSON.stringify({ root: "/备份/位置" }),
  JSON.stringify({ root: "relative" }),
  JSON.stringify({ root: 5, lastRestore: last }),
  JSON.stringify({ lastRestore: { ...last, extra: [1.5, "x"] }, root: "/a", unknown: true }),
  JSON.stringify({ root: "/a", lastRestore: { at: last.at, backupId: 1, targetDir: "/b" } }),
  JSON.stringify({ lastRestore: null }),
  JSON.stringify({ lastRestore: "x" }),
];

const cases = [];
for (const text of stored) {
  for (const [key, value] of [["root", "/新的 位置"], ["lastRestore", { ...last, targetDir: "/tmp/另一处" }]]) {
    await writeFile(file, text);
    const settings = await service.settings();
    await service.saveSettings({ [key]: value });
    cases.push({ stored: text, root: settings.root ?? null, last: JSON.stringify(settings.lastRestore ?? null), key, value, written: await readFile(file, "utf8") });
  }
}
await rm(dir, { recursive: true, force: true });
writeFileSync(path.join(root, "rust/desktop/src/backups_cases.json"), `${JSON.stringify(cases)}\n`);
