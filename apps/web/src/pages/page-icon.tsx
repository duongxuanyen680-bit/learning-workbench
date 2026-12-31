import { Icon } from "../ui/icon";

/** 页面可以选用的图标和名称。 */
export const PAGE_ICONS = { bookmark: "书签", star: "星标", note: "笔记" };

function isPageIcon(name: string | null): name is keyof typeof PAGE_ICONS {
  return name !== null && Object.hasOwn(PAGE_ICONS, name);
}

export function pageIconLabel(name: string | null): string {
  return isPageIcon(name) ? PAGE_ICONS[name] : "没有图标";
}

export function PageIcon({ name }: { name: string | null }) {
  return isPageIcon(name) ? <Icon id={name} size={20} data-icon={name} /> : null;
}
