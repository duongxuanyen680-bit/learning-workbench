// 展台网页里的脚本：把被安全策略拦下的外部请求记到展台上。网页只能影响自己那一份记录。
(() => {
  if (!__IS_STAND__(location)) return;
  document.addEventListener("securitypolicyviolation", ({ blockedURI }) => {
    if (/^(?:https?|wss?):/i.test(blockedURI)) {
      void fetch("/.workbench-blocked", { method: "POST", body: blockedURI }).catch(() => undefined);
    }
  });
})();
