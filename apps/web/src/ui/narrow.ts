// 窄屏的分界，和样式里的 560px 是同一个值。
import { useEffect, useState } from "react";

const QUERY = "(max-width: 560px)";

export function isNarrow(): boolean {
  return window.matchMedia(QUERY).matches;
}

export function useNarrow(): boolean {
  const [narrow, setNarrow] = useState(isNarrow);
  useEffect(() => {
    const media = window.matchMedia(QUERY);
    const onChange = () => setNarrow(media.matches);
    onChange();
    media.addEventListener("change", onChange);
    window.addEventListener("resize", onChange);
    return () => {
      media.removeEventListener("change", onChange);
      window.removeEventListener("resize", onChange);
    };
  }, []);
  return narrow;
}
