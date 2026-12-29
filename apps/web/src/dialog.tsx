import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type MouseEventHandler, type ReactNode } from "react";

/** 只等浮层自己的淡出。没有过渡时立即卸载，中途重开则丢弃旧回调。 */
export function useExitTransition<T extends HTMLElement>(closing: boolean, onExited: () => void) {
  const ref = useRef<T>(null);
  useLayoutEffect(() => {
    if (!closing) return;
    const fade = ref.current?.getAnimations?.().find(
      (animation) => "transitionProperty" in animation && animation.transitionProperty === "opacity",
    );
    if (!fade) {
      onExited();
      return;
    }
    let active = true;
    const finish = () => {
      if (active) onExited();
    };
    // 切换到「减少动态效果」会取消正在运行的过渡。
    void fade.finished.then(finish, finish);
    return () => {
      active = false;
    };
  }, [closing, onExited]);
  return ref;
}

const DismissContext = createContext<MouseEventHandler<HTMLButtonElement>>(() => {});

export function DialogCancel({ children = "取消", className = "ghost" }: { children?: ReactNode; className?: string }) {
  const dismiss = useContext(DismissContext);
  return <button type="button" className={className} onClick={dismiss}>{children}</button>;
}

type DialogProps = {
  children: ReactNode;
  className?: string;
  "aria-label"?: string;
  "aria-labelledby"?: string;
  focusPrimary?: boolean;
  onDismiss: () => void;
};

export function Dialog({ children, focusPrimary, onDismiss, ...props }: DialogProps) {
  const [closing, setClosing] = useState(false);
  const ref = useExitTransition<HTMLDialogElement>(closing, onDismiss);
  // 原生模态框在退场时仍会锁住外层焦点，键盘和辅助技术触发的关闭直接完成。
  const dismiss: MouseEventHandler<HTMLButtonElement> = (event) => {
    if (event.detail === 0) onDismiss();
    else setClosing(true);
  };

  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    if (focusPrimary) dialog.querySelector<HTMLButtonElement>(".primary")?.focus();
    return () => dialog.close();
  }, [ref, focusPrimary]);

  return (
    <dialog
      {...props}
      ref={ref}
      inert={closing}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
      }}
    >
      <DismissContext.Provider value={dismiss}>{children}</DismissContext.Provider>
    </dialog>
  );
}

export function Modal({ title, onClose, children }: { title: string; onClose: () => void; children: ReactNode }) {
  const titleId = useId();
  return (
    <Dialog className="db-dialog" aria-labelledby={titleId} onDismiss={onClose}>
      <h2 id={titleId}>{title}</h2>
      {children}
    </Dialog>
  );
}
