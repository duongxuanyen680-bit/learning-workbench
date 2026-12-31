import { ValidationError } from "./errors";

declare const accentBrand: unique symbol;

export type AccentHex = string & { readonly [accentBrand]: true };

const ACCENT_PATTERN = /^#[0-9a-f]{6}$/;

export function parseAccent(value: unknown): AccentHex {
  if (typeof value !== "string" || !ACCENT_PATTERN.test(value)) {
    throw new ValidationError("Accent must be #rrggbb");
  }
  return value as AccentHex;
}

export type AccentPreference = {
  accent: AccentHex | null;
};

type Rgb = { r: number; g: number; b: number };

const BLACK: Rgb = { r: 0, g: 0, b: 0 };
const WHITE: Rgb = { r: 255, g: 255, b: 255 };
const MIN_LINE_CONTRAST = 3;

function parseHexColor(value: string): Rgb | null {
  const hex = value.trim();
  if (!/^#[0-9a-fA-F]{6}$/.test(hex)) {
    return null;
  }
  const n = Number.parseInt(hex.slice(1), 16);
  return { r: (n >> 16) & 255, g: (n >> 8) & 255, b: n & 255 };
}

function linearChannel(channel: number): number {
  const s = channel / 255;
  return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
}

function relativeLuminance(color: Rgb): number {
  return 0.2126 * linearChannel(color.r) + 0.7152 * linearChannel(color.g) + 0.0722 * linearChannel(color.b);
}

function contrastRatio(a: Rgb, b: Rgb): number {
  const left = relativeLuminance(a);
  const right = relativeLuminance(b);
  const lighter = Math.max(left, right);
  const darker = Math.min(left, right);
  return (lighter + 0.05) / (darker + 0.05);
}

export function onAccentHex(accent: AccentHex): "#000000" | "#ffffff" {
  const rgb = parseHexColor(accent);
  if (!rgb) {
    return "#000000";
  }
  return contrastRatio(rgb, BLACK) >= contrastRatio(rgb, WHITE) ? "#000000" : "#ffffff";
}

export function accentLineHex(accent: AccentHex, pageHex: string, inkHex: string): string {
  const accentRgb = parseHexColor(accent);
  const pageRgb = parseHexColor(pageHex);
  const inkRgb = parseHexColor(inkHex);
  const ink = inkHex.trim();
  if (!accentRgb || !pageRgb || !inkRgb) {
    return ink;
  }
  if (contrastRatio(accentRgb, pageRgb) >= MIN_LINE_CONTRAST) {
    return accent;
  }
  return ink;
}
