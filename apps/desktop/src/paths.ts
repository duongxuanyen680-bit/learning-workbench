import { existsSync } from "node:fs";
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
  // here 是 dist/main.mjs 所在目录：开发态为 <repo>/apps/desktop/dist，打包态为 <packRoot>/resources/app/dist。
  const here = dirname(fileURLToPath(import.meta.url));
  const appRoot = resolve(here, "..");
  const base = {
    userDataDir: resolve(userDataDir),
    dataDir: resolve(dataDir),
  };
  if (existsSync(resolve(appRoot, "web", "index.html")) && existsSync(resolve(appRoot, "migrations", "0001_init.sql"))) {
    return {
      ...base,
      assetsDir: resolve(appRoot, "web"),
      migrationsDir: resolve(appRoot, "migrations"),
      preloadPath: resolve(here, "preload.cjs"),
    };
  }
  const repoRoot = resolve(appRoot, "..", "..");
  return {
    ...base,
    assetsDir: resolve(repoRoot, "apps", "web", "dist"),
    migrationsDir: resolve(repoRoot, "worker", "migrations"),
    preloadPath: resolve(appRoot, "dist", "preload.cjs"),
  };
}
