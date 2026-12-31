// 抽屉里的受控写回：词汇评分、专业课自评、阅读重做。每科一个表单，提交过程和外框共用。
import { READING_STATUSES } from "@workbench/desktop-contract";
import { useRef, useState, type ReactNode } from "react";
import { lockKaoyanModel, postKaoyanAction, type VocabResult } from "../api/kaoyan";
import type { KaoyanItem, KaoyanModel } from "../api/kaoyan-model";
import { localToday } from "../platform/local-day";
import { Icon } from "../ui/icon";

/** 抽屉受控写回：成功时把后端回读的完整 model 交回上层替换视图状态。 */
export type KaoyanWriteContext = {
  item: KaoyanItem;
  model: KaoyanModel;
  planId?: string;
  onWritten: (model: KaoyanModel) => void;
};

type WritebackProps = {
  write: KaoyanWriteContext;
  guided: boolean;
  hidden: boolean;
  onBusy: (busy: boolean) => void;
  onRepair: () => void;
  next: ReactNode;
};

const VOCAB_GRADES: { label: string; result: VocabResult }[] = [
  { label: "掌握", result: "mastered" },
  { label: "模糊", result: "uncertain" },
  { label: "不会", result: "missed" },
];
const VOCAB_ERROR_TYPES = ["", "形近词", "义近混淆", "一词多义", "熟词僻义", "搭配", "发音"];
const MAJOR_RATINGS = ["熟练", "模糊", "有问题", "忘记"];

function newId(prefix: string): string {
  return prefix + "-" + Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 8);
}

type WriteState = { kind: "idle" } | { kind: "busy" } | { kind: "done"; text: string } | { kind: "failed"; text: string };

/** 提交一次写回：不重复提交，成功后交回新的 model，结果不确定时锁住写回。 */
function useWriteback({ write, onBusy }: WritebackProps) {
  const [state, setState] = useState<WriteState>({ kind: "idle" });
  const submitting = useRef(false);

  /** onSuccess 可以返回要显示的文字。 */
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
      setState({ kind: "done", text: result.already ? "此前已处理" : customText ?? "已写回：" + label });
    } else {
      if (result.code === "UNCERTAIN") write.onWritten(lockKaoyanModel(write.model));
      setState({ kind: "failed", text: result.message });
    }
  }

  return {
    state,
    run,
    reset: () => setState({ kind: "idle" }),
    disabled: state.kind === "busy" || !write.model.binding.writable,
  };
}

/** 写回区的外框：标题、补充输入、操作按钮和结果。按引导学习时，写回后收起表单，换成下一步。 */
function WritebackFrame({ props, state, title, extras = null, controls = null, repair }: {
  props: WritebackProps;
  state: WriteState;
  title: string;
  extras?: ReactNode;
  controls?: ReactNode;
  /** 有这一项时，写回后先回炉重测，不直接到下一条。 */
  repair?: () => void;
}) {
  const { write, guided, hidden, next } = props;
  const finished = guided && state.kind === "done";
  return (
    <section hidden={hidden} className="ky-write" aria-label="受控写回" data-ky-write={write.item.subject}>
      {!finished ? (
        <div className="ky-rating-head">
          <h3>{title}</h3>
          {extras}
        </div>
      ) : null}
      {!finished && controls !== null ? (
        <div className="ky-write-actions" role="group" aria-label="写回操作">
          {controls}
        </div>
      ) : null}
      {finished && repair ? (
        <button type="button" className="primary hit" onClick={repair}>
          回炉重测 <Icon id="refresh" />
        </button>
      ) : finished || !controls || !write.model.binding.writable ? next : null}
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

function VocabWriteback(props: WritebackProps) {
  const { write, onRepair } = props;
  const { state, run, reset, disabled } = useWriteback(props);
  // 是否回炉由评分日志决定，切换词条或重启后接着原来那一轮。
  const repair = write.model.repairs[write.item.id];
  const [errorType, setErrorType] = useState("");
  // 首轮编号。没写成功前重试沿用同一个，后端据此去重。
  const sessionRef = useRef("");

  function grade({ label, result }: (typeof VOCAB_GRADES)[number]) {
    if (!repair && !sessionRef.current) sessionRef.current = newId("ui-vocab");
    const record = {
      word: write.item.title,
      result,
      session_id: repair ? repair.session : sessionRef.current,
      phase: repair ? "repair" : "first",
      quiz_type: "meaning",
      answer: "",
      expected: "",
      error_type: errorType,
    };
    void run(label, () => postKaoyanAction(write.model, "vocab-grade", { records: [record] }), () => {
      sessionRef.current = "";
      if (!repair && result !== "mastered") return "已写回：" + label + "（可继续回炉重测）";
      setErrorType("");
      return "已写回：" + (repair ? "回炉" : "") + label;
    });
  }

  return (
    <WritebackFrame
      props={props}
      state={state}
      title={repair ? "回炉评分" : "自我评分"}
      repair={repair ? () => {
        reset();
        onRepair();
      } : undefined}
      extras={
        <>
          {repair ? (
            <p className="note" data-ky-vocab-phase="repair">
              接着 {repair.date} 那一轮回炉，不重复计首轮次数，也不改复习日期
            </p>
          ) : null}
          <label className="ky-write-field">
            <span>错因类型（可选）</span>
            <select
              value={errorType}
              disabled={disabled}
              data-ky-vocab-error-type
              onChange={(event) => setErrorType(event.currentTarget.value)}
            >
              {VOCAB_ERROR_TYPES.map((option) => (
                <option key={option} value={option}>
                  {option === "" ? "（不填）" : option}
                </option>
              ))}
            </select>
          </label>
        </>
      }
      controls={VOCAB_GRADES.map((option) => (
        <button
          key={option.result}
          type="button"
          className="ghost hit"
          disabled={disabled}
          data-ky-write-vocab={option.result}
          onClick={() => grade(option)}
        >
          <Icon id={option.result === "mastered" ? "tick" : option.result === "uncertain" ? "uncertain" : "miss"} />
          {repair ? "回炉" + option.label : option.label}
        </button>
      ))}
    />
  );
}

function MajorWriteback({ questionId, ...props }: WritebackProps & { questionId: string }) {
  const { write } = props;
  const { state, run, disabled } = useWriteback(props);
  const [complete, setComplete] = useState(true);
  const [issue, setIssue] = useState("");
  // 结果没有确认前重试沿用同一个批次号，后端据此去重。
  const batchRef = useRef("");
  const version = Number(write.item.fields.version);

  function rate(rating: string) {
    const entry = { id: questionId, rating, complete, expected_version: version, issue: issue.trim(), raw: "" };
    void run(
      rating,
      () =>
        postKaoyanAction(write.model, "major-feedback", {
          date: /^\d{4}-\d{2}-\d{2}$/.test(write.model.as_of) ? write.model.as_of : localToday().key,
          batch_id: batchRef.current ||= newId("ui-major"),
          ...(write.planId ? { plan_id: write.planId } : {}),
          entries: [entry],
        }),
      () => {
        batchRef.current = "";
        setIssue("");
      },
    );
  }

  return (
    <WritebackFrame
      props={props}
      state={state}
      title="自我评分"
      extras={
        <label className="ky-write-field">
          <span>卡点备注（可选）</span>
          <input
            type="text"
            value={issue}
            disabled={disabled}
            placeholder="记录模糊或遗忘的关键点"
            data-ky-major-issue
            onChange={(event) => setIssue(event.currentTarget.value)}
          />
        </label>
      }
      controls={
        <>
          {MAJOR_RATINGS.map((rating) => (
            <button
              key={rating}
              type="button"
              className="ghost hit"
              disabled={disabled || !Number.isInteger(version)}
              data-ky-write-major={rating}
              onClick={() => rate(rating)}
            >
              {rating}
            </button>
          ))}
          <label className="ky-check hit">
            <input
              type="checkbox"
              checked={complete}
              disabled={disabled}
              onChange={(event) => setComplete(event.currentTarget.checked)}
              data-ky-major-complete
            />
            整题完成
          </label>
        </>
      }
    />
  );
}

function ReadingWriteback({ itemNo, ...props }: WritebackProps & { itemNo: string }) {
  const { write } = props;
  const { fields } = write.item;
  const { state, run, disabled } = useWriteback(props);
  const item = /^\d+$/.test(itemNo) ? Number(itemNo) : 0;
  if (!Number.isSafeInteger(item) || item <= 0) {
    return (
      <WritebackFrame
        props={props}
        state={state}
        title="重做结果"
        extras={
          <p className="note" data-ky-reading-unsupported>
            题号「{itemNo}」不是单一整数，暂不支持快捷重做写回。
          </p>
        }
      />
    );
  }
  return (
    <WritebackFrame
      props={props}
      state={state}
      title="重做结果"
      controls={READING_STATUSES.map((status) => (
        <button
          key={status}
          type="button"
          className="ghost hit"
          disabled={disabled}
          data-ky-write-reading={status}
          onClick={() =>
            void run(status, () =>
              postKaoyanAction(write.model, "reading-redo", {
                ...(fields.exam ? { exam: fields.exam } : {}),
                year: fields.year ?? "",
                module: fields.module ?? "",
                unit: fields.unit ?? "",
                variant: fields.variant ?? "",
                item,
                status,
              }),
            )
          }
        >
          {status}
        </button>
      ))}
    />
  );
}

/** 这一条能写回时显示对应科目的表单，不能写回时只显示下一步。 */
export function WritebackPanel(props: WritebackProps) {
  const { subject, fields } = props.write.item;
  if (subject === "vocab") {
    return <VocabWriteback {...props} />;
  }
  if (subject === "major" && fields.qid) {
    return <MajorWriteback {...props} questionId={fields.qid} />;
  }
  if (subject === "reading" && fields.item_no) {
    return <ReadingWriteback {...props} itemNo={fields.item_no.trim()} />;
  }
  return props.hidden ? null : props.next;
}
