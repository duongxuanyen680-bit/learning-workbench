import { Icon } from "./icon";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { copyKaoyanItemToNote, postKaoyanAction, type KaoyanItem, type KaoyanModel, type VocabResult } from "./kaoyan-api";
import { renderKaoyanMarkdown } from "./kaoyan-markdown";
import { useLeave, useThumb } from "./motion";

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

/** 抽屉受控写回：成功时把后端回读的完整 model 交回上层替换视图状态。 */
export type KaoyanWriteContext = {
  item: KaoyanItem;
  model: KaoyanModel;
  planId?: string;
  onWritten: (model: KaoyanModel) => void;
};

function MarkdownBlock({ source, mode }: { source: string; mode: Mode }) {
  const html = useMemo(() => (mode === "rendered" ? renderKaoyanMarkdown(source) : ""), [source, mode]);
  if (mode === "source") {
    return <pre className="ky-source" data-ky-source>{source}</pre>;
  }
  return <div className="ky-md" data-ky-rendered dangerouslySetInnerHTML={{ __html: html }} />;
}

const VOCAB_GRADES: { label: string; result: VocabResult }[] = [
  { label: "掌握", result: "mastered" },
  { label: "模糊", result: "uncertain" },
  { label: "不会", result: "missed" },
];
const VOCAB_ERROR_TYPES = ["", "形近词", "义近混淆", "一词多义", "熟词僻义", "搭配", "发音"];
const MAJOR_RATINGS = ["熟练", "模糊", "有问题", "忘记"];
const READING_STATUSES = ["重做已对", "重做仍错", "未重做"];

function newId(prefix: string): string {
  return prefix + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

function todayIso(): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  return String(now.getFullYear()) + "-" + pad(now.getMonth() + 1) + "-" + pad(now.getDate());
}

type WriteState = { kind: "idle" } | { kind: "busy" } | { kind: "done"; text: string } | { kind: "failed"; text: string };

function DrawerWrite({ write, guided, hidden, onBusy, onRepair, next }: {
  write: KaoyanWriteContext;
  guided: boolean;
  hidden: boolean;
  onBusy: (busy: boolean) => void;
  onRepair: () => void;
  next: ReactNode;
}) {
  const { item } = write;
  const [state, setState] = useState<WriteState>({ kind: "idle" });
  const [complete, setComplete] = useState(true);
  const [vocabPhase, setVocabPhase] = useState<"first" | "repair">("first");
  const [vocabErrorType, setVocabErrorType] = useState("");
  const [majorIssue, setMajorIssue] = useState("");
  // 抽屉按条目挂载。收起答案、切换源码和同词回炉都保留本轮 session。
  const sessionRef = useRef("");
  // 结果没有确认前重试沿用同一个批次号，后端据此去重。
  const batchRef = useRef("");
  const submitting = useRef(false);

  async function run(
    label: string,
    request: () => ReturnType<typeof postKaoyanAction>,
    onSuccess?: () => string | void,
  ) {
    if (submitting.current) return;
    submitting.current = true;
    setState({ kind: "busy" });
    onBusy(true);
    const result = await request().finally(() => {
      submitting.current = false;
      onBusy(false);
    });
    if (result.ok) {
      write.onWritten(result.model);
      const customText = onSuccess?.();
      batchRef.current = "";
      setState({ kind: "done", text: result.already ? "此前已处理" : customText ?? "已写回：" + label });
    } else {
      if (result.code === "UNCERTAIN") write.onWritten({ ...write.model, binding: { ...write.model.binding, writable: false } });
      setState({ kind: "failed", text: result.message });
    }
  }

  const { writable } = write.model.binding;
  const busy = state.kind === "busy" || !writable;
  let controls = null;
  let extras = null;
  if (item.subject === "vocab") {
    controls = VOCAB_GRADES.map((grade) => (
      <button
        key={grade.result}
        type="button"
        className="ghost hit"
        disabled={busy}
        data-ky-write-vocab={grade.result}
        onClick={() => {
          const currentPhase = vocabPhase;
          if (!sessionRef.current) sessionRef.current = newId("ui-vocab");
          const currentSession = sessionRef.current;
          const currentErrorType = vocabErrorType;
          void run(
            grade.label,
            () =>
              postKaoyanAction(write.model, "vocab-grade", {
                records: [
                  {
                    word: item.title,
                    result: grade.result,
                    session_id: currentSession,
                    phase: currentPhase,
                    quiz_type: "meaning",
                    answer: "",
                    expected: "",
                    error_type: currentErrorType,
                  },
                ],
              }),
            () => {
              if (currentPhase === "first" && (grade.result === "uncertain" || grade.result === "missed")) {
                setVocabPhase("repair");
                return "已写回：" + grade.label + "（可继续回炉重测）";
              }
              sessionRef.current = newId("ui-vocab");
              setVocabPhase("first");
              setVocabErrorType("");
              return currentPhase === "repair" ? "已写回：回炉" + grade.label : "已写回：" + grade.label;
            },
          );
        }}
      >
        <Icon id={grade.result === "mastered" ? "tick" : grade.result === "uncertain" ? "uncertain" : "miss"} />
        {vocabPhase === "repair" ? "回炉" + grade.label : grade.label}
      </button>
    ));
    extras = (
      <>
        {vocabPhase === "repair" ? (
          <p className="note" data-ky-vocab-phase="repair">
            当前阶段：回炉重测（同一轮次）
          </p>
        ) : null}
        <label className="ky-write-field">
          <span>错因类型（可选）</span>
          <select
            value={vocabErrorType}
            disabled={busy}
            data-ky-vocab-error-type
            onChange={(event) => setVocabErrorType(event.currentTarget.value)}
          >
            {VOCAB_ERROR_TYPES.map((option) => (
              <option key={option} value={option}>
                {option === "" ? "（不填）" : option}
              </option>
            ))}
          </select>
        </label>
      </>
    );
  } else if (item.subject === "major" && item.fields.qid) {
    const version = Number(item.fields.version);
    controls = (
      <>
        {MAJOR_RATINGS.map((rating) => (
          <button
            key={rating}
            type="button"
            className="ghost hit"
            disabled={busy || !Number.isInteger(version)}
            data-ky-write-major={rating}
            onClick={() => {
              const trimmedIssue = majorIssue.trim();
              void run(
                rating,
                () =>
                  postKaoyanAction(write.model, "major-feedback", {
                    date: /^\d{4}-\d{2}-\d{2}$/.test(write.model.as_of) ? write.model.as_of : todayIso(),
                    batch_id: batchRef.current ||= newId("ui-major"),
                    ...(write.planId ? { plan_id: write.planId } : {}),
                    entries: [
                      {
                        id: item.fields.qid ?? "",
                        rating,
                        complete,
                        expected_version: version,
                        issue: trimmedIssue,
                        raw: "",
                      },
                    ],
                  }),
                () => {
                  setMajorIssue("");
                },
              );
            }}
          >
            {rating}
          </button>
        ))}
        <label className="ky-check hit">
          <input
            type="checkbox"
            checked={complete}
            disabled={busy}
            onChange={(event) => setComplete(event.currentTarget.checked)}
            data-ky-major-complete
          />
          整题完成
        </label>
      </>
    );
    extras = (
      <label className="ky-write-field">
        <span>卡点备注（可选）</span>
        <input
          type="text"
          value={majorIssue}
          disabled={busy}
          placeholder="记录模糊或遗忘的关键点"
          data-ky-major-issue
          onChange={(event) => setMajorIssue(event.currentTarget.value)}
        />
      </label>
    );
  } else if (item.subject === "reading" && item.fields.item_no) {
    const rawItemNo = item.fields.item_no.trim();
    const parsedItemNo = /^\d+$/.test(rawItemNo) ? Number(rawItemNo) : NaN;
    const validItemNo = Number.isSafeInteger(parsedItemNo) && parsedItemNo > 0;
    if (validItemNo) {
      controls = READING_STATUSES.map((status) => (
        <button
          key={status}
          type="button"
          className="ghost hit"
          disabled={busy}
          data-ky-write-reading={status}
          onClick={() =>
            void run(status, () =>
              postKaoyanAction(write.model, "reading-redo", {
                ...(item.fields.exam ? { exam: item.fields.exam } : {}),
                year: item.fields.year ?? "",
                module: item.fields.module ?? "",
                unit: item.fields.unit ?? "",
                variant: item.fields.variant ?? "",
                item: parsedItemNo,
                status,
              }),
            )
          }
        >
          {status}
        </button>
      ));
    } else {
      extras = (
        <p className="note" data-ky-reading-unsupported>
          题号「{rawItemNo}」不是单一整数，暂不支持快捷重做写回。
        </p>
      );
    }
  }
  if (controls === null && extras === null) return hidden ? null : next;
  const finished = guided && state.kind === "done";

  return (
    <section hidden={hidden} className="ky-write" aria-label="受控写回" data-ky-write={item.subject}>
      {!finished ? (
        <div className="ky-rating-head">
          <h3>{item.subject === "reading" ? "重做结果" : vocabPhase === "repair" ? "回炉评分" : "自我评分"}</h3>
          {extras}
        </div>
      ) : null}
      {!finished && controls !== null ? (
        <div className="ky-write-actions" role="group" aria-label="写回操作">
          {controls}
        </div>
      ) : null}
      {finished && vocabPhase === "repair" ? (
        <button type="button" className="primary hit" onClick={() => {
          setState({ kind: "idle" });
          onRepair();
        }}>
          回炉重测 <Icon id="refresh" />
        </button>
      ) : finished || !controls || !writable ? next : null}
      {state.kind === "busy" ? <p role="status">正在写回</p> : null}
      {state.kind === "done" ? (
        <p role="status" data-ky-write-done>
          <Icon id="tick" />{state.text}
        </p>
      ) : null}
      {state.kind === "failed" ? (
        <p role="alert" data-ky-write-error>
          <Icon id="miss" />{state.text}
        </p>
      ) : null}
    </section>
  );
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
        <p className="note">考研台账只读，暂时不能评分。请到<a href="#/settings">设置</a>核对。</p>
      ) : null}
      {write ? (
        <DrawerWrite write={write} guided={guided} hidden={guided && hasAnswer && !answerShown}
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
            已复制到我的笔记 <a href={"#/library/" + encodeURIComponent(copy.id)} onClick={(event) => {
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
