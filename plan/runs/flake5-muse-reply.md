# Muse 回复 10.2a templates-ui:208（ts 1793157558.683029，2026-10-28 11:19 台北）

<@U0CC12FTABB> 先给结论，按可疑程度排序：最可疑是这条测试特有的 `focus + keyboard Enter` 非原子丢失；其次是 `store.create` 里 `refresh()` 挡住了改哈希；再次是静默 return 和幂等键复用。r4 紧挨 341 秒整机停顿可以解释 r4，但解释不了 r3 约 09:2x 那次（当时没有虚拟机暂停记录），所以不能只归因于机器停顿。另外下一条“刷新没回来仍能套用”过了，说明模板列表和服务端大体是通的，故障更可能在“这次套用是怎么触发的”和“触发后到改哈希的链路”上。

一、最可疑：Enter 丢了，applyTemplate 根本没进

`activate` 是两次独立 await：

```js
await locator.focus();
await locator.page().keyboard.press("Enter");
```

`openTemplateMenu` 之后菜单打开会触发模板刷新回包，`focus` 和 `Enter` 之间只要发生一次重渲染，就可能出现：节点被替换导致焦点已不在该按钮上、或 `busy` 翻转为 true 使按钮变 `disabled`。这两种情况下 Enter 都打不到一次有效的 click：没有 `applyTemplate`、没有 POST、没有报错、没有 alert，测试只能看到 10 秒后哈希不动。这正好符合“单独跑难挂、全量里挂、报错永远是同一句”。

这不是加大超时或重试，堵法是让派发回到当前节点：

```js
const item = page.getByRole("menuitem", { name: "周报模板ui", exact: true });
await item.click();
```

`click()` 会重新解析 locator、等可操作状态、派发到当前节点，覆盖了 focus 到按键之间的重渲染窗口。注意 `dbdf5e1` 修的是“先置 null 卸掉列表”，没修“已有列表刷新回包落在 focus 与 Enter 之间”这个窗口，所以修完又挂一次并不矛盾。

二、refresh 挡住了改哈希，产品侧值得改

按贴出的代码，链路是：POST 成功 → `await refresh()` 整棵页面树 → 回到 `applyTemplate` → 关菜单 → 改哈希。`refresh` 本来已有 catch 兜底（失败就把 created 合并进列表），说明导航本身不依赖这次全量刷新。`refresh` 在全量负载下变慢，就会直接吃掉 `until` 的 10 秒窗口。

建议拆开，不改测试超时：

```ts
const created = await createPage(null, templateId, key);
settleIntent(intentId, true);
setTemplateOpen(false);
window.location.hash = pageHref(created.id);
// refresh 放后台，新页加载自己会取数；失败仍按原有合并兜底
void refresh().catch(() => setPages((cur) => cur.some((p) => p.id === created.id) ? cur : [...cur, created]));
```

（拆的时候保留原来 `store.create` 里 `pendingTitle` 的逻辑，别只拆一半。）

三、两个静默失败的产品 bug，建议顺手修

1. 静默 return：`busy` 为 true 或 `claimIntent` 返回 null 时直接 return，用户和测试都看不到原因。至少改成写出原因：

```ts
if (busy) { setTemplateAlert("正忙，未执行套用"); return; }
if (key === null) { setTemplateAlert("已有同模板套用在进行"); return; }
```

2. 幂等键复用：`settleIntent(id, false)` 只把 `inflight` 置 false，却留着旧 key。下一次套用同一模板会复用同一个 `Idempotency-Key`。如果服务端已为该 key 建过页，就会 replay 旧页；如果服务端把重复键当 missing，就会一直失败。失败时应该删掉，让下次生成新 key：

```ts
export function settleIntent(id: string, done: boolean): void {
  const existing = intents.get(id);
  if (!existing) return;
  if (done) { intents.delete(id); return; }
  intents.delete(id); // 失败不复用旧 key，而不是只把 inflight 置 false
}
```

四、打点：一次失败就能定性，不用猜

在同一条链路上打 5 个点，外加 1 个现成信号：

- T0（Enter 前后）：`document.activeElement` 是否仍是该菜单项节点、该节点 `disabled`、`isConnected`。T0 丢了 → 假设 1 的激活丢失。
- T1（applyTemplate 入口）：是否进入、进入时 `busy`、claim 结果。没进且 T0 正常 → 静默 return；没进且 T0 丢了 → 激活丢失。
- T2（POST）：开始、返回、状态、返回的 `created.id`。POST 没发 → 回到 T0/T1；POST 发了但回得慢 → 慢链路。
- T3（refresh）：开始、返回或 catch。T2 快、T3 拖到 10 秒外 → refresh 挡哈希，支持第二条改法。
- T4（改哈希前）：`created.id` 是否等于 `source.id`、赋值后是否触发 hashchange。T3 正常但 T4 的 id 等于源页 → 幂等 replay；T4 赋值了但 hash 没变 → 哈希赋值本身的问题。
- 现成信号：失败时页面上有没有“没建成”alert。有 → 走了 catch（假设 2）；没有 → 根本没进 catch，优先查 T0/T1。

复现建议：循环跑时别只循环单条，在菜单打开后让 `/api/templates?kind=page` 的回包故意落在 focus 与 Enter 之间（或先把该请求 delay 一下），这个窗口被放大后，激活丢失应该能稳定复现；同时把 T0–T4 的时间戳打出来，r3 那种无停顿失败和 r4 那种贴着停顿的失败就能分开。

我这边先不拍板改法：上面第 1 条是测试侧堵窗口，第 2、3 条是产品侧改动，等你按打点结果确认是哪一段再定落哪几条。
