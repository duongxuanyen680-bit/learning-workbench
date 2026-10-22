import { ValidationError, parseAccent } from "@workbench/domain";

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

function readAccent(value: unknown): string | null {
  if (typeof value !== "object" || value === null || !("accent" in value)) {
    throw new Error("accent");
  }
  if (value.accent === null) {
    return null;
  }
  try {
    return parseAccent(value.accent);
  } catch (error) {
    if (error instanceof ValidationError) {
      throw new Error("accent");
    }
    throw error;
  }
}

export async function loadAccent(): Promise<string | null> {
  const response = await fetch("/api/preferences");
  if (!response.ok) {
    throw new Error("load accent");
  }
  return readAccent(await response.json());
}

export async function clearAccent(): Promise<null> {
  const response = await fetch("/api/preferences", { method: "DELETE" });
  if (!response.ok) {
    throw new Error("save accent");
  }
  const saved = readAccent(await response.json());
  if (saved !== null) {
    throw new Error("save accent");
  }
  return saved;
}

export async function saveAccent(accent: string): Promise<string> {
  const response = await fetch("/api/preferences", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ accent }),
  });
  if (!response.ok) {
    throw new Error("save accent");
  }
  const saved = readAccent(await response.json());
  if (saved === null) {
    throw new Error("save accent");
  }
  return saved;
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
