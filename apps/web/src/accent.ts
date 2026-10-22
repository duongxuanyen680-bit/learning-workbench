import { accentLineHex, onAccentHex, parseAccent, type AccentHex } from "@workbench/domain";

export const ACCENT_PRESETS: readonly { name: string; hex: AccentHex }[] = [
  { name: "墨黑", hex: "#000000" },
  { name: "朱红", hex: "#b42318" },
  { name: "靛蓝", hex: "#1d4e89" },
  { name: "松绿", hex: "#1b6b43" },
  { name: "绛紫", hex: "#6941a0" },
  { name: "海蓝", hex: "#0f6f86" },
  { name: "赭石", hex: "#9a3412" },
].map((item) => ({ name: item.name, hex: parseAccent(item.hex) }));

export function paintAccent(accent: string | null): void {
  const root = document.documentElement;
  if (accent === null) {
    root.style.removeProperty("--accent");
    root.style.removeProperty("--on-accent");
    root.style.removeProperty("--accent-ink");
    return;
  }
  let parsed: AccentHex;
  try {
    parsed = parseAccent(accent);
  } catch {
    root.style.removeProperty("--accent");
    root.style.removeProperty("--on-accent");
    root.style.removeProperty("--accent-ink");
    return;
  }
  const style = getComputedStyle(root);
  const page = style.getPropertyValue("--page");
  const ink = style.getPropertyValue("--ink");
  root.style.setProperty("--accent", parsed);
  root.style.setProperty("--on-accent", onAccentHex(parsed));
  root.style.setProperty("--accent-ink", accentLineHex(parsed, page, ink));
}
