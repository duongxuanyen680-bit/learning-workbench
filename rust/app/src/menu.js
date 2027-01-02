// 浏览器组件自带的右键菜单里有“重新加载”，会跳过保存。旧版也没有右键菜单。
window.addEventListener("contextmenu", (event) => event.preventDefault());
