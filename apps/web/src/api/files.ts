import type { FileMeta, FileTextState } from "@workbench/domain";
import { ApiError, load, orNull, pagesOf, path, send } from "./http";
import { count, listOf, nullable, oneOf, shape, text } from "./read";

/** 文件库里的一项。接口只列出已经传完的文件，不带上传状态。 */
export type LibraryFile = Pick<FileMeta, "id" | "name" | "contentType" | "byteCount" | "pageId" | "updatedAt">;

type UploadedFile = Pick<FileMeta, "id" | "name" | "contentType">;

const readFiles = shape<{ files: LibraryFile[] }>({
  files: listOf(shape<LibraryFile>({
    id: text, name: text, contentType: text, byteCount: count, pageId: nullable(text), updatedAt: text,
  })),
});
const readSlot = shape<{ id: string; uploadPath: string; method: "PUT" }>({ id: text, uploadPath: text, method: oneOf(["PUT"]) });
const readUploaded = shape<UploadedFile>({ id: text, name: text, contentType: text });
const readTextState = shape<{ state: FileTextState }>({ state: oneOf(["pending", "done", "scanned", "failed", "none"]) });

export function fileContentPath(id: string): string {
  return path`/api/files/${id}/content`;
}

export async function loadAllFiles(): Promise<LibraryFile[]> {
  const items: LibraryFile[] = [];
  for await (const { files } of pagesOf("/api/files", readFiles)) items.push(...files);
  return items;
}

/** 只看有没有，不要内容。立即断开，免得大文件在后台传完。 */
async function answers(url: string): Promise<boolean> {
  const response = await orNull(send(url));
  void response?.body?.cancel();
  return response !== null;
}

export function fileExists(id: string): Promise<boolean> {
  return answers(path`/api/files/${id}`);
}

/** 记录还在但内容丢了时为 false。 */
export function fileContentExists(id: string): Promise<boolean> {
  return answers(fileContentPath(id));
}

/** 文件不存在时返回 null。 */
export async function loadFileBytes(id: string): Promise<ArrayBuffer | null> {
  return orNull(send(fileContentPath(id)).then((response) => response.arrayBuffer()));
}

/** 上传一个文件：先登记，再把内容传到服务给出的地址。登记成功后开始报告进度，从 0 到 100。 */
export async function uploadFile(
  file: File,
  as: { name: string; contentType: string; pageId: string | null },
  onProgress: (percent: number) => void,
): Promise<UploadedFile> {
  const slot = await load("/api/files", readSlot, {
    method: "POST",
    json: { name: as.name, contentType: as.contentType, byteCount: file.size, pageId: as.pageId || undefined },
  });
  if (!slot.uploadPath.startsWith("/api/files/") || slot.uploadPath.includes("://")) {
    throw new Error("上传地址不属于本服务");
  }
  onProgress(0);
  return readUploaded(await putBytes(slot.uploadPath, file, onProgress));
}

/** fetch 不报告上传进度，这里用 XMLHttpRequest，失败同样抛 ApiError。 */
function putBytes(url: string, file: File, onProgress: (value: number) => void): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("PUT", url);
    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        onProgress(Math.min(100, Math.round((event.loaded / event.total) * 100)));
      }
    };
    xhr.onload = () => {
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new ApiError(xhr.status, xhr.responseText));
        return;
      }
      onProgress(100);
      try {
        resolve(JSON.parse(xhr.responseText));
      } catch (error) {
        reject(error);
      }
    };
    xhr.onerror = () => reject(new ApiError(0, ""));
    xhr.send(file);
  });
}

/** 仍被页面、历史版本或数据库引用时，服务返回 409。 */
export async function deleteStoredFile(id: string): Promise<void> {
  await send(path`/api/files/${id}`, { method: "DELETE" });
}

/** 文件不存在时返回 null。 */
export async function loadFileTextState(id: string): Promise<FileTextState | null> {
  const found = await orNull(load(path`/api/files/${id}/text`, readTextState));
  return found && found.state;
}

export async function saveFileText(id: string, content: string): Promise<void> {
  await send(path`/api/files/${id}/text`, { method: "POST", body: { type: "text/plain;charset=utf-8", text: content } });
}

export async function markFileTextFailed(id: string): Promise<void> {
  await send(path`/api/files/${id}/text`, { method: "POST", json: { failed: true } });
}
