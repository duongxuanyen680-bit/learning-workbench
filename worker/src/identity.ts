import { DEFAULT_USER_ID, type UserId } from "@workbench/domain";

export function resolveIdentity(_request: Request): UserId {
  return DEFAULT_USER_ID;
}
