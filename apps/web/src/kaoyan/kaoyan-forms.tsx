// 向台账写入的表单。
import type { KaoyanModel } from "../api/kaoyan-model";
import type { KaoyanDrawerEntry } from "./kaoyan-drawer";
import { useState, useMemo } from "react";
import { postKaoyanAction } from "../api/kaoyan";
import { parseVocabLines, normalizeWord } from "./kaoyan-vocab-entry";
import { useWriteback, WriteFeedback } from "./use-writeback";
import { VOCAB_ENTRY_LIMIT } from "@workbench/desktop-contract";

export function WeeklySection({
  model,
  onOpen,
  onModel,
}: {
  model: KaoyanModel;
  onOpen: (entry: KaoyanDrawerEntry, trigger: HTMLButtonElement) => void;
  onModel: (model: KaoyanModel) => void;
}) {
  const weekly = model.weekly;
  const { state, run, disabled } = useWriteback(model, onModel);

  return (
    <section className="card ky-weekly" id="weekly-practice" tabIndex={-1} data-ky-weekly>
      <h2>周复盘</h2>
      <div className="ky-write-actions">
        <button type="button" className="ghost hit" disabled={disabled} data-ky-weekly-build
          onClick={() => void run(() => postKaoyanAction(model, "weekly-build", {}), () => "已生成本周练习")}>
          生成本周练习
        </button>
        <WriteFeedback state={state} />
      </div>
      <p className="note">
        冷却期 {weekly.cooldown_days} 天{weekly.status !== "ok" ? "，状态：" + weekly.status : ""}
      </p>
      {weekly.sheets.length === 0 ? <p className="note">还没有周复盘卷</p> : null}
      {weekly.sheets.map((sheet) => (
        <details key={sheet.id} className="ky-weekly-sheet">
          <summary>
            <span className="ky-num">{sheet.date}</span> 共 {sheet.total} 题{sheet.status !== "valid" ? "（有提示）" : ""}
          </summary>
          {sheet.issues.length > 0 ? <p className="note">{sheet.issues.join("；")}</p> : null}
          <ul className="ky-list">
            {sheet.practice_items.map((item, index) => (
              <li key={item.uid || index}>
                <button
                  type="button"
                  className="ky-row-button"
                  onClick={(event) =>
                    onOpen({
                      key: sheet.id + ":" + (item.uid || String(index)),
                      title: item.title || "周复盘题",
                      subjectLabel: "周复盘 " + sheet.date + (item.section ? " / " + item.section : ""),
                      meta: [],
                      stem: item.prompt,
                      body: item.answer_note,
                      bodyLabel: "答案",
                    }, event.currentTarget)
                  }
                >
                  {item.title || item.uid}
                </button>
              </li>
            ))}
          </ul>
        </details>
      ))}
      <h3>冷却中的题</h3>
      {weekly.cooldown.length === 0 ? (
        <p className="note">当前没有处于冷却期的题</p>
      ) : (
        <ul className="ky-list" data-ky-cooldown>
          {weekly.cooldown.map((row) => (
            <li key={row.uid}>
              <span>{row.uid}</span>
              <span className="note ky-num">
                {row.generated_date} 入选，{row.release_date} 释放
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

// ---------- 技能题库内的受控写回表单 ----------

const POLITICS_FIELDS: { key: string; label: string; options?: string[]; type?: "date" | "number" }[] = [
  { key: "batch_id", label: "批次（留空自动生成）" },
  { key: "source_version", label: "资料版本 source_version" },
  { key: "source", label: "来源 source" },
  { key: "source_chapter", label: "章节 source_chapter" },
  { key: "subject", label: "科目 subject", options: ["马原", "毛中特", "新思想", "史纲", "思修法基", "时政"] },
  { key: "qtype", label: "题型 qtype", options: ["单选", "多选"] },
  { key: "question_no", label: "题号 question_no", type: "number" },
  { key: "mapped_unit", label: "对应单元 mapped_unit" },
  { key: "confirmed_concept", label: "确认考点 confirmed_concept" },
  {
    key: "performance",
    label: "作答表现 performance",
    options: ["单选误选", "多选漏选", "多选错选", "多选漏且错", "蒙对", "犹豫后对", "确定做对"],
  },
  { key: "root_cause", label: "根因 root_cause" },
  { key: "my_answer", label: "我的答案 my_answer" },
  { key: "correct_answer", label: "正确答案 correct_answer" },
  { key: "lesson", label: "教训 lesson" },
  { key: "seen_date", label: "作答日期 seen_date", type: "date" },
  { key: "attempt_type", label: "作答类型 attempt_type", options: ["initial", "redo"] },
  { key: "redo_status", label: "重做结果 redo_status（仅 redo）", options: ["", "重做已对", "重做仍错"] },
  { key: "evidence_paths", label: "证据路径 evidence_paths" },
];

export function VocabEntryForm({ model, onModel }: { model: KaoyanModel; onModel: (model: KaoyanModel) => void }) {
  const [text, setText] = useState("");
  const [source, setSource] = useState("");
  const { state, run, reset, disabled } = useWriteback(model, onModel);
  const { entries, invalid } = useMemo(() => parseVocabLines(text), [text]);
  const known = new Set((model.tables.vocab ?? []).map((item) => normalizeWord(item.title)));
  const tooMany = entries.length > VOCAB_ENTRY_LIMIT;

  function submit(event: { preventDefault: () => void }) {
    event.preventDefault();
    // 失败保留用户输入。
    void run(
      () => postKaoyanAction(model, "vocab-upsert", { records: entries.map((entry) => ({ ...entry, source: source.trim() })) }),
      () => {
        setText("");
        return "已录入 " + entries.length + " 行，可以到「今天」开始复习";
      },
      "这些词和释义已在词表中",
    );
  }

  return (
    <form className="card ky-write" aria-label="批量录入难词" data-ky-vocab-form onSubmit={submit}>
      <h2>批量录入难词</h2>
      <label className="ky-write-field">
        <span>每行一个词，例如 yield v. 让步；产生</span>
        <textarea rows={6} value={text} disabled={disabled} data-ky-vocab-lines
          onChange={(event) => { setText(event.currentTarget.value); reset(); }} />
      </label>
      <label className="ky-write-field">
        <span>来源（可选）</span>
        <input type="text" value={source} disabled={disabled} placeholder="例如 2024 Text 1" data-ky-vocab-source
          onChange={(event) => setSource(event.currentTarget.value)} />
      </label>
      {invalid.length ? (
        <p role="alert" data-ky-vocab-invalid>第 {invalid.slice(0, 10).join("、")} 行{invalid.length > 10 ? "等 " + invalid.length + " 行" : ""}没认出词和释义，改好后才能录入</p>
      ) : null}
      {tooMany ? <p role="alert">一次最多录入 {VOCAB_ENTRY_LIMIT} 个词，请分批</p> : null}
      {entries.length ? (
        <div className="ky-table-wrap ky-entry-preview">
          <table className="ky-table" data-ky-vocab-preview>
            <thead><tr><th scope="col">词</th><th scope="col">词性</th><th scope="col">释义</th></tr></thead>
            <tbody>
              {entries.map((entry, index) => (
                <tr key={index}>
                  <td>{entry.word}{known.has(entry.word) ? <span className="note"> 已有，只补充</span> : null}</td>
                  <td>{entry.pos}</td>
                  <td>{entry.meaning}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <p className="note">新词当天就会进入复习。已有的词只补充释义、词性和来源，掌握等级、次数和复习日期不变。</p>
      <div className="ky-write-actions">
        <button type="submit" className="ghost hit" disabled={disabled || !entries.length || invalid.length > 0 || tooMany} data-ky-vocab-submit>
          {entries.length ? "录入 " + entries.length + " 行" : "录入"}
        </button>
        <WriteFeedback state={state} />
      </div>
    </form>
  );
}

export function PoliticsUpsertForm({ model, onModel }: { model: KaoyanModel; onModel: (model: KaoyanModel) => void }) {
  // 下拉框显示的默认值就是提交值。
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(POLITICS_FIELDS.filter((field) => field.options).map((field) => [field.key, field.options?.[0] ?? ""])),
  );
  const [confirmed, setConfirmed] = useState(false);
  const { state, run, refuse, disabled } = useWriteback(model, onModel);

  function submit(event: { preventDefault: () => void }) {
    event.preventDefault();
    if (!confirmed) {
      refuse("未确认的诊断不能写入");
      return;
    }
    const record: Record<string, unknown> = { confirmed: true, batch_id: crypto.randomUUID() };
    for (const field of POLITICS_FIELDS) {
      const value = (values[field.key] ?? "").trim();
      if (value === "") continue;
      record[field.key] = field.type === "number" && /^\d+$/.test(value) ? Number(value) : value;
    }
    // 失败保留用户输入。
    void run(() => postKaoyanAction(model, "politics-upsert", { records: [record] }), () => {
      setValues((prev) => ({ ...prev, batch_id: "", question_no: "" }));
      setConfirmed(false);
      return "已写入政治记录";
    });
  }

  return (
    <form className="card ky-write" aria-label="政治诊断入库" data-ky-politics-form onSubmit={submit}>
      <h2>政治诊断入库</h2>
      <div className="ky-write-grid">
        {POLITICS_FIELDS.map((field) => (
          <label key={field.key} className="ky-write-field">
            <span>{field.label}</span>
            {field.options ? (
              <select
                value={values[field.key] ?? field.options[0]}
                disabled={disabled}
                data-ky-pol={field.key}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setValues((prev) => ({ ...prev, [field.key]: value }));
                }}
              >
                {field.options.map((option) => (
                  <option key={option} value={option}>
                    {option === "" ? "（空）" : option}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type={field.type ?? "text"}
                value={values[field.key] ?? ""}
                disabled={disabled}
                data-ky-pol={field.key}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setValues((prev) => ({ ...prev, [field.key]: value }));
                }}
              />
            )}
          </label>
        ))}
      </div>
      <label className="ky-check hit">
        <input type="checkbox" checked={confirmed} disabled={disabled} data-ky-pol-confirmed onChange={(event) => setConfirmed(event.currentTarget.checked)} />
        我已确认这条诊断
      </label>
      <div className="ky-write-actions">
        <button type="submit" className="ghost hit" disabled={disabled} data-ky-pol-submit>
          写入政治记录
        </button>
        <WriteFeedback state={state} />
      </div>
    </form>
  );
}

export function MathManifestForm({ model, onModel }: { model: KaoyanModel; onModel: (model: KaoyanModel) => void }) {
  const [manifest, setManifest] = useState<{ name: string; value: unknown } | null>(null);
  const { state, run, refuse, reset, disabled } = useWriteback(model, onModel);

  async function pick(file: File | undefined) {
    setManifest(null);
    if (!file) return;
    try {
      const value: unknown = JSON.parse(await file.text());
      setManifest({ name: file.name, value });
      reset();
    } catch {
      refuse("所选文件不是有效的 JSON：" + file.name);
    }
  }

  function submit() {
    if (!manifest) return;
    // 只发送解析后的 JSON 内容，不发送本地路径。
    void run(() => postKaoyanAction(model, "math-manifest", { manifest: manifest.value }), () => "已写回数学清单");
  }

  return (
    <section className="card ky-write" aria-label="数学清单写回" data-ky-math-form>
      <h2>数学清单写回</h2>
      <label className="ky-write-field">
        <span>选择 manifest JSON 文件</span>
        <input
          type="file"
          accept="application/json"
          disabled={disabled}
          data-ky-math-file
          onChange={(event) => void pick(event.currentTarget.files?.[0])}
        />
      </label>
      {manifest ? <p className="note" data-ky-math-picked>已读取 {manifest.name}</p> : null}
      <div className="ky-write-actions">
        <button type="button" className="ghost hit" disabled={disabled || manifest === null} data-ky-math-submit onClick={submit}>
          提交数学清单
        </button>
        <WriteFeedback state={state} />
      </div>
    </section>
  );
}
