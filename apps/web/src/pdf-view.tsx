import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { fileContentPath } from "./api";
import { indexPdfDocument, loadPdfDocument, readPdfTextState, reportPdfTextFailed } from "./pdf-text";

type Load =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "error" }
  | { kind: "ready"; doc: PDFDocumentProxy; pages: number };

type TextPhase = "loading" | "pending" | "done" | "scanned" | "failed";

function PdfTextNote({ name, phase, onRetry }: { name: string; phase: TextPhase; onRetry: () => void }) {
  if (phase === "loading" || phase === "done") {
    return null;
  }
  const sentence = phase === "scanned" ? "扫描件，暂不能搜索" : phase === "failed" ? "未抽取，可重试" : "这份 PDF 的文字还没进搜索";
  return (
    <p className="pdf-text-note" role="status">
      <span>{name}</span>
      <span>{sentence}</span>
      {phase === "failed" ? (
        <button type="button" className="ghost hit" onMouseDown={(event) => event.stopPropagation()} onClick={onRetry}>
          重试
        </button>
      ) : null}
    </p>
  );
}

export function PdfView({ fileId, name }: { fileId: string; name: string }) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [textPhase, setTextPhase] = useState<TextPhase>("loading");
  const [pageNumber, setPageNumber] = useState(1);
  const [attempt, setAttempt] = useState(0);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let cancelled = false;
    const holder: { destroy: (() => Promise<void>) | null } = { destroy: null };
    setLoad({ kind: "loading" });
    setTextPhase("loading");
    setPageNumber(1);
    (async () => {
      try {
        const response = await fetch(fileContentPath(fileId));
        if (cancelled) {
          return;
        }
        if (response.status === 404) {
          await response.body?.cancel();
          setLoad({ kind: "missing" });
          return;
        }
        if (!response.ok) {
          await response.body?.cancel();
          setLoad({ kind: "error" });
          setTextPhase("failed");
          void reportPdfTextFailed(fileId);
          return;
        }
        const data = new Uint8Array(await response.arrayBuffer());
        if (cancelled) {
          return;
        }
        const task = await loadPdfDocument(data);
        holder.destroy = () => task.destroy();
        const doc = await task.promise;
        if (cancelled) {
          await task.destroy();
          return;
        }
        const state = await readPdfTextState(fileId);
        if (cancelled) {
          await task.destroy();
          return;
        }
        const settled = state === "done" || state === "scanned" || state === "failed";
        setTextPhase(settled ? state : "pending");
        const job = settled ? null : indexPdfDocument(fileId, doc);
        holder.destroy = async () => {
          if (job?.ownsDoc) {
            await job.promise.catch(() => undefined);
          }
          await task.destroy();
        };
        setLoad({ kind: "ready", doc, pages: doc.numPages });
        if (!job) {
          return;
        }
        await job.promise;
        if (cancelled) {
          return;
        }
        const next = await readPdfTextState(fileId);
        if (cancelled) {
          return;
        }
        setTextPhase(next === "done" || next === "scanned" || next === "failed" ? next : "pending");
      } catch {
        if (!cancelled) {
          setLoad({ kind: "error" });
          setTextPhase("failed");
          void reportPdfTextFailed(fileId);
          await holder.destroy?.().catch(() => undefined);
          holder.destroy = null;
        }
      }
    })();
    return () => {
      cancelled = true;
      void holder.destroy?.().catch(() => undefined);
    };
  }, [fileId, attempt]);

  useEffect(() => {
    if (load.kind !== "ready") {
      return;
    }
    const doc = load.doc;
    let cancelled = false;
    let renderTask: { cancel: () => void; promise: Promise<unknown> } | null = null;
    (async () => {
      try {
        const pdfPage = await doc.getPage(pageNumber);
        if (cancelled) {
          return;
        }
        const canvas = canvasRef.current;
        const context = canvas?.getContext("2d");
        if (!canvas || !context) {
          return;
        }
        const viewport = pdfPage.getViewport({ scale: 1.25 });
        canvas.width = Math.floor(viewport.width);
        canvas.height = Math.floor(viewport.height);
        renderTask = pdfPage.render({ canvas, canvasContext: context, viewport });
        await renderTask.promise;
      } catch {
        if (!cancelled) {
          setLoad({ kind: "error" });
        }
      }
    })();
    return () => {
      cancelled = true;
      renderTask?.cancel();
    };
  }, [load, pageNumber]);

  const note = <PdfTextNote name={name} phase={textPhase} onRetry={() => setAttempt((current) => current + 1)} />;

  if (load.kind === "loading") {
    return <p role="status" className="loading">正在读取</p>;
  }
  if (load.kind === "missing") {
    return <p role="alert">文件已删除</p>;
  }
  if (load.kind === "error") {
    return (
      <>
        {note}
        <p role="alert">
          没能显示 PDF。
          <a className="hit" href={fileContentPath(fileId)} download={name} onMouseDown={(event) => event.stopPropagation()}>
            下载
          </a>
        </p>
      </>
    );
  }

  return (
    <div className="pdf-view">
      {note}
      <canvas ref={canvasRef} role="img" aria-label={`${name} 第 ${pageNumber} 页`} />
      <div className="pdf-pager">
        <button type="button" className="ghost hit" disabled={pageNumber <= 1} onMouseDown={(event) => event.stopPropagation()} onClick={() => setPageNumber((current) => Math.max(1, current - 1))}>
          上一页
        </button>
        <span className="num">第 {pageNumber} 页</span>
        <button
          type="button"
          className="ghost hit"
          disabled={pageNumber >= load.pages}
          onMouseDown={(event) => event.stopPropagation()}
          onClick={() => setPageNumber((current) => Math.min(load.pages, current + 1))}
        >
          下一页
        </button>
      </div>
    </div>
  );
}
