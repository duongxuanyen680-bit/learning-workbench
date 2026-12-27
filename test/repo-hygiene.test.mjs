import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test } from "node:test";

const root = resolve(import.meta.dirname, "..");
const script = join(root, "scripts", "check-repo-hygiene.mjs");

function run(...args) {
  const result = spawnSync(process.execPath, [script, ...args], { cwd: import.meta.dirname, encoding: "utf8" });
  if (result.error) throw result.error;
  return result;
}

function fixture(t, files) {
  const dir = mkdtempSync(join(tmpdir(), "workbench-repo-hygiene-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  for (const [file, content] of Object.entries(files)) {
    const path = join(dir, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content);
  }
  return dir;
}

test("仓库卫生检查默认检查真实仓库根目录", () => {
  const { status, stderr } = run();
  assert.equal(status, 0, stderr);
});

test("仓库卫生检查一次报告全部内部工作文件", (t) => {
  const files = ["AGENTS.md", ".audit/run.tsv", "plan/spec.md", "GOAL.md", "decisions.tsv"];
  const dir = fixture(t, Object.fromEntries(files.map((file) => [file, ""])));
  const { status, stderr } = run(dir);
  assert.equal(status, 1);
  for (const file of files) assert.ok(stderr.includes(file), stderr);
});

test("仓库卫生检查报告 Slack 链接和私钥所在行，不回显正文", (t) => {
  const archive = "https://example.slack.com/archives/C0123456789";
  const header = ["-----BEGIN", "RSA", "PRIVATE KEY-----"].join(" ");
  const dir = fixture(t, {
    "docs/notes.md": `Notes\r\n${archive}\r\n`,
    "src/key.ts": `const key = "${header}";\n`,
  });
  const { status, stderr } = run(dir);
  assert.equal(status, 1);
  assert.deepEqual(stderr.trim().split("\n").sort(), [
    "docs/notes.md:2: Slack archive",
    "src/key.ts:1: Private key",
  ]);
});

test("仓库卫生检查报告 Slack webhook 所在行，不回显地址", (t) => {
  const webhook = ["https://hooks.slack.com", "services", "T00000000", "B00000000", "X".repeat(24)].join("/");
  const dir = fixture(t, { "docs/notes.md": "Notes\n" + webhook + "\n" });
  const { status, stderr } = run(dir);
  assert.equal(status, 1);
  assert.equal(stderr.trim(), "docs/notes.md:2: Slack webhook");
});

test("仓库卫生检查允许普通源码", (t) => {
  const dir = fixture(t, {
    "src/index.ts": "export const value = 42;\n",
    "src/style.css": "body { margin: 0; }\n",
  });
  const { status, stderr } = run(dir);
  assert.equal(status, 0, stderr);
});
