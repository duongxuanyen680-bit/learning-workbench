// Hash routes keep every screen on /, which the asset binding already serves.
// fault stays out of the nav. It exists so a thrown page can be opened on purpose.

export const pages = [
  { id: "home", hash: "", label: "首页", nav: true, kind: "board" },
  { id: "today", hash: "today", label: "今天", nav: true, kind: "empty" },
  { id: "trend", hash: "trend", label: "趋势", nav: true, kind: "empty" },
  { id: "weak", hash: "weak", label: "薄弱点", nav: true, kind: "empty" },
  { id: "library", hash: "library", label: "资料", nav: true, kind: "library" },
  { id: "settings", hash: "settings", label: "设置", nav: true, kind: "settings" },
  { id: "subjects", hash: "subjects", label: "科目", nav: false, kind: "subjects" },
  { id: "review", hash: "review", label: "复习", nav: false, kind: "review" },
  { id: "trash", hash: "trash", label: "垃圾箱", nav: false, kind: "trash" },
  { id: "files", hash: "files", label: "资料库", nav: false, kind: "files" },
  { id: "html", hash: "html", label: "展台", nav: false, kind: "html" },
  { id: "skills", hash: "skills", label: "技能题库", nav: false, kind: "skills" },
  { id: "fault", hash: "fault", label: "故障", nav: false, kind: "fault" },
] as const;

export type ShellPage = (typeof pages)[number];

export function pageFromHash(hash: string): ShellPage | null {
  const head = (pathParts(hash)[0] ?? "").split("?")[0] ?? "";
  let name: string;
  try {
    name = decodeURIComponent(head);
  } catch {
    return null;
  }
  if (name === "") {
    return pages.find((page) => page.hash === "") ?? null;
  }
  return pages.find((page) => page.hash === name) ?? null;
}

export function hrefFor(page: ShellPage): string {
  return page.hash === "" ? "#/" : `#/${page.hash}`;
}

/** 资料库里一页的地址，给了 blockId 时附在后面。 */
export function pageHref(pageId: string, blockId?: string): string {
  const page = `#/library/${encodeURIComponent(pageId)}`;
  return blockId ? `${page}/${encodeURIComponent(blockId)}` : page;
}

export function fileHref(fileId: string): string {
  return `#/files/${encodeURIComponent(fileId)}`;
}

function pathParts(hash: string): string[] {
  let name = hash.startsWith("#") ? hash.slice(1) : hash;
  if (name.startsWith("/")) {
    name = name.slice(1);
  }
  return name.split("/");
}

/** head 栏目下第 at 段的内容。 */
function partAfter(hash: string, head: string, at: number): string | null {
  const parts = pathParts(hash);
  if (parts[0] !== head) {
    return null;
  }
  try {
    return decodeURIComponent(parts[at] ?? "") || null;
  } catch {
    return null;
  }
}

export function libraryPageId(hash: string): string | null {
  return partAfter(hash, "library", 1);
}

/** 块链接指向的块。 */
export function libraryBlockId(hash: string): string | null {
  return partAfter(hash, "library", 2);
}

export function filesFileId(hash: string): string | null {
  return partAfter(hash, "files", 1);
}

export function reviewSubjectFilter(hash: string): "none" | null {
  return partAfter(hash, "review", 1) === "uncategorized" ? "none" : null;
}

export const studyPages = ["today", "skills", "weak", "trend"] as const;
export const personalPages = ["library", "files", "html"] as const;
const desktopLabels: Partial<Record<ShellPage["id"], string>> = {
  home: "开始使用",
  library: "我的笔记",
  files: "文件库",
  html: "网页展台",
  trend: "学习趋势",
  subjects: "复习科目",
};

export function desktopLabel(page: ShellPage) {
  return desktopLabels[page.id] ?? page.label;
}
