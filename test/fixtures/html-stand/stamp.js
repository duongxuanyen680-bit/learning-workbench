(() => {
  const stamp = document.getElementById("stamp");
  if (stamp) {
    stamp.textContent = "STAMP_JS_LOADED";
  }
  const run = document.getElementById("run-id");
  if (run) {
    run.textContent = String(Date.now()) + "-" + Math.random().toString(36).slice(2, 8);
  }
  window.__stampLoaded = true;
})();
