import { contextBridge, ipcRenderer } from "electron";

contextBridge.exposeInMainWorld(
  "workbenchDesktop",
  Object.freeze({
    available: true,
    getDataDir: () => ipcRenderer.invoke("workbench:data-dir:get"),
    confirmDefaultDataDir: () => ipcRenderer.invoke("workbench:data-dir:default"),
    pickDataDir: () => ipcRenderer.invoke("workbench:data-dir:pick"),
  }),
);
