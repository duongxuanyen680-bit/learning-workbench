import type { ListQuery, CursorPage } from "./listing";
import type { ModuleId } from "./ids";

const MODULE_STATUSES = ["absent", "installed", "enabled", "disabled"] as const;
export type ModuleStatus = (typeof MODULE_STATUSES)[number];
type ModuleCommand = "enable" | "disable";

export function moduleTransition(status: ModuleStatus, command: ModuleCommand): ModuleStatus {
  if (command === "disable") {
    return status === "absent" ? "absent" : "disabled";
  }
  return "enabled";
}

export function enableWritesInstalledFirst(status: ModuleStatus): boolean {
  return status === "absent";
}

export type StoredRecord = {
  id: string;
  body: unknown;
  updatedAt: string;
};

export type ModuleRecords = {
  list(query?: ListQuery): Promise<CursorPage<StoredRecord>>;
  get(recordId: string): Promise<StoredRecord | null>;
  put(recordId: string, body: unknown): Promise<StoredRecord>;
  remove(recordId: string): Promise<boolean>;
};

export type Manifest = {
  id: ModuleId;
  version: number;
  title: string;
};
