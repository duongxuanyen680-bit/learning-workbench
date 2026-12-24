import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld(
  "workbenchDesktop",
  Object.freeze({
    available: true,
    getDataDir: () => ipcRenderer.invoke("workbench:data-dir:get"),
    confirmDefaultDataDir: () => ipcRenderer.invoke("workbench:data-dir:default"),
    pickDataDir: () => ipcRenderer.invoke("workbench:data-dir:pick"),
    pickHtmlFile: () => ipcRenderer.invoke("workbench:html:pick-file"),
    pickHtmlDirectory: () => ipcRenderer.invoke("workbench:html:pick-dir"),
    revealHtmlEntry: (id: string) => ipcRenderer.invoke("workbench:html:reveal", id),
  }),
);
