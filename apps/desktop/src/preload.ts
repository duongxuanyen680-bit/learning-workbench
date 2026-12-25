import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld(
  "workbenchDesktop",
  Object.freeze({
    available: true,
    getDataDir: () => ipcRenderer.invoke("workbench:data-dir:get"),
    confirmDefaultDataDir: () => ipcRenderer.invoke("workbench:data-dir:default"),
    pickDataDir: (options?: { migrate?: boolean }) => ipcRenderer.invoke("workbench:data-dir:pick", options),
    pickHtmlFile: () => ipcRenderer.invoke("workbench:html:pick-file"),
    pickHtmlDirectory: () => ipcRenderer.invoke("workbench:html:pick-dir"),
    revealHtmlEntry: (id: string) => ipcRenderer.invoke("workbench:html:reveal", id),
    pickKaoyanProfile: () => ipcRenderer.invoke("workbench:kaoyan:pick-profile"),
    pickKaoyanSkillsRoot: () => ipcRenderer.invoke("workbench:kaoyan:pick-skills-root"),
    pickKaoyanPython: () => ipcRenderer.invoke("workbench:kaoyan:pick-python"),
    getKaoyanConfig: () => ipcRenderer.invoke("workbench:kaoyan:config:get"),
    saveKaoyanConfig: (config: { profilePath: string; skillsRoot: string; pythonPath?: string }) =>
      ipcRenderer.invoke("workbench:kaoyan:config:save", config),
    clearKaoyanConfig: () => ipcRenderer.invoke("workbench:kaoyan:config:clear"),
  }),
);
