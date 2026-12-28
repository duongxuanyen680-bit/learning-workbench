import { MAX_FILE_BYTES } from "@workbench/domain";
import { useCallback, useRef, useState } from "react";
import { ReserveError, fileContentPath, reserveFile } from "./api";
import { indexPdfBytes } from "./pdf-text";

export const TYPE_REJECT = "不支持这种文件。PDF、图片、Office、Markdown 和 txt 可以上传。";
export const SIZE_REJECT = "这个文件超过 100MB，没有上传。";
export const QUOTA_REJECT = "空间已经用满 5GB，没有上传。";
export const MAGIC_REJECT = "文件内容和类型对不上，没有上传。";
export const NETWORK_REJECT = "没能上传。文件还在你这边，可以再试。";
export const EMPTY_REJECT = "这个文件是空的，没有上传。";

export type FileBlockType = "imageBlock" | "pdfBlock" | "fileBlock";

type Kind = {
  extensions: readonly string[];
  contentType: string;
  blockType: FileBlockType;
  label: string;
};

const KINDS: readonly Kind[] = [
  { extensions: ["png"], contentType: "image/png", blockType: "imageBlock", label: "图片" },
  { extensions: ["jpg", "jpeg"], contentType: "image/jpeg", blockType: "imageBlock", label: "图片" },
  { extensions: ["gif"], contentType: "image/gif", blockType: "imageBlock", label: "图片" },
  { extensions: ["webp"], contentType: "image/webp", blockType: "imageBlock", label: "图片" },
  { extensions: ["pdf"], contentType: "application/pdf", blockType: "pdfBlock", label: "PDF" },
  {
    extensions: ["docx"],
    contentType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    blockType: "fileBlock",
    label: "Word",
  },
  {
    extensions: ["pptx"],
    contentType: "application/vnd.openxmlformats-officedocument.presentationml.presentation",
    blockType: "fileBlock",
    label: "演示",
  },
  {
    extensions: ["xlsx"],
    contentType: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    blockType: "fileBlock",
    label: "表格",
  },
  { extensions: ["md", "markdown"], contentType: "text/markdown", blockType: "fileBlock", label: "Markdown" },
  { extensions: ["txt"], contentType: "text/plain", blockType: "fileBlock", label: "文本" },
];

const BY_TYPE = new Map(KINDS.map((kind) => [kind.contentType, kind]));

export type ClassifiedFile = {
  name: string;
  contentType: string;
  blockType: FileBlockType;
};

export type ReadyUpload = ClassifiedFile & { id: string };

export type UploadJob = {
  id: string;
  name: string;
  phase: "queued" | "uploading" | "failed";
  progress: number;
  message: string | null;
};

export type UploadOptions = {
  replaceId?: string;
  blockType?: FileBlockType;
};

function extensionOf(name: string): string {
  const base = name.split(/[/\\]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0 || dot === base.length - 1) {
    return "";
  }
  return base.slice(dot + 1).toLowerCase();
}

function cleanName(value: string, contentType: string): string {
  let name = "";
  for (const char of value.split(/[/\\]/).pop() ?? "") {
    const code = char.codePointAt(0) ?? 0;
    if (code <= 31 || code === 127 || (code >= 128 && code <= 159)) {
      continue;
    }
    name += char;
  }
  const chars = Array.from(name);
  if (chars.length > 200) {
    name = chars.slice(0, 200).join("");
  }
  if (name.trim() === "") {
    const kind = BY_TYPE.get(contentType);
    const ext = kind?.extensions[0] ?? "bin";
    return `未命名.${ext}`;
  }
  return name;
}

export function fileKindLabel(contentType: string): string {
  return BY_TYPE.get(contentType)?.label ?? "文件";
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 1024) {
    return `${Math.max(0, Math.round(bytes))} B`;
  }
  if (bytes < 1024 * 1024) {
    const value = bytes / 1024;
    return `${value >= 10 ? Math.round(value) : value.toFixed(1)} KB`;
  }
  const value = bytes / (1024 * 1024);
  return `${value >= 10 ? Math.round(value) : value.toFixed(1)} MB`;
}

export function classifyFile(file: File): ClassifiedFile | { message: string } {
  if (file.size > MAX_FILE_BYTES) {
    return { message: SIZE_REJECT };
  }
  if (file.size < 1) {
    return { message: EMPTY_REJECT };
  }
  const extension = extensionOf(file.name);
  const kind = KINDS.find((item) => item.extensions.includes(extension)) ?? BY_TYPE.get(file.type);
  if (!kind) {
    return { message: TYPE_REJECT };
  }
  return {
    name: cleanName(file.name, kind.contentType),
    contentType: kind.contentType,
    blockType: kind.blockType,
  };
}

export function messageForUploadFailure(status: number, message: string): string {
  if (message === "Storage quota exceeded") {
    return QUOTA_REJECT;
  }
  if (message === "File is larger than 100MB") {
    return SIZE_REJECT;
  }
  if (message === "File type is not allowed") {
    return TYPE_REJECT;
  }
  if (message === "File contents do not match its type") {
    return MAGIC_REJECT;
  }
  if (message === "byteCount must be an integer from 1 to 100MB") {
    return EMPTY_REJECT;
  }
  if (status === 0 || status >= 500 || message === "network") {
    return NETWORK_REJECT;
  }
  return NETWORK_REJECT;
}

function readXhrMessage(xhr: XMLHttpRequest): string {
  try {
    const body: unknown = JSON.parse(xhr.responseText);
    if (typeof body === "object" && body !== null && "error" in body) {
      const detail = body.error;
      if (typeof detail === "object" && detail !== null && "message" in detail && typeof detail.message === "string") {
        return detail.message;
      }
    }
  } catch {
    return "";
  }
  return "";
}

function putBytes(path: string, file: File, onProgress: (value: number) => void): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", path);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) {
        onProgress(100);
        try {
          resolve(xhr.responseText ? JSON.parse(xhr.responseText) : null);
        } catch {
          resolve(null);
        }
        return;
      }
      reject({ status: xhr.status, message: readXhrMessage(xhr) });
    };
    xhr.onerror = () => reject({ status: 0, message: "network" });
    xhr.send(file);
  });
}

export async function uploadFile(file: File, classified: ClassifiedFile, pageId: string | null, onProgress: (value: number) => void): Promise<ReadyUpload> {
  let reserved: { uploadPath: string };
  try {
    reserved = await reserveFile({
      name: classified.name,
      contentType: classified.contentType,
      byteCount: file.size,
      pageId,
    });
  } catch (error) {
    const status = error instanceof ReserveError ? error.status : 0;
    const message = error instanceof ReserveError ? error.serverMessage : "network";
    throw new Error(messageForUploadFailure(status, message));
  }
  onProgress(0);
  let saved: unknown;
  try {
    saved = await putBytes(reserved.uploadPath, file, onProgress);
  } catch (error) {
    const status = typeof error === "object" && error !== null && "status" in error && typeof error.status === "number" ? error.status : 0;
    const message = typeof error === "object" && error !== null && "message" in error && typeof error.message === "string" ? error.message : "network";
    throw new Error(messageForUploadFailure(status, message));
  }
  const record = typeof saved === "object" && saved !== null ? (saved as Record<string, unknown>) : {};
  const id = typeof record.id === "string" ? record.id : "";
  if (id === "") {
    throw new Error(NETWORK_REJECT);
  }
  return {
    id,
    name: typeof record.name === "string" ? record.name : classified.name,
    contentType: typeof record.contentType === "string" ? record.contentType : classified.contentType,
    blockType: classified.blockType,
  };
}

export function filesFromTransfer(data: DataTransfer | null): File[] {
  if (!data) {
    return [];
  }
  if (data.files.length > 0) {
    return Array.from(data.files);
  }
  const files: File[] = [];
  for (let index = 0; index < data.items.length; index += 1) {
    const item = data.items[index];
    if (!item || item.kind !== "file") {
      continue;
    }
    const file = item.getAsFile();
    if (file) {
      files.push(file);
    }
  }
  return files;
}

export function useUploadQueue(pageId: string | null, onReady: (file: ReadyUpload, replaceId?: string) => void) {
  const [jobs, setJobs] = useState<UploadJob[]>([]);
  const tail = useRef<Promise<void>>(Promise.resolve());
  const pending = useRef(0);
  const onReadyRef = useRef(onReady);
  const pageRef = useRef(pageId);
  onReadyRef.current = onReady;
  pageRef.current = pageId;

  const enqueue = useCallback((list: FileList | readonly File[], options?: UploadOptions) => {
    Array.from(list).forEach((file, index) => {
      const localId = crypto.randomUUID();
      const classified = classifyFile(file);
      const replaceId = index === 0 ? options?.replaceId : undefined;
      if ("message" in classified) {
        setJobs((current) => [...current, { id: localId, name: file.name || "未命名", phase: "failed", progress: 0, message: classified.message }]);
        return;
      }
      const forced = options?.blockType;
      if (forced === "imageBlock" && classified.blockType !== "imageBlock") {
        setJobs((current) => [...current, { id: localId, name: classified.name, phase: "failed", progress: 0, message: TYPE_REJECT }]);
        return;
      }
      if (forced === "pdfBlock" && classified.blockType !== "pdfBlock") {
        setJobs((current) => [...current, { id: localId, name: classified.name, phase: "failed", progress: 0, message: TYPE_REJECT }]);
        return;
      }
      const chosen: ClassifiedFile = forced === "fileBlock" ? { ...classified, blockType: "fileBlock" } : classified;
      setJobs((current) => [...current, { id: localId, name: chosen.name, phase: "queued", progress: 0, message: null }]);
      const run = async () => {
        setJobs((current) => current.map((job) => (job.id === localId ? { ...job, phase: "uploading", progress: 0 } : job)));
        try {
          const saved = await uploadFile(file, chosen, pageRef.current, (progress) => {
            setJobs((current) => current.map((job) => (job.id === localId ? { ...job, progress } : job)));
          });
          setJobs((current) => current.filter((job) => job.id !== localId));
          if (saved.blockType === "pdfBlock") {
            void file.arrayBuffer().then((bytes) => indexPdfBytes(saved.id, bytes));
          }
          onReadyRef.current(saved, replaceId);
        } catch (error) {
          const message = error instanceof Error && error.message ? error.message : NETWORK_REJECT;
          setJobs((current) => current.map((job) => (job.id === localId ? { ...job, phase: "failed", message } : job)));
        }
      };
      pending.current += 1;
      tail.current = tail.current.then(run, run).finally(() => { pending.current -= 1; });
    });
  }, []);

  return { jobs, enqueue, pending: () => pending.current > 0, settled: () => tail.current };
}

export function UploadJobList({ jobs }: { jobs: readonly UploadJob[] }) {
  if (jobs.length === 0) {
    return null;
  }
  return (
    <div className="upload-jobs">
      {jobs.map((job) =>
        job.phase === "failed" ? (
          <p key={job.id} role="alert">
            {job.message}
          </p>
        ) : (
          <div key={job.id} className="upload-job">
            <p>{job.phase === "queued" ? `等待上传「${job.name}」` : `正在上传「${job.name}」`}</p>
            <div
              className="progress-bar"
              role="progressbar"
              aria-valuemin={0}
              aria-valuemax={100}
              aria-valuenow={job.progress}
              aria-label={job.phase === "queued" ? `等待上传${job.name}` : `正在上传${job.name}`}
            >
              <span style={{ transform: `scaleX(${job.progress / 100})` }} />
            </div>
          </div>
        ),
      )}
    </div>
  );
}

export { fileContentPath };
