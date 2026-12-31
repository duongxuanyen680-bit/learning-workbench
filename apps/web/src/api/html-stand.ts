import type { HtmlAuthorizationPatch, HtmlBlockedSummary, HtmlEntryKind, HtmlStandEntry } from "@workbench/desktop-contract";
import { load, path, send } from "./http";
import { sameBuild } from "./read";

type EntryResult = { entry: HtmlStandEntry };

/** error 不为空表示清单文件本身有问题，entries 是还能读出的部分。 */
export function loadStandEntries(): Promise<{ entries: HtmlStandEntry[]; error: string | null }> {
  return load("/api/desktop/html-registry", sameBuild<{ entries: HtmlStandEntry[]; error: string | null }>);
}

export async function registerStandEntry(entryPath: string, kind: HtmlEntryKind): Promise<HtmlStandEntry> {
  const url = "/api/desktop/html-registry/entries";
  return (await load(url, sameBuild<EntryResult>, { method: "POST", json: { path: entryPath, kind } })).entry;
}

export async function updateStandEntry(
  id: string, patch: { group?: string; favorite?: boolean; title?: string },
): Promise<HtmlStandEntry> {
  const url = path`/api/desktop/html-registry/entries/${id}`;
  return (await load(url, sameBuild<EntryResult>, { method: "PATCH", json: patch })).entry;
}

export async function authorizeStandEntry(id: string, patch: HtmlAuthorizationPatch): Promise<HtmlStandEntry> {
  const url = path`/api/desktop/html-registry/entries/${id}/authorization`;
  return (await load(url, sameBuild<EntryResult>, { method: "PATCH", json: patch })).entry;
}

/** 调用前必须已经让使用者确认信任新位置。 */
export async function relocateStandEntry(id: string, newPath: string): Promise<HtmlStandEntry> {
  const url = path`/api/desktop/html-registry/entries/${id}/relocate`;
  return (await load(url, sameBuild<EntryResult>, { method: "POST", json: { path: newPath, trustConfirmed: true } })).entry;
}

export async function removeStandEntry(id: string): Promise<void> {
  await send(path`/api/desktop/html-registry/entries/${id}`, { method: "DELETE" });
}

export function loadStandBlocked(id: string): Promise<HtmlBlockedSummary> {
  return load(path`/api/desktop/html-registry/entries/${id}/blocked`, sameBuild<HtmlBlockedSummary>);
}

export async function clearStandBlocked(id: string): Promise<HtmlBlockedSummary> {
  const url = path`/api/desktop/html-registry/entries/${id}/blocked/clear`;
  return (await load(url, sameBuild<{ blocked: HtmlBlockedSummary }>, { method: "POST" })).blocked;
}
