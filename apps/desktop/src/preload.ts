import { DESKTOP_CALLS, DESKTOP_CHANNELS, callChannel, type DesktopBridge, type DesktopCalls } from "@workbench/desktop-contract";
import { contextBridge, ipcRenderer } from "electron";

const calls = Object.fromEntries(
  DESKTOP_CALLS.map((name) => [name, (...args: unknown[]) => ipcRenderer.invoke(callChannel(name), ...args)]),
) as unknown as DesktopCalls;

function listen<Args extends unknown[]>(channel: string, callback: (...args: Args) => void): () => void {
  const listener = (_event: Electron.IpcRendererEvent, ...args: unknown[]) => callback(...args as Args);
  ipcRenderer.on(channel, listener);
  return () => { ipcRenderer.removeListener(channel, listener); };
}

const bridge: DesktopBridge = {
  ...calls,
  available: true,
  onSaveRequest(save, resume) {
    const stopSave = listen(DESKTOP_CHANNELS.save, async (nonce: string) => {
      let ok = false;
      try {
        ok = await save();
      } finally {
        await ipcRenderer.invoke(DESKTOP_CHANNELS.saveResult, nonce, ok);
      }
    });
    const stopResume = listen(DESKTOP_CHANNELS.resume, () => resume());
    void ipcRenderer.invoke(DESKTOP_CHANNELS.saveReady);
    return () => {
      stopSave();
      stopResume();
    };
  },
  onSetupChange: (callback) => listen(DESKTOP_CHANNELS.setupChanged, callback),
  onMirrorChange: (callback) => listen(DESKTOP_CHANNELS.mirrorChanged, () => callback()),
};

contextBridge.exposeInMainWorld("workbenchDesktop", Object.freeze(bridge));
