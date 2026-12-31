// Every literal value in DESIGN.md's YAML front matter must appear in the web styles,
// or be listed in SAMPLED (taken from ref/notion-ref.png by pixel sampling).
import { readFileSync } from "node:fs";
import { webStyles } from "./repo.mjs";

const SAMPLED = new Set([]);
const md = readFileSync(new URL("../DESIGN.md", import.meta.url), "utf8");
const css = webStyles().toLowerCase();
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
if (missing.length) {
  console.error("DESIGN.md values not found in apps/web/src:", missing);
  process.exit(1);
}
console.log(`DESIGN.md ok: ${values.size} values checked`);
