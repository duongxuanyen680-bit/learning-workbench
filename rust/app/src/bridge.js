// 挂到 window.workbenchDesktop 上的对象，只在窗口自己的顶层页面里运行，展台网页拿不到。
// __TOKEN__、__CALLS__、__STAND__ 和 __SHARED_ORIGIN__ 由主程序填入。
(() => {
  // Windows 的浏览器组件也会在子框里运行这段脚本。
  if (window !== window.top) return;
  const token = __TOKEN__;
  const listeners = new Map();

  async function call(name, args) {
    const response = await fetch("/desktop-bridge/" + name, {
      method: "POST",
      headers: { "x-workbench-bridge": token, "content-type": "application/json" },
      body: JSON.stringify(args),
    });
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.error);
    return answer.value;
  }

  function listen(channel, callback) {
    const channelListeners = listeners.get(channel) ?? new Set();
    const listener = (payload) => callback(payload);
    listeners.set(channel, channelListeners.add(listener));
    return () => { channelListeners.delete(listener); };
  }

  const calls = Object.fromEntries(__CALLS__.map((name) => [name, (...args) => call(name, args)]));
  const [standStart, standEnd] = __STAND__;

  Object.defineProperty(window, "workbenchDesktopEmit", {
    value(channel, payload) { for (const listener of [...(listeners.get(channel) ?? [])]) listener(payload); },
  });
  Object.defineProperty(window, "workbenchDesktop", {
    enumerable: true,
    value: Object.freeze({
      ...calls,
      available: true,
      sharedOrigin: __SHARED_ORIGIN__,
      standUrl: (id) => standStart + id + standEnd,
      onSaveRequest(save, resume) {
        const stopSave = listen("save", async (nonce) => {
          void call("saveNoticed", [nonce]);
          let ok = false;
          try {
            ok = await save();
          } finally {
            await call("saveResult", [nonce, ok]);
          }
        });
        const stopResume = listen("resume", () => resume());
        void call("saveReady", []);
        return () => {
          stopSave();
          stopResume();
        };
      },
      onSetupChange: (callback) => listen("setupChanged", callback),
      onMirrorChange: (callback) => listen("mirrorChanged", () => callback()),
    }),
  });

  // 系统组件自带的刷新和缩放键不会先保存，所以关掉，由这里接管。
  window.addEventListener("keydown", (event) => {
    const modified = event.ctrlKey || event.metaKey;
    const key = event.key.toLowerCase();
    const action = key === "f5" || (modified && key === "r") ? "reload"
      : key === "f11" ? "fullscreen"
      : !modified ? undefined
      : key === "0" ? "zoomReset"
      : key === "=" || key === "+" ? "zoomIn"
      : key === "-" ? "zoomOut"
      : undefined;
    if (!action) return;
    event.preventDefault();
    void call(action, []);
  }, true);
})();
