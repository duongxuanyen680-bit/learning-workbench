import { useLeave, useThumb } from "./motion";
import { useEffect, useMemo, useRef, useState } from "react";
import { copyKaoyanItemToNote, postKaoyanAction, type KaoyanItem, type KaoyanModel, type VocabResult } from "./kaoyan-api";
import { renderKaoyanMarkdown } from "./kaoyan-markdown";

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

function DrawerWrite({ write }: { write: KaoyanWriteContext }) {
  const { item } = write;
  const [state, setState] = useState<WriteState>({ kind: "idle" });
  const [complete, setComplete] = useState(true);
  const [vocabPhase, setVocabPhase] = useState<"first" | "repair">("first");
  const [vocabErrorType, setVocabErrorType] = useState("");
  const [majorIssue, setMajorIssue] = useState("");
  const sessionRef = useRef("");
  const batchRef = useRef("");

  // 同一轮次内 session_id 保持稳定以支持首轮错后立刻回炉；换条目时重置。
  useEffect(() => {
    sessionRef.current = newId("ui-vocab");
    setState({ kind: "idle" });
    setComplete(true);
    setVocabPhase("first");
    setVocabErrorType("");
    setMajorIssue("");
  }, []);

  async function run(
    label: string,
    request: () => ReturnType<typeof postKaoyanAction>,
    onSuccess?: () => string | void,
  ) {
    setState({ kind: "busy" });
    const result = await request();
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

  const busy = state.kind === "busy" || !write.model.binding.writable;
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
  if (controls === null && extras === null) return null;

  return (
    <section className="ky-write" aria-label="受控写回" data-ky-write={item.subject}>
      <h3>写回</h3>
      {controls !== null ? (
        <div className="ky-write-actions" role="group" aria-label="写回操作">
          {controls}
        </div>
      ) : null}
      {extras}
      {state.kind === "busy" ? <p role="status">正在写回</p> : null}
      {state.kind === "done" ? (
        <p role="status" data-ky-write-done>
          {state.text}
        </p>
      ) : null}
      {state.kind === "failed" ? (
        <p role="alert" data-ky-write-error>
          {state.text}
        </p>
      ) : null}
    </section>
  );
}

/** 详情抽屉：渲染/源码切换、默认隐藏答案、单向复制到我的笔记；桌面端传入 write 时附带 vocab/major/reading 受控写回控件。 */
export function KaoyanDrawer({ entry, onClose, write }: { entry: KaoyanDrawerEntry; onClose: () => void; write?: KaoyanWriteContext }) {
  const [mode, setMode] = useState<Mode>("rendered");
  const [answerShown, setAnswerShown] = useState(false);
  const [copy, setCopy] = useState<{ kind: "idle" } | { kind: "busy" } | { kind: "done"; id: string } | { kind: "failed" }>({ kind: "idle" });
  const closeRef = useRef<HTMLButtonElement>(null);
  const panel = useLeave<HTMLElement>(undefined, "panel");
  const toolsRef = useRef<HTMLDivElement>(null);
  useThumb(toolsRef, "[aria-pressed=true]");

  useEffect(() => {
    setMode("rendered");
    setAnswerShown(false);
    setCopy({ kind: "idle" });
    closeRef.current?.focus();
  }, [entry.key]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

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

  return (
    <aside ref={panel} className="ky-drawer" role="dialog" aria-modal="false" aria-labelledby="ky-drawer-title" data-ky-drawer>
      <div className="ky-drawer-head">
        <div className="ky-drawer-titles">
          <p className="note">{entry.subjectLabel}</p>
          <h2 id="ky-drawer-title">{entry.title}</h2>
        </div>
        <button ref={closeRef} type="button" className="ghost hit" onClick={onClose}>
          关闭
        </button>
      </div>
      {entry.meta.length > 0 ? (
        <ul className="ky-meta" aria-label="条目信息" data-ky-meta>
          {entry.meta.map((text, index) => (
            <li key={index} className="badge">{text}</li>
          ))}
        </ul>
      ) : null}
      {write ? <DrawerWrite write={write} /> : null}
      <div ref={toolsRef} className="ky-drawer-tools seg" role="group" aria-label="显示方式">
        <button type="button" className="ghost hit" aria-pressed={mode === "rendered"} onClick={() => setMode("rendered")}>
          渲染
        </button>
        <button type="button" className="ghost hit" aria-pressed={mode === "source"} onClick={() => setMode("source")}>
          源码
        </button>
      </div>
      <div className="ky-drawer-body">
        {stemOnly ? (
          <section aria-label="题干">
            <h3>题干</h3>
            <MarkdownBlock source={entry.stem} mode={mode} />
          </section>
        ) : null}
        {entry.body.trim() !== "" ? (
          <section aria-label={entry.bodyLabel}>
            <button
              type="button"
              className="ghost hit"
              aria-expanded={answerShown}
              data-ky-answer-toggle
              onClick={() => setAnswerShown((value) => !value)}
            >
              {answerShown ? "隐藏" + entry.bodyLabel : "显示" + entry.bodyLabel}
            </button>
            {answerShown ? <MarkdownBlock source={entry.body} mode={mode} /> : <p className="note">{entry.bodyLabel}默认隐藏。</p>}
          </section>
        ) : null}
        {!stemOnly && entry.body.trim() === "" ? <p className="note">这一条没有正文。</p> : null}
      </div>
      <div className="ky-drawer-foot">
        <button type="button" className="ghost hit" data-ky-copy disabled={copy.kind === "busy"} onClick={() => void copyToNote()}>
          {copy.kind === "busy" ? "正在复制" : "复制到我的笔记"}
        </button>
        {copy.kind === "done" ? (
          <p role="status" data-ky-copy-done>
            已复制到我的笔记 <a href={"#/library/" + encodeURIComponent(copy.id)}>打开笔记</a>
          </p>
        ) : null}
        {copy.kind === "failed" ? <p role="alert">没能复制到我的笔记，请重试</p> : null}
      </div>
    </aside>
  );
}
