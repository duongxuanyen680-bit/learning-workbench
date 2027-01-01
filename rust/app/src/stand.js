// 展台网页里的脚本：拦下去别的展台的跳转，把被安全策略拦下的外部请求记到展台上。网页只能影响自己那一份记录。
(() => {
  // 网页生成的文件和空白框也算在它自己的展台里。
  const home = self.origin + "/";
  if (!__IS_STAND__({ href: home })) return;
  // 不能跳到别的展台。浏览器组件的跳转回调看不到是哪个框发起的，只能在页面里拦。
  const stay = (event, url) => {
    const href = String(url).replace(/^blob:/, "");
    if (__IS_STAND__({ href }) && !href.startsWith(home)) event.preventDefault();
  };
  self.navigation?.addEventListener("navigate", (event) => stay(event, event.destination.url));
  // WebKit 点链接去别的来源时不发 navigate。
  const follow = (event) => {
    const href = event.target.closest?.("a, area")?.href;
    // SVG 里的链接，地址是对象。
    if (href) stay(event, URL.parse(href.baseVal ?? href, document.baseURI));
  };
  self.addEventListener("click", follow, true);
  if (!__IS_STAND__(location)) return;
  document.addEventListener("securitypolicyviolation", ({ blockedURI }) => {
    if (/^(?:https?|wss?):/i.test(blockedURI)) {
      void fetch("/.workbench-blocked", { method: "POST", body: blockedURI }).catch(() => undefined);
    }
  });
})();
