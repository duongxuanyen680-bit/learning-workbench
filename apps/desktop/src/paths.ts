import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface DesktopPaths {
  dataDir: string;
  assetsDir: string;
  migrationsDir: string;
  preloadPath: string;
}

export function resolveDesktopPaths(userDataDir: string): DesktopPaths {
  const here = dirname(fileURLToPath(import.meta.url));
  const desktopRoot = resolve(here, "..");
  const repoRoot = resolve(desktopRoot, "..", "..");
  return {
    dataDir: resolve(userDataDir),
    assetsDir: resolve(repoRoot, "apps", "web", "dist"),
    migrationsDir: resolve(repoRoot, "worker", "migrations"),
    preloadPath: resolve(desktopRoot, "dist", "preload.cjs"),
  };
}
