import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld(
  "workbenchDesktop",
  Object.freeze({
    available: true,
    onSaveRequest: (save: () => Promise<boolean>, resume: () => void) => {
      const listener = async (_event: Electron.IpcRendererEvent, nonce: string) => {
        let ok = false;
        try {
          ok = await save();
        } finally {
          await ipcRenderer.invoke("workbench:save:result", nonce, ok);
        }
      };
      const onResume = () => resume();
      ipcRenderer.on("workbench:save", listener);
      ipcRenderer.on("workbench:resume", onResume);
      void ipcRenderer.invoke("workbench:save:ready");
      return () => {
        ipcRenderer.removeListener("workbench:save", listener);
        ipcRenderer.removeListener("workbench:resume", onResume);
      };
    },
    quickSetup: () => ipcRenderer.invoke("workbench:quick-setup"),
    agentAccess: (action: "status" | "codex" | "copy" | "disable" | "prompt") =>
      ipcRenderer.invoke("workbench:agent", action),
    onSetupChange: (callback: (report: unknown) => void) => {
      const listener = (_event: Electron.IpcRendererEvent, report: unknown) => callback(report);
      ipcRenderer.on("workbench:setup:changed", listener);
      return () => { ipcRenderer.removeListener("workbench:setup:changed", listener); };
    },
    readDiagnostics: () => ipcRenderer.invoke("workbench:diagnostics:read"),
    onMirrorChange: (callback: () => void) => {
      const listener = () => callback();
      ipcRenderer.on("workbench:mirror:changed", listener);
      return () => { ipcRenderer.removeListener("workbench:mirror:changed", listener); };
    },
    getStartupState: () => ipcRenderer.invoke("workbench:startup:get"),
    recoveryRetry: () => ipcRenderer.invoke("workbench:recovery:retry"),
    recoveryRelocate: () => ipcRenderer.invoke("workbench:recovery:relocate"),
    recoveryCreateNew: (options: { confirmed: boolean }) => ipcRenderer.invoke("workbench:recovery:create-new", options),
    recoveryOpenLogDir: () => ipcRenderer.invoke("workbench:recovery:open-log-dir"),
    getBackupStatus: () => ipcRenderer.invoke("workbench:backup:status"),
    createBackup: () => ipcRenderer.invoke("workbench:backup:create"),
    pickBackupDir: () => ipcRenderer.invoke("workbench:backup:pick-dir"),
    openBackupDir: () => ipcRenderer.invoke("workbench:backup:open-dir"),
    restoreBackup: (id: string | null) => ipcRenderer.invoke("workbench:backup:restore", id),
    openRestored: () => ipcRenderer.invoke("workbench:backup:open-restored"),
    confirmRestoredExternal: (kind: "html" | "kaoyan", enable: boolean) =>
      ipcRenderer.invoke("workbench:backup:external", kind, enable),
    getDataDir: () => ipcRenderer.invoke("workbench:data-dir:get"),
    confirmDefaultDataDir: () => ipcRenderer.invoke("workbench:data-dir:default"),
    pickDataDir: (options?: { migrate?: boolean }) => ipcRenderer.invoke("workbench:data-dir:pick", options),
    pickHtmlFile: () => ipcRenderer.invoke("workbench:html:pick-file"),
    pickHtmlAssetFiles: () => ipcRenderer.invoke("workbench:html:pick-asset-files"),
    pickHtmlDirectory: () => ipcRenderer.invoke("workbench:html:pick-dir"),
    revealHtmlEntry: (id: string) => ipcRenderer.invoke("workbench:html:reveal", id),
    pickKaoyanProfile: () => ipcRenderer.invoke("workbench:kaoyan:pick-profile"),
    pickKaoyanSkillsRoot: () => ipcRenderer.invoke("workbench:kaoyan:pick-skills-root"),
    pickKaoyanPython: () => ipcRenderer.invoke("workbench:kaoyan:pick-python"),
    getKaoyanConfig: () => ipcRenderer.invoke("workbench:kaoyan:config:get"),
    previewKaoyanConfig: (config: unknown) => ipcRenderer.invoke("workbench:kaoyan:config:preview", config),
    saveKaoyanConfig: (config: { profilePath: string; skillsRoot: string; pythonPath?: string }) =>
      ipcRenderer.invoke("workbench:kaoyan:config:save", config),
    clearKaoyanConfig: () => ipcRenderer.invoke("workbench:kaoyan:config:clear"),
  }),
);
