// 写回考研台账的共用过程：抽屉里的评分和技能页的表单都用它提交、显示结果。
import { useRef, useState } from "react";
import { lockKaoyanModel, type postKaoyanAction } from "../api/kaoyan";
import type { KaoyanModel } from "../api/kaoyan-model";
import { Icon } from "../ui/icon";

export type WriteState = { kind: "idle" } | { kind: "busy" } | { kind: "done"; text: string } | { kind: "failed"; text: string };

/** 提交一次写回：不重复提交，成功后交回新的 model，结果不确定时锁住写回。 */
export function useWriteback(model: KaoyanModel, onModel: (model: KaoyanModel) => void, onBusy?: (busy: boolean) => void) {
  const [state, setState] = useState<WriteState>({ kind: "idle" });
  const submitting = useRef(false);

  /** onSuccess 清理已经用掉的输入，返回要显示的文字。 */
  async function run(request: () => ReturnType<typeof postKaoyanAction>, onSuccess: () => string, alreadyText = "此前已处理") {
    if (submitting.current) return;
    submitting.current = true;
    setState({ kind: "busy" });
    onBusy?.(true);
    const result = await request().finally(() => {
      submitting.current = false;
      onBusy?.(false);
    });
    if (result.ok) {
      onModel(result.model);
      const text = onSuccess();
      setState({ kind: "done", text: result.already ? alreadyText : text });
    } else {
      if (result.code === "UNCERTAIN") onModel(lockKaoyanModel(model));
      setState({ kind: "failed", text: result.message });
    }
  }

  return {
    state,
    run,
    /** 没提交就能发现的问题，和写回失败显示在同一处。 */
    refuse: (text: string) => setState({ kind: "failed", text }),
    reset: () => setState({ kind: "idle" }),
    disabled: state.kind === "busy" || !model.binding.writable,
  };
}

export function WriteFeedback({ state, icons = false }: { state: WriteState; icons?: boolean }) {
  // 各种结果单独挂载，避免沿用上一个节点而跳过入场过渡。
  if (state.kind === "busy") return <p key="busy" role="status">正在写回</p>;
  if (state.kind === "done") {
    return (
      <p key="done" role="status" data-ky-write-done>
        {icons ? <Icon id="tick" /> : null}{state.text}
      </p>
    );
  }
  if (state.kind === "failed") {
    return (
      <p key="failed" role="alert" data-ky-write-error>
        {icons ? <Icon id="miss" /> : null}{state.text}
      </p>
    );
  }
  return null;
}
