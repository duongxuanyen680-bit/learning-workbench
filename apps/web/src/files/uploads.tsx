import {
  MAX_FILE_BYTES,
  MAX_FILE_NAME_LENGTH,
  REFUSALS,
  contentTypesFor,
  fileBlockTypeOf,
  fileExtensions,
  fileReferenceAllowed,
  hasControlCharacter,
  uploadContentType,
  type FileBlockType,
} from "@workbench/domain";
import { useCallback, useRef, useState } from "react";
import { uploadFile } from "../api/files";
import { ApiError } from "../api/http";
import { indexPdfBytes } from "./pdf-text";

const TYPE_REJECT = "不支持这种文件。PDF、图片、Office、Markdown 和 txt 可以上传。";
const SIZE_REJECT = "这个文件超过 100MB，没有上传。";
const QUOTA_REJECT = "空间已经用满 5GB，没有上传。";
const MAGIC_REJECT = "文件内容和类型对不上，没有上传。";
const NETWORK_REJECT = "没能上传。文件还在你这边，可以再试。";
const EMPTY_REJECT = "这个文件是空的，没有上传。";

const KIND_LABELS: Record<string, string> = {
  "application/pdf": "PDF",
  "application/vnd.openxmlformats-officedocument.wordprocessingml.document": "Word",
  "application/vnd.openxmlformats-officedocument.presentationml.presentation": "演示",
  "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet": "表格",
  "text/markdown": "Markdown",
  "text/plain": "文本",
};

type ClassifiedFile = {
  name: string;
  contentType: string;
  blockType: FileBlockType;
};

export type ReadyUpload = ClassifiedFile & { id: string };

type UploadJob = {
  id: string;
  name: string;
  phase: "queued" | "uploading" | "failed";
  progress: number;
  message: string | null;
};

type UploadOptions = {
  replaceId?: string;
  blockType?: FileBlockType;
};

/** 文件选择框的 accept。系统会把 text/plain 对应到更多后缀，所以附件块只列后缀。 */
export function fileAccept(blockType: FileBlockType): string {
  const types = contentTypesFor(blockType);
  const extensions = types.flatMap(fileExtensions).map((extension) => `.${extension}`);
  return (blockType === "fileBlock" ? extensions : [...extensions, ...types]).join(",");
}

function cleanName(value: string, contentType: string): string {
  const base = value.split(/[/\\]/).pop() ?? "";
  const name = Array.from(base).filter((char) => !hasControlCharacter(char)).slice(0, MAX_FILE_NAME_LENGTH).join("");
  return name.trim() === "" ? `未命名.${fileExtensions(contentType)[0] ?? "bin"}` : name;
}

export function fileKindLabel(contentType: string): string {
  return KIND_LABELS[contentType] ?? (fileBlockTypeOf(contentType) === "imageBlock" ? "图片" : "文件");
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

function classifyFile(file: File): ClassifiedFile | { message: string } {
  if (file.size > MAX_FILE_BYTES) {
    return { message: SIZE_REJECT };
  }
  if (file.size < 1) {
    return { message: EMPTY_REJECT };
  }
  const contentType = uploadContentType(file.name, file.type);
  if (contentType === null) {
    return { message: TYPE_REJECT };
  }
  return { name: cleanName(file.name, contentType), contentType, blockType: fileBlockTypeOf(contentType) };
}

/** 服务拒绝上传的原因和给人看的说明，其余失败都提示可以重试。 */
const REJECTIONS: Record<string, string> = {
  [REFUSALS.storageQuota]: QUOTA_REJECT,
  [REFUSALS.fileTooLarge]: SIZE_REJECT,
  [REFUSALS.fileType]: TYPE_REJECT,
  [REFUSALS.fileContents]: MAGIC_REJECT,
  [REFUSALS.fileSize]: EMPTY_REJECT,
};

async function upload(file: File, { blockType, ...kind }: ClassifiedFile, pageId: string | null, onProgress: (value: number) => void): Promise<ReadyUpload> {
  try {
    return { ...await uploadFile(file, { ...kind, pageId }, onProgress), blockType };
  } catch (error) {
    throw new Error((error instanceof ApiError && REJECTIONS[error.message]) || NETWORK_REJECT);
  }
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
      const blockType = options?.blockType ?? classified.blockType;
      if (!fileReferenceAllowed(blockType, classified.contentType)) {
        setJobs((current) => [...current, { id: localId, name: classified.name, phase: "failed", progress: 0, message: TYPE_REJECT }]);
        return;
      }
      const chosen: ClassifiedFile = { ...classified, blockType };
      setJobs((current) => [...current, { id: localId, name: chosen.name, phase: "queued", progress: 0, message: null }]);
      const run = async () => {
        setJobs((current) => current.map((job) => (job.id === localId ? { ...job, phase: "uploading", progress: 0 } : job)));
        try {
          const saved = await upload(file, chosen, pageRef.current, (progress) => {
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
