import type { ReactNode } from "react";
import { Icon } from "./icon";

export function EmptyState({ icon, title, detail, children }: {
  icon: string;
  title: string;
  detail: string;
  children?: ReactNode;
}) {
  return (
    <div className="workspace-empty">
      <span className="empty-icon"><Icon id={icon} size={24} /></span>
      <h2>{title}</h2>
      <p className="note">{detail}</p>
      {children}
    </div>
  );
}
