import { readFileSync } from "node:fs";

const css = readFileSync(new URL("../apps/web/src/shell.css", import.meta.url), "utf8");
const NAMES = [
  "subject-brown",
  "subject-red",
  "subject-orange",
  "subject-yellow",
  "subject-green",
  "subject-blue",
  "subject-gray",
  "overdue",
];

function block(source, start) {
  const open = source.indexOf("{", start);
  let depth = 0;
  for (let index = open; index < source.length; index += 1) {
    const char = source[index];
    if (char === "{") {
      depth += 1;
    } else if (char === "}") {
      depth -= 1;
      if (depth === 0) {
        return source.slice(open + 1, index);
      }
    }
  }
  throw new Error("unclosed block");
}

function vars(text) {
  const map = new Map();
  for (const match of text.matchAll(/--([a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    map.set(match[1], match[2].trim());
  }
  return map;
}

function resolve(map, name, seen = new Set()) {
  const raw = map.get(name);
  if (raw === undefined) {
    throw new Error(`missing --${name}`);
  }
  const ref = raw.match(/^var\(--([a-z0-9-]+)\)$/);
  if (!ref) {
    if (!/^#[0-9a-f]{6}$/i.test(raw)) {
      throw new Error(`--${name} is not a hex`);
    }
    return raw.toLowerCase();
  }
  if (seen.has(name)) {
    throw new Error(`cycle --${name}`);
  }
  seen.add(name);
  return resolve(map, ref[1], seen);
}

function channel(hex, offset) {
  return Number.parseInt(hex.slice(offset, offset + 2), 16);
}

function linear(value) {
  const unit = value / 255;
  return unit <= 0.04045 ? unit / 12.92 : ((unit + 0.055) / 1.055) ** 2.4;
}

function luminance(hex) {
  return 0.2126 * linear(channel(hex, 1)) + 0.7152 * linear(channel(hex, 3)) + 0.0722 * linear(channel(hex, 5));
}

function contrast(left, right) {
  const lighter = Math.max(luminance(left), luminance(right));
  const darker = Math.min(luminance(left), luminance(right));
  return (lighter + 0.05) / (darker + 0.05);
}

function check(label, map) {
  const page = resolve(map, "page");
  if (resolve(map, "subject-gray") !== resolve(map, "muted")) {
    throw new Error(`${label} gray is not muted`);
  }
  for (const name of NAMES) {
    const ratio = contrast(resolve(map, name), page);
    if (ratio < 4.5) {
      throw new Error(`${label} ${name} ${ratio.toFixed(2)} is under 4.5`);
    }
  }
}

const light = vars(block(css, css.indexOf(":root")));
const darkAt = css.indexOf(':root[data-theme="dark"]');
if (darkAt < 0) throw new Error("missing dark theme");
const dark = vars(block(css, darkAt));
check("light", light);
check("dark", dark);

function rule(selector) {
  const match = css.match(new RegExp(`${selector}\\s*\\{([^}]*)\\}`));
  if (!match || match[1] === undefined) {
    throw new Error(`missing ${selector}`);
  }
  return match[1];
}

const gray = rule("\\.subject-gray");
const bare = rule("\\.subject-default");
if (!gray.includes("var(--subject-gray)")) {
  throw new Error("gray swatch has no fill");
}
if (!/background:\s*transparent/.test(bare)) {
  throw new Error("default swatch is filled");
}
if (bare.includes("--subject-gray")) {
  throw new Error("default swatch uses gray");
}

console.log("subject contrast ok");
