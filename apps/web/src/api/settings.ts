import { REFUSALS, parseAccent, type GoalRecord } from "@workbench/domain";
import { ApiError, load, path, send } from "./http";
import { listOf, nullable, shape, text, type Reader } from "./read";

export type ModuleView = { id: string; title: string; enabled: boolean };

const enabled: Reader<boolean> = (value) => text(value) === "enabled";
const readModules = shape<{ modules: { id: string; title: string; status: boolean }[] }>({
  modules: listOf(shape({ id: text, title: text, status: enabled })),
});
const readModule = shape<{ status: boolean }>({ status: enabled });
const readAccentReply = shape<{ accent: string | null }>({ accent: nullable(parseAccent) });
const readGoal = shape<{ goal: GoalRecord | null }>({ goal: nullable(shape<GoalRecord>({ name: text, on: text })) });

export async function loadModules(): Promise<ModuleView[]> {
  const { modules } = await load("/api/modules", readModules);
  return modules.map(({ id, title, status }) => ({ id, title, enabled: status }));
}

/** 返回切换后的真实状态。 */
export async function setModuleEnabled(id: string, on: boolean): Promise<boolean> {
  const url = on ? path`/api/modules/${id}/enable` : path`/api/modules/${id}/disable`;
  return (await load(url, readModule, { method: "POST" })).status;
}

export async function loadAccent(): Promise<string | null> {
  return (await load("/api/preferences", readAccentReply)).accent;
}

/** 传 null 恢复默认主题色。返回保存后的颜色。 */
export async function saveAccent(accent: string | null): Promise<string | null> {
  const saved = await load("/api/preferences", readAccentReply, accent === null ? { method: "DELETE" } : { method: "PUT", json: { accent } });
  return saved.accent;
}

export async function loadGoal(): Promise<GoalRecord | null> {
  return (await load("/api/settings/goal", readGoal)).goal;
}

/** 两项都为空表示清除目标。 */
export async function saveGoal(goal: GoalRecord): Promise<GoalRecord | null> {
  return (await load("/api/settings/goal", readGoal, { method: "PUT", json: { goal_name: goal.name, goal_on: goal.on } })).goal;
}

/** 打包全部内容。超过大小上限时返回 "too-large"。 */
export async function exportWorkspace(includeFiles: boolean): Promise<Blob | "too-large"> {
  try {
    return await (await send("/api/account/export", { method: "POST", json: { includeFiles } })).blob();
  } catch (error) {
    if (error instanceof ApiError && error.status === 400 && error.message === REFUSALS.exportTooLarge) return "too-large";
    throw error;
  }
}
