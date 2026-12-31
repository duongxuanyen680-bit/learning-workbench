import { accentLineHex, onAccentHex, parseAccent, type AccentHex } from "@workbench/domain";
import { useEffect, useState } from "react";
import { loadAccent, saveAccent } from "../api/settings";
import { latestWriter } from "../api/latest-write";

export const ACCENT_PRESETS: readonly { name: string; hex: AccentHex }[] = [
  { name: "墨黑", hex: "#000000" },
  { name: "朱红", hex: "#b42318" },
  { name: "靛蓝", hex: "#1d4e89" },
  { name: "松绿", hex: "#1b6b43" },
  { name: "绛紫", hex: "#6941a0" },
  { name: "海蓝", hex: "#0f6f86" },
  { name: "赭石", hex: "#9a3412" },
].map((item) => ({ name: item.name, hex: parseAccent(item.hex) }));

function readAccent(accent: string | null): AccentHex | null {
  try {
    return accent === null ? null : parseAccent(accent);
  } catch {
    return null;
  }
}

function paintAccent(accent: AccentHex | null): void {
  const root = document.documentElement;
  if (accent === null) {
    for (const name of ["--accent", "--on-accent", "--accent-ink"]) root.style.removeProperty(name);
    return;
  }
  const style = getComputedStyle(root);
  const page = style.getPropertyValue("--page");
  const ink = style.getPropertyValue("--ink");
  root.style.setProperty("--accent", accent);
  root.style.setProperty("--on-accent", onAccentHex(accent));
  root.style.setProperty("--accent-ink", accentLineHex(accent, page, ink));
}

export type Accent =
  | { phase: "loading" | "failed" }
  | { phase: "ready"; value: string | null; choose(hex: string | null): Promise<void> };

/** 读取重点色并画到页面上。scheme 变化时按新的底色重算。 */
export function useAccent(scheme: string): Accent {
  const [phase, setPhase] = useState<Accent["phase"]>("loading");
  const [value, setValue] = useState<string | null>(null);
  const [write, setWrite] = useState<((hex: string | null) => Promise<void>) | null>(null);

  useEffect(() => {
    let alive = true;
    loadAccent().then(
      (stored) => {
        if (alive) {
          setValue(stored);
          setWrite(() => latestWriter(stored, saveAccent, setValue));
          setPhase("ready");
        }
      },
      () => {
        if (alive) {
          setPhase("failed");
        }
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  useEffect(() => {
    if (phase === "ready") {
      paintAccent(readAccent(value));
    }
  }, [value, phase, scheme]);

  return phase === "ready" && write ? { phase, value, choose: write } : { phase: phase === "failed" ? "failed" : "loading" };
}
