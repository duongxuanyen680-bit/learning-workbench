import { useEffect, useMemo, useRef, useState } from "react";
import { copyKaoyanItemToNote, type KaoyanItem } from "./kaoyan-api";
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

function MarkdownBlock({ source, mode }: { source: string; mode: Mode }) {
  const html = useMemo(() => (mode === "rendered" ? renderKaoyanMarkdown(source) : ""), [source, mode]);
  if (mode === "source") {
    return <pre className="ky-source" data-ky-source>{source}</pre>;
  }
  return <div className="ky-md" data-ky-rendered dangerouslySetInnerHTML={{ __html: html }} />;
}

/** 只读详情抽屉：渲染/源码切换、默认隐藏答案、单向复制到我的笔记。没有任何保存、评级或写回控件。 */
export function KaoyanDrawer({ entry, onClose }: { entry: KaoyanDrawerEntry; onClose: () => void }) {
  const [mode, setMode] = useState<Mode>("rendered");
  const [answerShown, setAnswerShown] = useState(false);
  const [copy, setCopy] = useState<{ kind: "idle" } | { kind: "busy" } | { kind: "done"; id: string } | { kind: "failed" }>({ kind: "idle" });
  const closeRef = useRef<HTMLButtonElement>(null);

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
    <aside className="ky-drawer" role="dialog" aria-modal="false" aria-labelledby="ky-drawer-title" data-ky-drawer>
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
        <ul className="ky-meta" aria-label="条目信息">
          {entry.meta.map((text, index) => (
            <li key={index} className="badge">{text}</li>
          ))}
        </ul>
      ) : null}
      <div className="ky-drawer-tools" role="group" aria-label="显示方式">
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
