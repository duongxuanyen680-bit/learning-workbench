import { useEffect, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { fileContentPath } from "./api";

type Load =
  | { kind: "loading" }
  | { kind: "missing" }
  | { kind: "error" }
  | { kind: "ready"; doc: PDFDocumentProxy; pages: number };

export function PdfView({ fileId, name }: { fileId: string; name: string }) {
  const [load, setLoad] = useState<Load>({ kind: "loading" });
  const [pageNumber, setPageNumber] = useState(1);
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    let cancelled = false;
    const holder: { destroy: (() => Promise<void>) | null } = { destroy: null };
    setLoad({ kind: "loading" });
    setPageNumber(1);
    (async () => {
      try {
        const response = await fetch(fileContentPath(fileId));
        if (cancelled) {
          return;
        }
        if (response.status === 404) {
          setLoad({ kind: "missing" });
          return;
        }
        if (!response.ok) {
          setLoad({ kind: "error" });
          return;
        }
        const data = new Uint8Array(await response.arrayBuffer());
        if (cancelled) {
          return;
        }
        const pdfjs = await import("pdfjs-dist");
        const worker = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
        pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
        // 6.4.299 does not read isEvalSupported. pdf.mjs has no eval; the field stays so the call site still says eval is off. data is our bytes, never a URL.
        const source = {
          data,
          disableRange: true,
          disableStream: true,
          disableAutoFetch: true,
          useWorkerFetch: false,
          useWasm: false,
          isEvalSupported: false,
        };
        const task = pdfjs.getDocument(source);
        holder.destroy = () => task.destroy();
        const doc = await task.promise;
        if (cancelled) {
          await task.destroy();
          return;
        }
        setLoad({ kind: "ready", doc, pages: doc.numPages });
      } catch {
        if (!cancelled) {
          setLoad({ kind: "error" });
        }
      }
    })();
    return () => {
      cancelled = true;
      void holder.destroy?.().catch(() => undefined);
    };
  }, [fileId]);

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

  if (load.kind === "loading") {
    return <p role="status">正在读取</p>;
  }
  if (load.kind === "missing") {
    return <p role="alert">文件已删除</p>;
  }
  if (load.kind === "error") {
    return (
      <p role="alert">
        没能显示 PDF。
        <a className="hit" href={fileContentPath(fileId)} download={name} onMouseDown={(event) => event.stopPropagation()}>
          下载
        </a>
      </p>
    );
  }

  return (
    <div className="pdf-view">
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
