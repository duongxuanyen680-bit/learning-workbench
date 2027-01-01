// Linux 的浏览器组件不能下载自定义协议的地址。先读进页面，再当作页面自己生成的文件保存。
window.addEventListener("click", async (event) => {
  const link = event.target instanceof Element ? event.target.closest("a[download]") : null;
  if (!link || event.defaultPrevented || /^(?:blob|https?):/i.test(link.href)) return;
  event.preventDefault();
  const response = await fetch(link.href);
  if (!response.ok) return;
  const url = URL.createObjectURL(await response.blob());
  const save = document.createElement("a");
  save.href = url;
  save.download = link.download || decodeURIComponent(new URL(link.href).pathname.split("/").pop());
  save.click();
  setTimeout(() => URL.revokeObjectURL(url), 60_000);
});
