// 读取台账模型，并在窗口重新获得焦点时刷新。
import { fetchKaoyanModel, refreshKaoyanModelIfChanged, type KaoyanLoad } from "../api/kaoyan";
import type { KaoyanModel } from "../api/kaoyan-model";
import { useState, useRef, useCallback, useEffect } from "react";
import { desktopBridge } from "../platform/desktop";

// ---------- 数据加载与窗口聚焦时的静默刷新 ----------

export type KaoyanData = {
  load: KaoyanLoad | null;
  refreshNotice: string | null;
  refreshing: boolean;
  /** force 会让后端重新构建看板，失败时保留眼前的数据。 */
  reload: (force?: boolean) => Promise<void>;
  /** 写回成功后直接用响应里的完整 model 替换当前视图数据。 */
  applyModel: (model: KaoyanModel) => void;
};

const FOCUS_REFRESH_COOLDOWN_MS = 3_000;

/** view 是当前考研页面的标识，离开考研页面时为 null。数据放在外壳里，切换几个考研页面时不闪空白。 */
export function useKaoyanData(view: string | null): KaoyanData {
  const [load, setLoad] = useState<KaoyanLoad | null>(null);
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const loadRef = useRef<KaoyanLoad | null>(null);
  const generation = useRef(0);
  const lastFetchedAt = useRef<number>(0);
  loadRef.current = load;

  const reload = useCallback(async (force = false) => {
    const sequence = ++generation.current;
    setRefreshing(true);
    const nextLoad = await fetchKaoyanModel(force);
    if (sequence !== generation.current) return;
    lastFetchedAt.current = Date.now();
    setRefreshing(false);
    if (force && loadRef.current?.kind === "ready" && (nextLoad.kind === "error" || nextLoad.kind === "python-missing")) {
      setRefreshNotice("刷新失败，仍显示上一次的数据：" + nextLoad.message);
      return;
    }
    setLoad(nextLoad);
    setRefreshNotice(null);
  }, []);

  useEffect(() => {
    if (view === null) {
      // 设置页可能改掉配置或核验状态，回来时重新读。
      setLoad(null);
      setRefreshNotice(null);
      setRefreshing(false);
      return;
    }
    void reload();
    const unsubscribe = desktopBridge()?.onSetupChange((result) => {
      if (result.kaoyan === "connected") void reload();
    });
    return () => {
      unsubscribe?.();
      generation.current++;
    };
  }, [reload, view]);

  useEffect(() => {
    let busy = false;
    const onFocus = () => {
      const current = loadRef.current;
      if (busy || current?.kind !== "ready") return;
      if (Date.now() - lastFetchedAt.current < FOCUS_REFRESH_COOLDOWN_MS) return;
      busy = true;
      lastFetchedAt.current = Date.now();
      const sequence = ++generation.current;
      setRefreshing(false);
      refreshKaoyanModelIfChanged(current.model).then(
        (next) => {
          busy = false;
          if (sequence !== generation.current) return;
          if (next.kind === "unchanged") {
            setRefreshNotice(null);
          } else if (next.kind === "ready") {
            setLoad(next);
            setRefreshNotice(null);
          } else {
            setRefreshNotice("刷新失败，仍显示上一次的数据" + (next.kind === "error" ? "：" + next.message : ""));
          }
        },
        () => {
          busy = false;
          if (sequence !== generation.current) return;
          setRefreshNotice("刷新失败，仍显示上一次的数据");
        },
      );
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const applyModel = useCallback((model: KaoyanModel) => {
    const current = loadRef.current;
    if (current?.kind !== "ready" || current.model.binding.id !== model.binding.id) return;
    // 写回响应包含最新完整数据，较早启动的刷新不能覆盖它。
    generation.current++;
    lastFetchedAt.current = Date.now();
    setRefreshing(false);
    setLoad({ kind: "ready", model });
    setRefreshNotice(null);
  }, []);

  return { load, refreshNotice, refreshing, reload, applyModel };
}
