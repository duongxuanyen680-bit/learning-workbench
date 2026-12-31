import { Icon } from "../ui/icon";
import { pageHref } from "../platform/nav";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { KaoyanItem } from "../api/kaoyan-model";
import { copyKaoyanItemToNote } from "./kaoyan-note";
import { renderKaoyanMarkdown } from "./kaoyan-markdown";
import { WritebackPanel, type KaoyanWriteContext } from "./kaoyan-writeback";
import { useLeave, useThumb } from "../ui/motion";

export type KaoyanDrawerEntry = {
  key: string;
  title: string;
  subjectLabel: string;
  meta: string[];
  stem: string;
  body: string;
  bodyLabel: string;
};

export function entryFromItem(item: KaoyanItem, subjectLabel: string): KaoyanDrawerEntry {
  const meta = [item.status, item.date, item.source_label, ...item.flags].filter((text) => text !== "");
  return { key: item.id, title: item.title, subjectLabel, meta, stem: item.stem_md, body: item.body_md, bodyLabel: "答案与复盘" };
}

type Mode = "rendered" | "source";

function MarkdownBlock({ source, mode }: { source: string; mode: Mode }) {
  const html = useMemo(() => (mode === "rendered" ? renderKaoyanMarkdown(source) : ""), [source, mode]);
  if (mode === "source") {
    return <pre className="ky-source" data-ky-source>{source}</pre>;
  }
  return <div className="ky-md" data-ky-rendered dangerouslySetInnerHTML={{ __html: html }} />;
}

type DrawerProps = {
  /** 题目本身的标识，行号变化时不变。 */
  contentKey: string;
  entry: KaoyanDrawerEntry;
  focused: boolean;
  onFocusChange: (focused: boolean) => void;
  onClose: () => void;
  write?: KaoyanWriteContext;
  guided: boolean;
  onBusy: (busy: boolean) => void;
  busy: boolean;
  position: number;
  count: number;
  onStep: (offset: number) => void;
  onOpenNote: (href: string) => void;
  back?: string | null;
};

/** 详情抽屉：渲染/源码切换、默认隐藏答案、单向复制到我的笔记；桌面端传入 write 时附带 vocab/major/reading 受控写回控件。 */
export function KaoyanDrawer({ contentKey, ...props }: DrawerProps) {
  const panel = useLeave<HTMLElement>(undefined, "panel");
  return (
    <aside ref={panel} tabIndex={-1} className="ky-drawer" role="dialog" aria-modal="false" aria-labelledby="ky-drawer-title" data-ky-drawer>
      <DrawerContent key={contentKey} {...props} />
    </aside>
  );
}

// 切题时重置答案、复制状态和写回表单，保留抽屉本身，避免重复播放入场动效。
function DrawerContent({ entry, onClose, write, guided, onBusy, busy,
  position, count, onStep, back, onOpenNote, focused, onFocusChange }: Omit<DrawerProps, "contentKey">) {
  const [mode, setMode] = useState<Mode>("rendered");
  const [answerShown, setAnswerShown] = useState(false);
  const [copy, setCopy] = useState<{ kind: "idle" } | { kind: "busy" } | { kind: "done"; id: string } | { kind: "failed" }>({ kind: "idle" });
  const closeRef = useRef<HTMLButtonElement>(null);
  const answerRef = useRef<HTMLButtonElement>(null);
  const toolsRef = useRef<HTMLDivElement>(null);
  useThumb(toolsRef, "[aria-pressed=true]");
  const hasAnswer = entry.body.trim() !== "";

  useLayoutEffect(() => {
    const panel = closeRef.current?.closest<HTMLElement>("[data-ky-drawer]");
    if (!panel) return;
    const target = focused ? panel : closeRef.current;
    target?.focus({ preventScroll: true });
    panel.scrollIntoView({ block: focused ? "start" : "nearest" });
  }, [focused]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.altKey || event.metaKey || event.ctrlKey ||
          event.shiftKey || document.querySelector("dialog[open], .side.is-open")) return;
      if (event.key === "Escape") {
        if (focused) onFocusChange(false);
        else onClose();
        return;
      }
      if (!focused || busy || event.repeat || !(event.target instanceof Element) ||
          event.target.closest("input, select, textarea, [contenteditable]")) return;
      if (event.key === " " && hasAnswer && !event.target.closest("button, a")) {
        event.preventDefault();
        setAnswerShown((value) => !value);
      } else if ((event.key === "ArrowLeft" || event.key === "ArrowRight") && position >= 0 &&
          !event.target.closest(".ky-write, .ky-md, .ky-source") && window.getSelection()?.isCollapsed !== false) {
        event.preventDefault();
        onStep(event.key === "ArrowLeft" ? -1 : 1);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose, focused, onFocusChange, busy, onStep, hasAnswer, position]);

  useEffect(() => {
    void import("katex/dist/katex.min.css");
  }, []);

  const stemOnly = entry.stem.trim() !== "";
  const noteMarkdown = [entry.stem.trim(), entry.body.trim()].filter((part) => part !== "").join("\n\n");

  async function copyToNote() {
    setCopy({ kind: "busy" });
    try {
      const created = await copyKaoyanItemToNote({ title: entry.title, markdown: noteMarkdown });
      setCopy({ kind: "done", id: created.id });
    } catch {
      setCopy({ kind: "failed" });
    }
  }

  const next = position >= 0 && position + 1 < count ? (
    <button type="button" className="primary hit" onClick={() => onStep(1)} disabled={busy}>
      {write?.item.subject === "vocab" ? "下一个词" : "下一题"}<Icon id="arrow" />
    </button>
  ) : back ? <a className="primary hit" href={back}>返回来源页</a> : (
    <button type="button" className="primary hit" onClick={onClose}>返回列表</button>
  );
  return (
    <>
      <div className="ky-drawer-head">
        <button type="button" className="focus-mode" aria-pressed={focused}
          aria-label={focused ? "退出专注" : "专注复习"} onClick={() => onFocusChange(!focused)}>
          <Icon id={focused ? "shrink" : "expand"} /><span>{focused ? "退出专注" : "专注复习"}</span>
        </button>
        {position >= 0 ? (
          <>
            <span className="ky-num">{position + 1} / {count}</span>
            <button type="button" className="tool" aria-label="上一条" disabled={busy || !position} onClick={() => onStep(-1)}>
              <Icon id="left" />
            </button>
            <button type="button" className="tool" aria-label="下一条" disabled={busy || position + 1 >= count} onClick={() => onStep(1)}>
              <Icon id="right" />
            </button>
          </>
        ) : null}
        <button type="button" ref={closeRef} aria-label="关闭" className="tool" disabled={busy} onClick={onClose}>
          <Icon id="close" />
        </button>
      </div>
      {position >= 0 && count > 1 ? (
        <div className="question-position" aria-hidden="true">
          <span style={{ width: ((position + 1) / count * 100) + "%" }} />
        </div>
      ) : null}
      <h2 id="ky-drawer-title">{entry.title}</h2>
      <ul className="ky-meta" aria-label="条目信息" data-ky-meta>
        <li>{entry.subjectLabel}</li>
        {entry.meta.map((text, index) => (
          <li key={index} className="badge">{text}</li>
        ))}
      </ul>
      <div className="ky-drawer-body">
        {stemOnly ? (
          <section aria-label="题干">
            <h3>题干</h3>
            <MarkdownBlock source={entry.stem} mode={mode} />
          </section>
        ) : null}
        {hasAnswer ? (
          <section aria-label={entry.bodyLabel} className="ky-answer">
            {answerShown ? <MarkdownBlock source={entry.body} mode={mode} /> : (
              <p className="note">{write?.item.subject === "vocab" ? "先回忆词义，再核对答案" : "先独立作答，再核对答案"}</p>
            )}
            <button
              ref={answerRef}
              type="button"
              className={answerShown ? "ghost hit" : "primary hit"}
              aria-expanded={answerShown}
              data-ky-answer-toggle
              disabled={busy}
              onClick={() => setAnswerShown((value) => !value)}
            >
              {answerShown ? "收起答案" : "查看答案"}
            </button>
          </section>
        ) : null}
        {!stemOnly && !hasAnswer ? <p className="note">这一条没有正文。</p> : null}
      </div>
      {focused && write && !write.model.binding.writable ? (
        <p className="note">考研题库目前只读，暂时不能评分。到<a href="#/settings">设置</a>查看怎么处理。</p>
      ) : null}
      {write ? (
        <WritebackPanel write={write} guided={guided} hidden={guided && hasAnswer && !answerShown}
          onBusy={onBusy} next={!hasAnswer || answerShown ? next : null} onRepair={() => {
            setAnswerShown(false);
            requestAnimationFrame(() => answerRef.current?.focus());
          }} />
      ) : answerShown || !hasAnswer ? next : null}
      {focused ? (
        <div className="focus-hints">
          {hasAnswer ? <span><kbd>空格</kbd> 核对答案</span> : null}
          {position >= 0 && count > 1 ? <span><kbd>←</kbd> <kbd>→</kbd> 切换条目</span> : null}
          <span><kbd>Esc</kbd> 退出专注</span>
        </div>
      ) : null}
      <div className="ky-drawer-foot">
        <button type="button" className="ghost hit" data-ky-copy disabled={copy.kind === "busy"} onClick={() => void copyToNote()}>
          <Icon id="page" />{copy.kind === "busy" ? "正在复制" : "复制到我的笔记"}
        </button>
        <div ref={toolsRef} className="ky-drawer-tools seg" role="group" aria-label="显示方式">
          <button type="button" className="ghost hit" aria-pressed={mode === "rendered"} onClick={() => setMode("rendered")}>渲染</button>
          <button type="button" className="ghost hit" aria-pressed={mode === "source"} onClick={() => setMode("source")}>源码</button>
        </div>
        {copy.kind === "done" ? (
          <p role="status" data-ky-copy-done>
            已复制到我的笔记 <a href={pageHref(copy.id)} onClick={(event) => {
              if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              onOpenNote(event.currentTarget.hash);
            }}>打开笔记</a>
          </p>
        ) : null}
        {copy.kind === "failed" ? <p role="alert">没能复制到我的笔记，请重试</p> : null}
      </div>
    </>
  );
}
