import {
  SUBJECT_COLOR_KEYS,
  isManualSwatch,
  swatchFor,
  type ManualSwatch,
  type SubjectPaint,
  type SubjectPublic,
  type SubjectPublicList,
} from "@workbench/domain";
import { useEffect, useRef, useState, type FormEvent } from "react";
import {
  ApiError,
  assignReviewItemSubject,
  createSubject,
  deleteSubject,
  loadGoal,
  loadReviewItems,
  loadSubjects,
  saveGoal,
  updateSubject,
  type ReviewItemRow,
} from "./api";

const COLOR_LABEL: Record<ManualSwatch, string> = {
  brown: "棕色",
  red: "红色",
  orange: "橙色",
  yellow: "黄色",
  green: "绿色",
  blue: "蓝色",
  gray: "灰色",
};

function autoKey(seq: number) {
  const auto = swatchFor(seq, null);
  return auto.mode === "auto" ? auto.swatch : "brown";
}

function chipClass(swatch: string): string {
  if (isManualSwatch(swatch)) {
    return `subject-swatch subject-${swatch}`;
  }
  return "subject-swatch subject-default";
}

function paintClass(paint: SubjectPaint, seq: number): string {
  if (paint.mode === "default") {
    return "subject-swatch subject-default";
  }
  return chipClass(paint.mode === "auto" ? autoKey(seq) : paint.swatch);
}

function errorCode(error: unknown): string {
  return error instanceof ApiError ? error.code : "";
}

function subjectMessage(code: string): string {
  if (code === "name_invalid_chars") {
    return "名称里不能有换行或控制字符";
  }
  if (code === "name_too_long") {
    return "名称最多 40 个字";
  }
  if (code === "name_required") {
    return "名称不能为空";
  }
  if (code === "CONFLICT") {
    return "已经有同名科目";
  }
  if (code === "color_invalid") {
    return "这个颜色不能用";
  }
  return "没能保存科目";
}

function goalMessage(code: string): string {
  if (code === "goal_incomplete") {
    return "名称和日期要一起填写，或一起留空";
  }
  if (code === "goal_date_invalid") {
    return "日期无效";
  }
  if (code === "name_invalid_chars") {
    return "名称里不能有换行或控制字符";
  }
  if (code === "name_too_long") {
    return "名称最多 40 个字";
  }
  return "没能保存目标日期";
}

function DeleteDialog({
  subject,
  onClose,
  onFinished,
}: {
  subject: SubjectPublic;
  onClose: () => void;
  onFinished: (notice: string | null) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const filled = subject.itemCount > 0;

  useEffect(() => {
    const dialog = ref.current;
    if (!dialog) {
      return;
    }
    dialog.showModal();
    dialog.querySelector<HTMLButtonElement>(".primary")?.focus();
    return () => {
      if (dialog.open) {
        dialog.close();
      }
    };
  }, []);

  async function confirm() {
    const moved = await deleteSubject(subject.id, filled);
    if (moved === null) {
      onFinished(null);
      return;
    }
    onFinished(moved === 0 ? "科目已删除，没有需要移动的复习行" : `已将 ${moved} 条复习行移到不归类`);
  }

  return (
    <dialog
      ref={ref}
      className="db-dialog"
      aria-label="删除科目"
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
    >
      {filled ? (
        <>
          <p>将 {subject.itemCount} 条复习行移到不归类</p>
          <p>到期日和档位不变</p>
        </>
      ) : (
        <p>这个科目下没有复习行，删除后不可恢复</p>
      )}
      <div className="dialog-actions">
        <button type="button" className="ghost" onClick={onClose}>
          取消
        </button>
        <button
          type="button"
          className="primary"
          onClick={() => {
            void confirm();
          }}
        >
          {filled ? "移到不归类后删除" : "删除"}
        </button>
      </div>
    </dialog>
  );
}

function SubjectLine({
  row,
  onChanged,
  onError,
  onDelete,
}: {
  row: SubjectPublic;
  onChanged: () => void;
  onError: (code: string) => void;
  onDelete: (row: SubjectPublic) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [menu, setMenu] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menu) {
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setMenu(false);
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [menu]);

  async function rename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const name = String(new FormData(event.currentTarget).get("name") ?? "");
    try {
      await updateSubject(row.id, { name });
    } catch (error) {
      onError(errorCode(error));
      return;
    }
    setEditing(false);
    onChanged();
  }

  async function paint(color: string | null) {
    try {
      await updateSubject(row.id, { color });
    } catch (error) {
      onError(errorCode(error));
      return;
    }
    setMenu(false);
    onChanged();
  }

  return (
    <div className="subject-line" ref={rootRef}>
      <span className={paintClass(row.paint, row.colorSeq)} aria-hidden="true" />
      {editing ? (
        <form onSubmit={(event) => void rename(event)}>
          <textarea aria-label={`新名称 ${row.name}`} defaultValue={row.name} name="name" rows={1} />
        </form>
      ) : (
        <span className="name">{row.name}</span>
      )}
      <button type="button" className="ghost hit" onClick={() => setEditing((current) => !current)}>
        改名
      </button>
      <button
        type="button"
        className="ghost hit"
        aria-expanded={menu}
        aria-haspopup="menu"
        onClick={() => setMenu((current) => !current)}
      >
        改色
      </button>
      <button type="button" className="ghost hit" onClick={() => onDelete(row)}>
        删除
      </button>
      {menu ? (
        <div className="db-pop subject-pop" role="menu" aria-label="改色">
          <button type="button" role="menuitem" onClick={() => void paint(null)}>
            <span className={chipClass(autoKey(row.colorSeq))} aria-hidden="true" />
            恢复自动
          </button>
          {SUBJECT_COLOR_KEYS.map((key) => (
            <button key={key} type="button" role="menuitem" onClick={() => void paint(key)}>
              <span className={chipClass(key)} aria-hidden="true" />
              {COLOR_LABEL[key]}
            </button>
          ))}
          <button type="button" role="menuitem" onClick={() => void paint("gray")}>
            <span className="subject-swatch subject-gray" aria-hidden="true" />
            灰色
          </button>
        </div>
      ) : null}
    </div>
  );
}

export function SubjectLibrary() {
  const [listed, setListed] = useState<SubjectPublicList | null>(null);
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<SubjectPublic | null>(null);
  const deleteTrigger = useRef<HTMLButtonElement | null>(null);

  function reload() {
    loadSubjects().then(
      (next) => {
        setListed(next);
        setFailure("");
      },
      () => setFailure("没能读取科目"),
    );
  }

  useEffect(() => {
    reload();
  }, []);

  async function create(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = event.currentTarget;
    const name = String(new FormData(form).get("name") ?? "");
    try {
      await createSubject(name);
    } catch (error) {
      setNotice("");
      setFailure(subjectMessage(errorCode(error)));
      return;
    }
    form.reset();
    setFailure("");
    reload();
  }

  return (
    <div className="sheet">
      <h1>科目</h1>
      <form onSubmit={(event) => void create(event)}>
        <label className="db-field">
          科目名称
          <textarea className="subject-name" name="name" aria-label="科目名称" rows={1} />
        </label>
        <button type="submit" className="primary">
          新建科目
        </button>
      </form>
      {failure ? <p role="alert">{failure}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      {listed === null && failure === "" ? <p role="status">正在读取</p> : null}
      {listed ? <a href="#/review/uncategorized">不归类（{listed.uncategorizedCount} 条）</a> : null}
      {listed?.subjects.map((row) => (
        <SubjectLine
          key={row.id}
          row={row}
          onChanged={reload}
          onError={(code) => {
            setNotice("");
            setFailure(subjectMessage(code));
          }}
          onDelete={(target) => {
            deleteTrigger.current = document.activeElement instanceof HTMLButtonElement ? document.activeElement : null;
            setPending(target);
          }}
        />
      ))}
      {pending ? (
        <DeleteDialog
          subject={pending}
          onClose={() => {
            setPending(null);
            deleteTrigger.current?.focus();
          }}
          onFinished={(next) => {
            setPending(null);
            setFailure("");
            setNotice(next ?? "");
            reload();
            deleteTrigger.current?.focus();
          }}
        />
      ) : null}
    </div>
  );
}

function SubjectPicker({
  item,
  subjects,
  onChanged,
}: {
  item: ReviewItemRow;
  subjects: SubjectPublic[];
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const known = subjects.find((row) => row.id === item.subjectId) ?? null;
  const label = known ? known.name : "不归类";

  useEffect(() => {
    if (!open) {
      return;
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        setOpen(false);
        buttonRef.current?.focus();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [open]);

  async function choose(subjectId: string | null) {
    try {
      await assignReviewItemSubject(item.id, subjectId);
      setOpen(false);
      onChanged();
    } catch {
      setOpen(false);
    }
  }

  return (
    <div className="subject-line">
      <button
        ref={buttonRef}
        type="button"
        className="ghost hit"
        aria-label={`科目 ${item.source ?? "未命名"}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        onClick={() => setOpen((current) => !current)}
      >
        {label}
      </button>
      {open ? (
        <div className="db-pop subject-pop subject-pop-end" role="listbox" aria-label="选择科目">
          <button type="button" role="option" aria-selected={known === null} onClick={() => void choose(null)}>
            <span className="subject-swatch subject-default" aria-hidden="true" />
            不归类
          </button>
          {subjects.map((row) => (
            <button
              key={row.id}
              type="button"
              role="option"
              aria-selected={known?.id === row.id}
              onClick={() => void choose(row.id)}
            >
              <span className={paintClass(row.paint, row.colorSeq)} aria-hidden="true" />
              {row.name}
            </button>
          ))}
        </div>
      ) : null}
    </div>
  );
}

export function ReviewRows({ filter }: { filter: "none" | null }) {
  const [items, setItems] = useState<ReviewItemRow[] | null>(null);
  const [subjects, setSubjects] = useState<SubjectPublic[]>([]);
  const [failure, setFailure] = useState("");

  function reload() {
    Promise.all([loadReviewItems(filter), loadSubjects()])
      .then(([nextItems, listed]) => {
        setItems(nextItems);
        setSubjects(listed.subjects);
        setFailure("");
      })
      .catch(() => setFailure("没能读取复习行"));
  }

  useEffect(() => {
    reload();
  }, [filter]);

  return (
    <div className="sheet">
      <h1>复习</h1>
      {filter === "none" ? <p>科目：不归类</p> : null}
      {failure ? <p role="alert">{failure}</p> : null}
      {items === null && failure === "" ? <p role="status">正在读取</p> : null}
      {items !== null && items.length === 0 ? <p>这里还没有复习行</p> : null}
      {items?.map((item) => (
        <div className="subject-line" key={item.id}>
          <span className="name">{item.source ?? "未写来源"}</span>
          <SubjectPicker item={item} subjects={subjects} onChanged={reload} />
        </div>
      ))}
    </div>
  );
}

export function GoalSettings() {
  const nameRef = useRef<HTMLTextAreaElement>(null);
  const dateRef = useRef<HTMLInputElement>(null);
  const [failure, setFailure] = useState("");

  useEffect(() => {
    let alive = true;
    loadGoal()
      .then((goal) => {
        if (!alive || goal === undefined) {
          return;
        }
        if (nameRef.current && nameRef.current.value === "") {
          nameRef.current.value = goal?.name ?? "";
        }
        if (dateRef.current && dateRef.current.value === "") {
          dateRef.current.value = goal?.on ?? "";
        }
      })
      .catch(() => {
        if (alive) {
          setFailure("没能读取目标日期");
        }
      });
    return () => {
      alive = false;
    };
  }, []);

  async function save(goalName: string, goalOn: string) {
    let goal: Awaited<ReturnType<typeof saveGoal>>;
    try {
      goal = await saveGoal(goalName, goalOn);
    } catch (error) {
      setFailure(goalMessage(errorCode(error)));
      return;
    }
    setFailure("");
    if (nameRef.current) {
      nameRef.current.value = goal?.name ?? "";
    }
    if (dateRef.current) {
      dateRef.current.value = goal?.on ?? "";
    }
  }

  return (
    <form
      className="card"
      onSubmit={(event) => {
        event.preventDefault();
        void save(nameRef.current?.value ?? "", dateRef.current?.value ?? "");
      }}
    >
      <fieldset>
        <legend>目标日期</legend>
        <label className="db-field">
          目标名称
          <textarea ref={nameRef} className="subject-name" name="goal_name" aria-label="目标名称" rows={1} />
        </label>
        <label className="db-field">
          目标日期
          <input ref={dateRef} name="goal_on" aria-label="目标日期" inputMode="numeric" />
        </label>
        {failure ? <p role="alert">{failure}</p> : null}
        <div className="dialog-actions">
          <button type="submit" className="primary">
            设定
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => {
              void save("", "");
            }}
          >
            清空
          </button>
        </div>
      </fieldset>
    </form>
  );
}
