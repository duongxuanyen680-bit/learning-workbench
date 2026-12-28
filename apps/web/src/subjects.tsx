import { useLeave, useSheet } from "./motion";
import { useEffect, useRef, useState, type FormEvent } from "react";

type Paint = { mode: "auto"; swatch: string } | { mode: "manual"; swatch: string } | { mode: "default" };

type SubjectRow = {
  id: string;
  name: string;
  colorSeq: number;
  paint: Paint;
  itemCount: number;
};

type Listed = {
  subjects: SubjectRow[];
  uncategorizedCount: number;
};

type ReviewRow = {
  id: string;
  source: string | null;
  subjectId: string | null;
};

type GoalFields = {
  name: string;
  on: string;
};

const COLOR_KEYS = ["brown", "red", "orange", "yellow", "green", "blue"] as const;
const MANUAL = [...COLOR_KEYS, "gray"] as const;

const COLOR_LABEL: Record<(typeof MANUAL)[number], string> = {
  brown: "棕色",
  red: "红色",
  orange: "橙色",
  yellow: "黄色",
  green: "绿色",
  blue: "蓝色",
  gray: "灰色",
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isManual(value: string): value is (typeof MANUAL)[number] {
  return MANUAL.some((key) => key === value);
}

function autoKey(seq: number): (typeof COLOR_KEYS)[number] {
  const index = ((seq % 6) + 6) % 6;
  return COLOR_KEYS[index] ?? "brown";
}

function chipClass(swatch: string): string {
  if (isManual(swatch)) {
    return `subject-swatch subject-${swatch}`;
  }
  return "subject-swatch subject-default";
}

function paintClass(paint: Paint, seq: number): string {
  if (paint.mode === "default") {
    return "subject-swatch subject-default";
  }
  return chipClass(paint.swatch === "" ? autoKey(seq) : paint.mode === "auto" ? autoKey(seq) : paint.swatch);
}

function readPaint(value: unknown): Paint | null {
  if (!isRecord(value) || typeof value.mode !== "string") {
    return null;
  }
  if (value.mode === "default") {
    return { mode: "default" };
  }
  if ((value.mode === "auto" || value.mode === "manual") && typeof value.swatch === "string") {
    return { mode: value.mode, swatch: value.swatch };
  }
  return null;
}

function readSubject(value: unknown): SubjectRow | null {
  if (!isRecord(value)) {
    return null;
  }
  const paint = readPaint(value.paint);
  if (
    typeof value.id !== "string" ||
    typeof value.name !== "string" ||
    typeof value.colorSeq !== "number" ||
    typeof value.itemCount !== "number" ||
    paint === null
  ) {
    return null;
  }
  return { id: value.id, name: value.name, colorSeq: value.colorSeq, paint, itemCount: value.itemCount };
}

function readListed(value: unknown): Listed | null {
  if (!isRecord(value) || !Array.isArray(value.subjects) || typeof value.uncategorizedCount !== "number") {
    return null;
  }
  const subjects: SubjectRow[] = [];
  for (const item of value.subjects) {
    const row = readSubject(item);
    if (row === null) {
      return null;
    }
    subjects.push(row);
  }
  return { subjects, uncategorizedCount: value.uncategorizedCount };
}

function readReview(value: unknown): ReviewRow[] | null {
  if (!isRecord(value) || !Array.isArray(value.items)) {
    return null;
  }
  const items: ReviewRow[] = [];
  for (const item of value.items) {
    if (!isRecord(item) || typeof item.id !== "string") {
      return null;
    }
    const source = item.source;
    const subjectId = item.subjectId;
    if ((source !== null && typeof source !== "string") || (subjectId !== null && typeof subjectId !== "string")) {
      return null;
    }
    items.push({
      id: item.id,
      source,
      subjectId,
    });
  }
  return items;
}

function readGoal(value: unknown): GoalFields | null | undefined {
  if (!isRecord(value) || !("goal" in value)) {
    return undefined;
  }
  if (value.goal === null) {
    return null;
  }
  if (!isRecord(value.goal) || typeof value.goal.name !== "string" || typeof value.goal.on !== "string") {
    return undefined;
  }
  return { name: value.goal.name, on: value.goal.on };
}

function readMoved(value: unknown): number | null {
  if (!isRecord(value) || typeof value.movedCount !== "number") {
    return null;
  }
  return value.movedCount;
}

async function readCode(response: Response): Promise<string> {
  const body: unknown = await response.json();
  if (!isRecord(body) || !isRecord(body.error) || typeof body.error.code !== "string") {
    return "";
  }
  return body.error.code;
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

async function loadSubjects(): Promise<Listed> {
  const response = await fetch("/api/review/subjects");
  if (!response.ok) {
    throw new Error("load");
  }
  const listed = readListed(await response.json());
  if (listed === null) {
    throw new Error("load");
  }
  return listed;
}

function DeleteDialog({
  subject,
  onClose,
  onFinished,
}: {
  subject: SubjectRow;
  onClose: () => void;
  onFinished: (notice: string | null) => void;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const sheet = useSheet(ref);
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
    const path = filled
      ? `/api/review/subjects/${encodeURIComponent(subject.id)}?moveTo=none`
      : `/api/review/subjects/${encodeURIComponent(subject.id)}`;
    const response = await fetch(path, { method: "DELETE" });
    if (response.status === 404) {
      onFinished(null);
      return;
    }
    if (!response.ok) {
      onFinished(null);
      return;
    }
    const moved = readMoved(await response.json());
    if (moved === null) {
      onFinished(null);
      return;
    }
    onFinished(moved === 0 ? "科目已删除，没有需要移动的复习行" : `已将 ${moved} 条复习行移到不归类`);
  }

  return (
    <dialog
      ref={sheet}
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
  row: SubjectRow;
  onChanged: () => void;
  onError: (code: string) => void;
  onDelete: (row: SubjectRow) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [menu, setMenu] = useState(false);
  const rootRef = useRef<HTMLDivElement>(null);
  const popover = useLeave<HTMLDivElement>(undefined, "menu");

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
    const response = await fetch(`/api/review/subjects/${encodeURIComponent(row.id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!response.ok) {
      onError(await readCode(response));
      return;
    }
    setEditing(false);
    onChanged();
  }

  async function paint(color: string | null) {
    const response = await fetch(`/api/review/subjects/${encodeURIComponent(row.id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ color }),
    });
    if (!response.ok) {
      onError(await readCode(response));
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
        <div ref={popover} className="db-pop subject-pop" role="menu" aria-label="改色">
          <button type="button" role="menuitem" onClick={() => void paint(null)}>
            <span className={chipClass(autoKey(row.colorSeq))} aria-hidden="true" />
            恢复自动
          </button>
          {COLOR_KEYS.map((key) => (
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
  const [listed, setListed] = useState<Listed | null>(null);
  const [failure, setFailure] = useState("");
  const [notice, setNotice] = useState("");
  const [pending, setPending] = useState<SubjectRow | null>(null);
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
    const response = await fetch("/api/review/subjects", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ name }),
    });
    if (!response.ok) {
      setNotice("");
      setFailure(subjectMessage(await readCode(response)));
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
      {listed === null && failure === "" ? <p role="status" className="loading">正在读取</p> : null}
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
  item: ReviewRow;
  subjects: SubjectRow[];
  onChanged: () => void;
}) {
  const [open, setOpen] = useState(false);
  const buttonRef = useRef<HTMLButtonElement>(null);
  const popover = useLeave<HTMLDivElement>(undefined, "menu");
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
    const response = await fetch(`/api/review/items/${encodeURIComponent(item.id)}`, {
      method: "PATCH",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subjectId }),
    });
    setOpen(false);
    if (response.ok) {
      onChanged();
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
        <div ref={popover} className="db-pop subject-pop subject-pop-end" role="listbox" aria-label="选择科目">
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
  const [items, setItems] = useState<ReviewRow[] | null>(null);
  const [subjects, setSubjects] = useState<SubjectRow[]>([]);
  const [failure, setFailure] = useState("");

  function reload() {
    const query = filter === "none" ? "/api/review/items?subject=none" : "/api/review/items";
    Promise.all([fetch(query), fetch("/api/review/subjects")])
      .then(async ([itemResponse, subjectResponse]) => {
        if (!itemResponse.ok || !subjectResponse.ok) {
          throw new Error("load");
        }
        const nextItems = readReview(await itemResponse.json());
        const listed = readListed(await subjectResponse.json());
        if (nextItems === null || listed === null) {
          throw new Error("load");
        }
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
      {items === null && failure === "" ? <p role="status" className="loading">正在读取</p> : null}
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
    fetch("/api/settings/goal")
      .then(async (response) => {
        if (!response.ok) {
          throw new Error("load");
        }
        const goal = readGoal(await response.json());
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
    const response = await fetch("/api/settings/goal", {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ goal_name: goalName, goal_on: goalOn }),
    });
    if (!response.ok) {
      setFailure(goalMessage(await readCode(response)));
      return;
    }
    setFailure("");
    const goal = readGoal(await response.json());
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
