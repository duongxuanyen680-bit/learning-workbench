// 链接里带着块编号时，打开页面后滚到那一块并闪一下。
import { useEffect, useState } from "react";
import { libraryBlockId } from "../platform/nav";

/** 图片和表格读出来后高度还会变，这段时间里跟着重新对准。 */
const SETTLE_MS = 1000;
const TAKEN_OVER = ["wheel", "pointerdown", "keydown"] as const;

/** 折叠状态只存在本机，不在正文里，点开它不会产生一次编辑。 */
function unfoldAround(block: HTMLElement): void {
  for (let frame = block.parentElement?.closest(".bn-toggle-frame"); frame; frame = frame.parentElement?.closest(".bn-toggle-frame")) {
    frame.querySelector<HTMLElement>(':scope > .bn-toggle-button[aria-expanded="false"]')?.click();
  }
}

/** 对准这一块，直到高度稳定或人开始操作。返回停止函数。 */
function hold(block: HTMLElement): () => void {
  const deadline = performance.now() + SETTLE_MS;
  let frame = 0;
  const stop = () => {
    window.cancelAnimationFrame(frame);
    TAKEN_OVER.forEach((name) => window.removeEventListener(name, stop, true));
  };
  const place = () => {
    block.scrollIntoView({ block: "start", behavior: "instant" });
    if (performance.now() < deadline) {
      frame = window.requestAnimationFrame(place);
    } else {
      stop();
    }
  };
  TAKEN_OVER.forEach((name) => window.addEventListener(name, stop, { capture: true, passive: true }));
  place();
  return stop;
}

/** 放在页面内容前面。块已经不在时说明一声。 */
export function LinkedBlock({ hash }: { hash: string }) {
  const blockId = libraryBlockId(hash);
  const [missing, setMissing] = useState(false);

  useEffect(() => {
    setMissing(false);
    if (!blockId) {
      return;
    }
    let release = () => {};
    // 后退和前进回到离开时的位置，不再定位。刷新后没有这个位置，timeOrigin 也变了，重新定位。
    const visited = () => window.history.state?.blockShown === performance.timeOrigin;
    const show = (): boolean => {
      const editor = document.querySelector(".library-sheet > .page-editor .bn-editor");
      if (!editor) {
        return false;
      }
      window.history.replaceState({ ...window.history.state, blockShown: performance.timeOrigin }, "");
      const block = editor.querySelector<HTMLElement>(`[data-id="${CSS.escape(blockId)}"]`);
      setMissing(!block);
      if (block) {
        unfoldAround(block);
        release();
        release = hold(block);
        block.animate(
          [{ backgroundColor: "color-mix(in srgb, var(--accent) 18%, transparent)" }, { backgroundColor: "transparent" }],
          { duration: 1600, easing: "ease-in" },
        );
      }
      return true;
    };
    const waiting = new MutationObserver(() => {
      if (visited() || show()) {
        waiting.disconnect();
      }
    });
    if (!visited() && !show()) {
      waiting.observe(document.body, { childList: true, subtree: true });
    }
    // 再点一次同一条链接时地址和 state 都不变，只有 popstate。
    const again = () => {
      if (window.location.hash === hash) {
        show();
      }
    };
    window.addEventListener("popstate", again);
    return () => {
      waiting.disconnect();
      release();
      window.removeEventListener("popstate", again);
    };
  }, [blockId, hash]);

  return missing ? <p role="status" className="note">链接指向的内容已经不在这一页。</p> : null;
}
