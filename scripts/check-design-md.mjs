// Every literal value in DESIGN.md's YAML front matter must appear in shell.css,
// or be listed in SAMPLED (taken from ref/notion-ref.png by pixel sampling).
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SAMPLED = new Set([]);
const md = readFileSync(path.join(root, "DESIGN.md"), "utf8");
const css = readFileSync(path.join(root, "apps/web/src/shell.css"), "utf8").toLowerCase();
const editorCss = readFileSync(path.join(root, "apps/web/src/editor.css"), "utf8").toLowerCase();
const m = md.match(/^---\n([\s\S]*?)\n---\n/);
if (!m) throw new Error("DESIGN.md: missing YAML front matter");
const yaml = m[1].replace(/#\s.*$/gm, "").replace(/^description:.*$/m, "");
const values = new Set(
  (yaml.match(/#[0-9a-f]{6}\b|rgba\([^)]*\)|-?\d*\.?\d+(?:px|em)\b/gi) ?? []).map((v) => v.toLowerCase()),
);
const missing = [...values].filter((v) => !SAMPLED.has(v) && !css.includes(v));
for (const name of ["Overview", "Colors", "Typography", "Layout", "Elevation & Depth", "Shapes", "Components", "Do's and Don'ts"]) {
  if (!md.includes(`\n## ${name}\n`)) missing.push(`section: ${name}`);
}

const violations = [];
if (/transition:\s*all\b/.test(css)) violations.push("shell.css uses transition: all");
if (/transition:\s*all\b/.test(editorCss)) violations.push("editor.css uses transition: all");
for (const line of css.split(/\r?\n/)) {
  if (line.includes("0 18px 40px rgba(") && !line.trimStart().startsWith("--shadow-float:")) {
    violations.push(`shell.css hardcodes float shadow outside --shadow-float: ${line.trim()}`);
  }
}
if (editorCss.includes("0 18px 40px rgba(")) {
  violations.push("editor.css hardcodes float shadow instead of var(--shadow-float)");
}

function walkWeb(dir, out = []) {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      walkWeb(full, out);
    } else if (/\.(?:css|ts|tsx)$/.test(entry)) {
      out.push(full);
    }
  }
  return out;
}

for (const file of walkWeb(path.join(root, "apps/web/src"))) {
  if (readFileSync(file, "utf8").includes("var(--tone-")) {
    violations.push(`${path.relative(root, file)} references deprecated var(--tone-)`);
  }
}

if (missing.length) {
  console.error("DESIGN.md values not found in shell.css:", missing);
  process.exit(1);
}
if (violations.length) {
  console.error("CSS/token violations:", violations);
  process.exit(1);
}
console.log(`DESIGN.md ok: ${values.size} values checked`);
