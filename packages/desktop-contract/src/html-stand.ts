/** 网页展台：登记的本地网页、授权范围和拦截记录。 */
export type HtmlEntryKind = "file" | "directory";
export type HtmlAuthMode = "file-only" | "companion-assets" | "directory";

export interface HtmlEntry {
  id: string;
  kind: HtmlEntryKind;
  path: string;
  title: string;
  group: string;
  favorite: boolean;
  authMode: HtmlAuthMode;
  allowedFiles: string[];
  assetsDir: string | null;
  allowDataAssets: boolean;
  allowForms: boolean;
  legacyAuthPending: boolean;
}

export interface HtmlEntryView extends HtmlEntry {
  files: string[];
  missing: boolean;
}

export interface HtmlAuthorizationPatch {
  mode?: "file-only" | "companion-assets";
  allowedFiles?: string[];
  assetsDir?: string | null;
  allowDataAssets?: boolean;
  allowForms?: boolean;
  confirmLegacy?: boolean;
}

export type HtmlBlockReason =
  | "external-network"
  | "unauthorized-sibling"
  | "disallowed-extension"
  | "path-escape"
  | "method-not-allowed";

export interface HtmlBlockedEvent {
  target: string;
  reason: HtmlBlockReason;
  status: number | null;
  at: string;
}

export interface HtmlBlockedSummary {
  total: number;
  counts: Record<HtmlBlockReason, number>;
  recent: HtmlBlockedEvent[];
}

/** /api/desktop/html-registry 返回的条目。 */
export interface HtmlStandEntry extends HtmlEntryView {
  blocked: HtmlBlockedSummary;
}
