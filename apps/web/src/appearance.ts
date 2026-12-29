import { createContext, useLayoutEffect, useState } from "react";

type Scheme = "light" | "dark";
export const SchemeContext = createContext<Scheme>("light");

export function useAppearance() {
  const [media] = useState(() => window.matchMedia("(prefers-color-scheme: dark)"));
  const [systemDark, setSystemDark] = useState(media.matches);
  const [override, setOverride] = useState<Scheme | null>(() => {
    try {
      const value = localStorage.getItem("workbench.appearance");
      return value === "dark" || value === "light" ? value : null;
    } catch {
      return null;
    }
  });
  const scheme = override ?? (systemDark ? "dark" : "light");

  useLayoutEffect(() => {
    const update = () => setSystemDark(media.matches);
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, [media]);

  useLayoutEffect(() => {
    document.documentElement.dataset.theme = scheme;
  }, [scheme]);

  function toggle() {
    const next = scheme === "dark" ? "light" : "dark";
    // 切回系统当前配色后恢复跟随系统。
    const preference = (next === "dark") === systemDark ? null : next;
    setOverride(preference);
    try {
      if (preference) localStorage.setItem("workbench.appearance", preference);
      else localStorage.removeItem("workbench.appearance");
    } catch {
      // 存储不可用时仍允许切换本次窗口配色。
    }
  }

  return { scheme, toggle };
}
