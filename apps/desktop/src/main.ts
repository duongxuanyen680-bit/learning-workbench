import { app, BrowserWindow, protocol } from "electron";
import { openLocalRuntime, type LocalRuntime } from "@workbench/local-runtime";
import { resolveDesktopPaths } from "./paths";
import {
  WORKBENCH_ENTRY_URL,
  installWorkbenchProtocol,
  isAllowedNavigationUrl,
  registerWorkbenchScheme,
  type ApiOriginObservation,
} from "./workbench-protocol";

registerWorkbenchScheme(protocol);

let runtime: LocalRuntime | null = null;

function createMainWindow(preloadPath: string): BrowserWindow {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    show: true,
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      webSecurity: true,
    },
  });

  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (event, targetUrl) => {
    if (!isAllowedNavigationUrl(targetUrl)) {
      event.preventDefault();
    }
  });

  void win.loadURL(WORKBENCH_ENTRY_URL);
  return win;
}

const logApiOrigin = process.env.WORKBENCH_LOG_API_ORIGIN === "1"
  ? (observation: ApiOriginObservation): void => {
      process.stdout.write(`WORKBENCH_API_ORIGIN:${JSON.stringify(observation)}\n`);
    }
  : undefined;

app.on("window-all-closed", () => {
  app.quit();
});

app.on("will-quit", () => {
  if (runtime !== null) {
    const active = runtime;
    runtime = null;
    void active.close();
  }
});

void app.whenReady().then(async () => {
  const paths = resolveDesktopPaths(app.getPath("userData"));
  runtime = await openLocalRuntime({
    dataDir: paths.dataDir,
    assetsDir: paths.assetsDir,
    migrationsDir: paths.migrationsDir,
    mode: "prod",
    sqliteFileName: "workbench.sqlite",
  });
  installWorkbenchProtocol(protocol, runtime.fetch, logApiOrigin);
  createMainWindow(paths.preloadPath);

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createMainWindow(paths.preloadPath);
    }
  });
});
