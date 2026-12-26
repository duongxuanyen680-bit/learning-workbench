import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const AUDIT_HEADER = "ts\tphase\tdecision\twhy\tevidence\tresult";
const FORMULA_PREFIX_RE = /^[=+\-@]/;

export function validateAuditText(text, label) {
  const errors = [];
  if (text.includes("\r")) {
    errors.push(`${label}: contains CR (use LF line endings)`);
  }
  const normalized = text.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  const lines = normalized.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  if (lines.length === 0) {
    errors.push(`${label}: empty audit file`);
    return errors;
  }
  if (lines[0] !== AUDIT_HEADER) {
    errors.push(`${label}:1: header must be exactly "${AUDIT_HEADER}"`);
    return errors;
  }
  for (let idx = 1; idx < lines.length; idx += 1) {
    const line = lines[idx];
    if (line === "") {
      continue;
    }
    const cols = line.split("\t");
    if (cols.length !== 6) {
      errors.push(`${label}:${idx + 1}: expected 6 tab-separated columns, found ${cols.length}`);
      continue;
    }
    for (let col = 0; col < cols.length; col += 1) {
      if (FORMULA_PREFIX_RE.test(cols[col])) {
        errors.push(`${label}:${idx + 1}: column ${col + 1} starts with formula character "${cols[col][0]}"`);
      }
    }
  }
  return errors;
}

export function listAuditShards(root) {
  const auditDir = path.join(root, ".audit");
  if (!existsSync(auditDir)) {
    return [];
  }
  return readdirSync(auditDir)
    .filter((name) => name.endsWith(".tsv") && !name.endsWith(".local.tsv"))
    .sort()
    .map((name) => path.join(auditDir, name));
}

export function checkAuditTrail(root) {
  const errors = [];
  const mainFile = path.join(root, "decisions.tsv");
  if (existsSync(mainFile)) {
    errors.push(...validateAuditText(readFileSync(mainFile, "utf8"), "decisions.tsv"));
  }
  for (const shard of listAuditShards(root)) {
    const rel = path.relative(root, shard).replaceAll("\\", "/");
    errors.push(...validateAuditText(readFileSync(shard, "utf8"), rel));
  }
  return errors;
}

export function mergeAuditShards(root) {
  const errors = checkAuditTrail(root);
  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }
  const mainFile = path.join(root, "decisions.tsv");
  const seen = new Set();
  const rows = [];
  const readRows = (file) => {
    const lines = readFileSync(file, "utf8").split("\n");
    for (let idx = 1; idx < lines.length; idx += 1) {
      const line = lines[idx];
      if (!line || seen.has(line)) {
        continue;
      }
      seen.add(line);
      rows.push({ ts: line.split("\t")[0], order: rows.length, line });
    }
  };
  if (existsSync(mainFile)) {
    readRows(mainFile);
  }
  const shards = listAuditShards(root);
  for (const shard of shards) {
    readRows(shard);
  }
  rows.sort((left, right) => {
    if (left.ts !== right.ts) {
      return left.ts < right.ts ? -1 : 1;
    }
    return left.order - right.order;
  });
  mkdirSync(path.dirname(mainFile), { recursive: true });
  const output = `${AUDIT_HEADER}\n${rows.map((entry) => entry.line).join("\n")}${rows.length > 0 ? "\n" : ""}`;
  writeFileSync(mainFile, output, "utf8");
  return { mergedRows: rows.length, shardCount: shards.length };
}

function main() {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
  const args = process.argv.slice(2);
  if (args.includes("--check")) {
    const errors = checkAuditTrail(root);
    if (errors.length > 0) {
      console.error(errors.join("\n"));
      process.exit(1);
    }
    const shards = listAuditShards(root).length;
    console.log(`audit-trail ok (${shards} shard${shards === 1 ? "" : "s"})`);
    return;
  }
  if (args.includes("--merge")) {
    const result = mergeAuditShards(root);
    console.log(`audit-trail merged: ${result.shardCount} shards -> ${result.mergedRows} rows in decisions.tsv`);
    return;
  }
  console.error("Usage: node scripts/audit-trail.mjs --check | --merge");
  process.exit(2);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
