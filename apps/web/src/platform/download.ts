/** 用标题拼下载文件名，去掉文件名里不能出现的字符。 */
export function downloadName(title: string, extension: string, fallback: string): string {
  const base = title.replace(/[\r\n"/\\]/g, "").trim();
  return `${base === "" ? fallback : base}.${extension}`;
}

export function downloadText(name: string, text: string, type: string): void {
  downloadBlob(name, new Blob([text], { type }));
}

export function downloadBlob(name: string, blob: Blob): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = name;
  document.body.append(anchor);
  anchor.click();
  anchor.remove();
  window.setTimeout(() => URL.revokeObjectURL(url), 1000);
}
