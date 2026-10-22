export type ModuleView = {
  id: string;
  title: string;
  enabled: boolean;
};

function readModules(value: unknown): ModuleView[] {
  if (typeof value !== "object" || value === null || !("modules" in value) || !Array.isArray(value.modules)) {
    throw new Error("modules");
  }
  return value.modules.map((item) => {
    if (typeof item !== "object" || item === null) {
      throw new Error("module");
    }
    if (!("id" in item) || typeof item.id !== "string" || item.id === "") {
      throw new Error("module id");
    }
    if (!("title" in item) || typeof item.title !== "string" || item.title === "") {
      throw new Error("module title");
    }
    if (!("status" in item) || typeof item.status !== "string") {
      throw new Error("module status");
    }
    return { id: item.id, title: item.title, enabled: item.status === "enabled" };
  });
}

export async function loadModules(): Promise<ModuleView[]> {
  const response = await fetch("/api/modules");
  if (!response.ok) {
    throw new Error("load");
  }
  return readModules(await response.json());
}

export async function setModuleEnabled(id: string, enabled: boolean): Promise<boolean> {
  const action = enabled ? "enable" : "disable";
  const response = await fetch(`/api/modules/${encodeURIComponent(id)}/${action}`, { method: "POST" });
  if (!response.ok) {
    throw new Error("save");
  }
  const body: unknown = await response.json();
  if (typeof body !== "object" || body === null || !("status" in body) || typeof body.status !== "string") {
    throw new Error("save");
  }
  return body.status === "enabled";
}
