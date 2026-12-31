import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, extname, join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? join(import.meta.dirname, ".."));
const failures = [];
const forbiddenFiles = new Set([
  "AGENTS.md",
  "HANDOFF.md",
  "REGRESSIONS.md",
  "fix-workerd-hang-wip.diff",
  "GOAL.md",
  "PROGRESS.md",
  "TASK_POOL.md",
  "ARCHITECTURE_DECISIONS.md",
  "decisions.tsv",
  "scripts/audit-trail.mjs",
  "scripts/merge_audit.py",
]);
const forbiddenPrefixes = [".audit/", "handoff/", "plan/", "wip-scripts/", "qa/", "step8-shots/"];
const skippedDirs = new Set(["node_modules", "dist", "dist-pack", ".git"]);
const skippedFiles = new Set(["scripts/check-repo-hygiene.mjs", "test/unit/repo-hygiene.test.mjs"]);
const textExtensions = new Set([
  ".md", ".ts", ".tsx", ".js", ".mjs", ".cjs", ".json", ".yml", ".yaml",
  ".txt", ".py", ".sh", ".css", ".html", ".sql", ".tsv",
]);
const rules = [
  ["Slack archive", /slack\.com\/archives\//],
  ["Slack webhook", /hooks\.slack\.com\/services\//],
  ["Slack token", /xox[baprs]-/],
  ["GitHub token", /ghp_|gho_|github_pat_/],
  ["OpenAI API key", /sk-[A-Za-z0-9]{20,}/],
  ["Google API key", /AIza[0-9A-Za-z_-]{35}/],
  ["Private key", /BEGIN (RSA |EC |OPENSSH )?PRIVATE KEY/],
];

function* walk(prefix = "") {
  for (const entry of readdirSync(join(root, prefix), { withFileTypes: true })) {
    const file = prefix + entry.name;
    if (entry.isDirectory()) {
      if (!skippedDirs.has(entry.name)) yield* walk(file + "/");
    } else {
      yield file;
    }
  }
}

function listFiles() {
  if (!existsSync(join(root, ".git"))) return walk();
  const output = execFileSync("git", ["-C", root, "ls-files", "-z"], { encoding: "utf8" });
  return output.split("\0").filter(Boolean);
}

for (const file of listFiles()) {
  if (forbiddenFiles.has(file) || forbiddenPrefixes.some((prefix) => file.startsWith(prefix))) {
    failures.push(`${file}: forbidden internal file`);
  }
  if (skippedFiles.has(file) || basename(file) === "package-lock.json" || !textExtensions.has(extname(file).toLowerCase())) {
    continue;
  }
  const path = join(root, file);
  if (!existsSync(path) || !lstatSync(path).isFile()) continue;
  const bytes = readFileSync(path);
  if (bytes.includes(0)) continue;

  const lines = bytes.toString("utf8").split(/\r\n?|\n/);
  for (const [index, line] of lines.entries()) {
    for (const [name, pattern] of rules) {
      if (pattern.test(line)) failures.push(`${file}:${index + 1}: ${name}`);
    }
  }
}

if (failures.length > 0) {
  process.stderr.write(failures.join("\n") + "\n");
  process.exitCode = 1;
}
