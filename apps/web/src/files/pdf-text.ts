import type { PDFDocumentProxy } from "pdfjs-dist";
import { markFileTextFailed, saveFileText } from "../api/files";
import "./pdf-compat.js";

type PdfLoadingTask = {
  destroy: () => Promise<void>;
  promise: Promise<PDFDocumentProxy>;
};

export const PDF_TEXT_INDEXED = "workbench:pdf-text-indexed";

const inflight = new Map<string, Promise<void>>();

function startOnce(fileId: string, run: () => Promise<void>): { promise: Promise<void>; owns: boolean } {
  const existing = inflight.get(fileId);
  if (existing) {
    return { promise: existing, owns: false };
  }
  const promise = run().finally(() => {
    if (inflight.get(fileId) === promise) {
      inflight.delete(fileId);
    }
  });
  inflight.set(fileId, promise);
  return { promise, owns: true };
}

async function loadPdfjs() {
  const pdfjs = await import("pdfjs-dist");
  const worker = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
  pdfjs.GlobalWorkerOptions.workerSrc = worker.default;
  return pdfjs;
}

function pdfDocumentOptions(data: Uint8Array) {
  return {
    data,
    disableRange: true,
    disableStream: true,
    disableAutoFetch: true,
    useWorkerFetch: false,
    useWasm: false,
    isEvalSupported: false,
    cMapUrl: "/pdfjs/cmaps/",
    cMapPacked: true,
    standardFontDataUrl: "/pdfjs/standard_fonts/",
    wasmUrl: "/pdfjs/wasm/",
  };
}

export async function loadPdfDocument(data: Uint8Array): Promise<PdfLoadingTask> {
  const pdfjs = await loadPdfjs();
  return pdfjs.getDocument(pdfDocumentOptions(data));
}

async function yieldToMain(): Promise<void> {
  const scheduler = (globalThis as { scheduler?: { yield?: () => Promise<void> } }).scheduler;
  if (typeof scheduler?.yield === "function") {
    await scheduler.yield();
    return;
  }
  await new Promise<void>((resolve) => {
    setTimeout(resolve, 0);
  });
}

async function extractPdfText(doc: PDFDocumentProxy): Promise<string> {
  const pages: string[] = [];
  for (let number = 1; number <= doc.numPages; number += 1) {
    const page = await doc.getPage(number);
    const content = await page.getTextContent();
    let text = "";
    for (const item of content.items) {
      if (!("str" in item) || typeof item.str !== "string") {
        continue;
      }
      text += item.str;
      if ("hasEOL" in item && item.hasEOL) {
        text += "\n";
      }
    }
    pages.push(text);
    await yieldToMain();
  }
  return pages.join("\n");
}

async function postDocumentText(fileId: string, doc: PDFDocumentProxy): Promise<void> {
  const text = await extractPdfText(doc);
  await saveFileText(fileId, text);
  if (text.trim()) window.dispatchEvent(new Event(PDF_TEXT_INDEXED));
}

export function indexPdfBytes(fileId: string, data: ArrayBuffer): Promise<void> {
  return startOnce(fileId, async () => {
    let task: PdfLoadingTask | null = null;
    try {
      task = await loadPdfDocument(new Uint8Array(data));
      const doc = await task.promise;
      await postDocumentText(fileId, doc);
    } catch {
      await markFileTextFailed(fileId).catch(() => undefined);
    } finally {
      await task?.destroy().catch(() => undefined);
    }
  }).promise;
}

export function indexPdfDocument(fileId: string, doc: PDFDocumentProxy): { promise: Promise<void>; ownsDoc: boolean } {
  const job = startOnce(fileId, async () => {
    try {
      await postDocumentText(fileId, doc);
    } catch {
      await markFileTextFailed(fileId).catch(() => undefined);
    }
  });
  return { promise: job.promise, ownsDoc: job.owns };
}

export function reportPdfTextFailed(fileId: string): Promise<void> {
  return startOnce(fileId, () => markFileTextFailed(fileId).catch(() => undefined)).promise;
}
