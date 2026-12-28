import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld(
  "workbenchDesktop",
  Object.freeze({
    available: true,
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
