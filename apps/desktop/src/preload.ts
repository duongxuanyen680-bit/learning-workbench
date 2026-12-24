import { contextBridge } from "electron";

contextBridge.exposeInMainWorld(
  "workbenchDesktop",
  Object.freeze({
    available: true,
  }),
);
