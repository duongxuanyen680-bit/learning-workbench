import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";

const root = resolve(process.argv[2] ?? process.cwd());
const failures = [];

function readJson(path) {
  return JSON.parse(readFileSync(path, "utf8"));
}

function licenseText(license) {
  if (typeof license === "string") {
    return license.trim();
  }
  if (license && typeof license === "object" && !Array.isArray(license) && typeof license.type === "string") {
    return license.type.trim();
  }
  if (Array.isArray(license)) {
    return license.map((item) => licenseText(item)).filter(Boolean).join(" AND ");
  }
  return "";
}

function nameFromKey(key) {
  const marker = "node_modules/";
  const nested = key.lastIndexOf(marker);
  return nested >= 0 ? key.slice(nested + marker.length) : key;
}

function tokensOf(license) {
  return license
    .split(/\s+(?:OR|AND|WITH)\s+|\//i)
    .map((part) => part.replace(/[()]/g, "").trim())
    .filter(Boolean);
}

function hasId(text, id) {
  return new RegExp(`(^|[^a-z])${id}([^a-z]|$)`).test(text);
}

function tokenClass(token) {
  const text = token.toLowerCase();
  if (hasId(text, "lgpl") || text.includes("lesser general public") || text.includes("library general public")) {
    return "notice";
  }
  if (hasId(text, "mpl") || text.includes("mozilla public")) {
    return "notice";
  }
  if (hasId(text, "agpl") || text.includes("affero")) {
    return "fail";
  }
  if (hasId(text, "sspl") || text.includes("server side public")) {
    return "fail";
  }
  if (hasId(text, "gpl") || text.includes("general public license")) {
    return "fail";
  }
  return "ok";
}

const lockPath = join(root, "package-lock.json");
if (!existsSync(lockPath)) {
  process.stderr.write("missing package-lock.json\n");
  process.exit(1);
}

const lock = readJson(lockPath);
const packages = lock.packages;
if (!packages || typeof packages !== "object") {
  process.stderr.write("package-lock.json has no packages\n");
  process.exit(1);
}

function review(name, version, license) {
  const label = `${name}@${version}`;
  if (name.startsWith("@blocknote/xl-")) {
    failures.push(`forbidden package name ${label}`);
    return;
  }
  if (!license) {
    failures.push(`missing license in ${label}`);
    return;
  }
  const classes = tokensOf(license).map(tokenClass);
  if (classes.includes("fail")) {
    failures.push(`forbidden license ${license} in ${label}`);
    return;
  }
  if (classes.includes("notice")) {
    process.stdout.write(`notice ${license} ${label}\n`);
  }
}

for (const key of Object.keys(packages)) {
  const packagePath = key === "" ? join(root, "package.json") : join(root, key, "package.json");
  const lockEntry = packages[key] ?? {};
  const version = String(lockEntry.version ?? "unknown");
  if (!existsSync(packagePath)) {
    if (lockEntry.optional === true) {
      review(nameFromKey(key), version, licenseText(lockEntry.license));
      continue;
    }
    failures.push(`missing package.json for ${key || "(root)"}`);
    continue;
  }
  const manifest = readJson(packagePath);
  const name = typeof manifest.name === "string" ? manifest.name : nameFromKey(key);
  review(
    name,
    typeof manifest.version === "string" ? manifest.version : version,
    licenseText(manifest.license),
  );
}

// Rust 依赖按同一套规则查。source 为空的是本仓库自己的包。
const rustDir = join(root, "rust");
if (existsSync(join(rustDir, "Cargo.lock"))) {
  const output = execFileSync("cargo", ["metadata", "--format-version", "1", "--locked"], {
    cwd: rustDir,
    encoding: "utf8",
    maxBuffer: 128 * 1024 * 1024,
  });
  for (const pkg of JSON.parse(output).packages) {
    if (pkg.source !== null) review(pkg.name, pkg.version, licenseText(pkg.license));
  }
}

if (failures.length > 0) {
  for (const failure of failures) {
    process.stderr.write(`${failure}\n`);
  }
  process.exit(1);
}
