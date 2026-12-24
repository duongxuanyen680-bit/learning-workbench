import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export interface DesktopPaths {
  userDataDir: string;
  dataDir: string;
  assetsDir: string;
  migrationsDir: string;
  preloadPath: string;
}

/** userDataDir 存放 Electron 自身配置与数据目录指针；dataDir 是当前用户数据目录。 */
export function resolveDesktopPaths(userDataDir: string, dataDir: string = userDataDir): DesktopPaths {
  const here = dirname(fileURLToPath(import.meta.url));
  const desktopRoot = resolve(here, "..");
  const repoRoot = resolve(desktopRoot, "..", "..");
  return {
    userDataDir: resolve(userDataDir),
    dataDir: resolve(dataDir),
    assetsDir: resolve(repoRoot, "apps", "web", "dist"),
    migrationsDir: resolve(repoRoot, "worker", "migrations"),
    preloadPath: resolve(desktopRoot, "dist", "preload.cjs"),
  };
}
