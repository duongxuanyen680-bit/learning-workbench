// 展台网页里的脚本：拦下去别的展台的跳转，把被安全策略拦下的外部请求记到展台上。网页只能影响自己那一份记录。
(() => {
  // 先取出原本的方法，网页之后改写内置对象也影响不到下面的判断。
  const hold = (method) => Function.prototype.call.bind(method);
  const getter = (type, name) => hold(Object.getOwnPropertyDescriptor(type.prototype, name).get);
  const startsWith = hold(String.prototype.startsWith);
  const includes = hold(String.prototype.includes);
  const indexOf = hold(String.prototype.indexOf);
  const slice = hold(String.prototype.slice);
  const preventDefault = hold(Event.prototype.preventDefault);
  const isStand = __IS_STAND__;

  // 网页生成的文件和空白框也算在它自己的展台里。沙箱框没有来源，按地址算。
  const here = location.href;
  const home = isStand(here) ? slice(here, 0, indexOf(here, "/", indexOf(here, "//") + 2) + 1) : self.origin + "/";
  if (!isStand(home)) return;
  // 不能跳到别的展台。浏览器组件的跳转回调看不到是哪个框发起的，只能在页面里拦。
  const stay = (event, url) => {
    const href = startsWith(url, "blob:") ? slice(url, 5) : url;
    if (isStand(href) && !startsWith(href, home)) preventDefault(event);
  };
  if (self.navigation) {
    const destination = getter(NavigateEvent, "destination");
    const target = getter(NavigationDestination, "url");
    navigation.addEventListener("navigate", (event) => stay(event, target(destination(event))));
  }
  // WebKit 点链接去别的来源时不发 navigate。
  const follow = (event) => {
    const href = event.composedPath()[0].closest?.("a, area")?.href;
    // SVG 里的链接，地址是对象。
    const url = href && URL.parse(href.baseVal ?? href, document.baseURI);
    if (url) stay(event, url.href);
  };
  self.addEventListener("click", follow, true);
  if (!isStand(here)) return;
  document.addEventListener("securitypolicyviolation", ({ blockedURI }) => {
    if (/^(?:https?|wss?):/i.test(blockedURI)) {
      void fetch("/.workbench-blocked", { method: "POST", body: blockedURI }).catch(() => undefined);
    }
  });
})();
