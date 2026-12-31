import { createContext, useContext, useEffect, useId, useRef, type ReactNode } from "react";
import { useSheet } from "./motion";

const DismissContext = createContext<() => void>(() => {});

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

/** 关闭时业务状态和焦点马上归位，退场画面由 useSheet 留下的影子播完，不挡下一次点击。 */
export function Dialog({ children, focusPrimary, onDismiss, ...props }: DialogProps) {
  const ref = useRef<HTMLDialogElement>(null);
  const sheet = useSheet(ref);

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) {
      return;
    }
    const back = document.activeElement;
    dialog.showModal();
    if (focusPrimary) {
      dialog.querySelector<HTMLButtonElement>(".primary")?.focus();
    }
    return () => {
      dialog.close();
      // 弹窗已经从页面移除，浏览器不会再送回焦点。业务代码自己挪过焦点时不动它。
      if (back instanceof HTMLElement && back.isConnected && (document.activeElement === null || document.activeElement === document.body)) {
        back.focus({ preventScroll: true });
      }
    };
  }, [focusPrimary]);

  return (
    <dialog
      {...props}
      ref={sheet}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onDismiss();
      }}
    >
      <DismissContext.Provider value={onDismiss}>{children}</DismissContext.Provider>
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

/** 让用户确认一个动作。children 说明会发生什么；不可撤销的动作传 danger。 */
export function ConfirmDialog({
  title,
  action,
  danger = false,
  busy = false,
  onClose,
  onConfirm,
  children,
}: {
  title: string;
  action: string;
  danger?: boolean;
  busy?: boolean;
  onClose: () => void;
  onConfirm: () => void;
  children: ReactNode;
}) {
  return (
    <Modal title={title} onClose={onClose}>
      {children}
      <div className="dialog-actions">
        <DialogCancel />
        <button type="button" className={danger ? "ghost danger" : "ghost"} disabled={busy} onClick={onConfirm}>
          {action}
        </button>
      </div>
    </Modal>
  );
}
