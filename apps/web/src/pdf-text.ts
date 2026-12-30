import type { PDFDocumentProxy } from "pdfjs-dist";
import "./pdf-compat.js";

type PdfLoadingTask = {
  destroy: () => Promise<void>;
  promise: Promise<PDFDocumentProxy>;
};

type TextPhase = "pending" | "done" | "scanned" | "failed" | "none";

export const PDF_TEXT_INDEXED = "workbench:pdf-text-indexed";

const inflight = new Map<string, Promise<void>>();

function start(fileId: string, run: () => Promise<void>): { promise: Promise<void>; owns: boolean } {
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

export async function extractPdfText(doc: PDFDocumentProxy): Promise<string> {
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

function textPath(fileId: string): string {
  return `/api/files/${encodeURIComponent(fileId)}/text`;
}

async function postPlain(fileId: string, text: string): Promise<void> {
  const response = await fetch(textPath(fileId), {
    method: "POST",
    headers: { "content-type": "text/plain;charset=utf-8" },
    body: text,
  });
  await response.body?.cancel();
  if (!response.ok) {
    throw new Error("text");
  }
}

async function postFailed(fileId: string): Promise<void> {
  const response = await fetch(textPath(fileId), {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ failed: true }),
  });
  await response.body?.cancel();
}

async function postDocumentText(fileId: string, doc: PDFDocumentProxy): Promise<void> {
  const text = await extractPdfText(doc);
  await postPlain(fileId, text);
  if (text.trim()) window.dispatchEvent(new Event(PDF_TEXT_INDEXED));
}

export function readPdfTextState(fileId: string): Promise<TextPhase | null> {
  return fetch(textPath(fileId)).then(async (response) => {
    if (response.status === 404) {
      await response.body?.cancel();
      return null;
    }
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error("text");
    }
    const body: unknown = await response.json();
    if (typeof body !== "object" || body === null || !("state" in body)) {
      throw new Error("text");
    }
    const state = (body as { state: unknown }).state;
    if (state === "pending" || state === "done" || state === "scanned" || state === "failed" || state === "none") {
      return state;
    }
    throw new Error("text");
  });
}

export function indexPdfBytes(fileId: string, data: ArrayBuffer): Promise<void> {
  return start(fileId, async () => {
    let task: PdfLoadingTask | null = null;
    try {
      task = await loadPdfDocument(new Uint8Array(data));
      const doc = await task.promise;
      await postDocumentText(fileId, doc);
    } catch {
      await postFailed(fileId).catch(() => undefined);
    } finally {
      await task?.destroy().catch(() => undefined);
    }
  }).promise;
}

export function indexPdfDocument(fileId: string, doc: PDFDocumentProxy): { promise: Promise<void>; ownsDoc: boolean } {
  const job = start(fileId, async () => {
    try {
      await postDocumentText(fileId, doc);
    } catch {
      await postFailed(fileId).catch(() => undefined);
    }
  });
  return { promise: job.promise, ownsDoc: job.owns };
}

export function reportPdfTextFailed(fileId: string): Promise<void> {
  return start(fileId, () => postFailed(fileId).catch(() => undefined)).promise;
}
