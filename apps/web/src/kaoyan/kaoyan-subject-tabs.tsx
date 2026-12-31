// 科目标签条和科目色点。
import { useRef, useState } from "react";
import type { KaoyanModel } from "../api/kaoyan-model";
import { labelOf, toneOf } from "./kaoyan-navigation";
import { useThumb } from "../ui/motion";

export function SubjectDot({ model, subject }: { model: KaoyanModel; subject: string }) {
  return <span className={"ky-dot " + toneOf(model, subject)} aria-hidden="true" />;
}

export function SubjectTabs({ model, subjects, active, onSelect, allowAll, disabled }: {
  model: KaoyanModel;
  subjects: string[];
  active: string;
  onSelect: (subject: string) => void;
  allowAll?: boolean;
  disabled?: boolean;
}) {
  const options = allowAll ? ["", ...subjects] : subjects;
  const [cursor, setCursor] = useState<string | null>(null);
  const stop = cursor !== null && options.includes(cursor) ? cursor : active;
  const strip = useRef<HTMLDivElement>(null);
  useThumb(strip, "[aria-selected=true]");
  return (
    <div ref={strip} className="ky-tabs segments seg" role="tablist" aria-label="科目" data-ky-tabs
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setCursor(null);
      }}
      onKeyDown={(event) => {
        if (disabled || event.altKey || event.ctrlKey || event.metaKey) return;
        const tabs = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
        const current = Array.from(tabs).indexOf(event.target as HTMLButtonElement);
        if (current < 0) return;
        // 手动激活，浏览标签时不会关掉正在看的题目或重置筛选。
        const positions: Record<string, number> = {
          ArrowLeft: (current + tabs.length - 1) % tabs.length,
          ArrowRight: (current + 1) % tabs.length,
          Home: 0, End: tabs.length - 1,
        };
        const target = tabs[positions[event.key]];
        if (target) {
          event.preventDefault();
          target.focus();
        }
      }}>
      {options.map((id) => (
        <button key={id} type="button" role="tab" className="ky-tab"
          id={"subject-tab-" + id} aria-controls="subject-panel" aria-selected={id === active}
          data-ky-subject={id} disabled={disabled} tabIndex={id === stop ? 0 : -1}
          onFocus={() => setCursor(id)} onClick={() => onSelect(id)}>
          {id ? <SubjectDot model={model} subject={id} /> : null}
          {id ? labelOf(model, id) : "全部"}
        </button>
      ))}
    </div>
  );
}
