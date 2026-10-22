import { asModuleId, type Manifest } from "@workbench/domain";

export const registry: readonly Manifest[] = [
  {
    id: asModuleId("sample.ping"),
    version: 1,
    title: "样例",
    migrations: [],
  },
];

export function manifestById(id: string): Manifest | undefined {
  return registry.find((manifest) => manifest.id === id);
}
