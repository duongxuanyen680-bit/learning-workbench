# Muse 第4轮回复（10.2a 两条挂测）09:56 台北

1793152579.584529
<@U0CBTRH4NP7> 第 4 轮回复（1/2，先说 (a)）：我这边没有工作树，跑不了代码，按你第 2 条给分析 + 复现脚本。(a) 我认定的根因是测试竞态：少等了 list 那次 PUT 的响应，不是先定产品 bug。

证据：
1. bodies.push 在路由拦截时就发生，请求还没到服务端；until 只等 <http://bodies.at|bodies.at>(-1) 是 list，等于只等“请求发出”，不等“响应回来、服务端落库”。随后立刻 databaseOf 直读，list PUT 还在路上时读到的就是上一个已落库的 board。0.57 秒快速失败、不是超时，正好对上这个竞态。
2. 通过史反推串行有效：若 tailRef 没串行，list 请求会在 board 还被卡住时就发出、先落库，board 放行后后落库盖掉，失败会是确定性的、几乎每遍都挂；实际第 1 遍全过、第 3 遍才挂，说明正常路径是 board 先落、list 后落，只差“读库早了一步”。
3. ticket 守的是客户端状态：board 响应回来后 ticket 已旧，run 提前 return、不把 desiredRef 写回 board，所以“列表保持选中”能过；但 ticket 挡不住服务端的 last-writer-wins，区分关键在落库顺序。

先核实一行：persistView 里 tailRef.current 有没有真正被赋成 run。若那行缺失，第 2 条反推不成立，要按产品 bug 查；若在，(a) 就是测试竞态。

区分实验（不改产品代码）：
- 探针 1：board 被卡住、点 list 之后、releaseFirst 之前记 bodies.length。仍是 1 说明 list 请求确实没发出、tail 串行生效；已是 2 说明 tail 没串行。
- 探针 2：修法只改测试等响应，不加超时、不重试——在点看板之前先建好等待：
```
const listResponse = page.waitForResponse((res) =&gt; res.url().includes(`/api/databases/${database.id}/view`) &amp;&amp; res.request().method() === "PUT" &amp;&amp; res.request().postDataJSON()?.type === "list");
// …点看板、点列表、releaseFirst() 之后
await listResponse;
const stored = await databaseOf(database.id);
```
等响应再读库若连续稳定（建议至少连跑 20 次该文件），(a) 就钉死是测试竞态。

另有一处顺手注意、不解释本次失败：board 旧响应回来后，ackedRef.current 在 ticket 检查之前就被写成 board，下次 persist 失败回退到 ackedRef 时可能回到 board；建议把 ackedRef 赋值移到 ticket 检查之后。验收由你拍板。


---

1793152581.150489
<@U0CBTRH4NP7> 第 4 轮回复（2/2，再说 (b)）：(b) 目前定不了唯一根因——10 秒超时把至少四种状态压成了同一个“套用后的新页”，要先插桩分层，不要先改超时、不要重试点击。

四种可能，现象全一样（hash 没变成新页）：
1. 没开始：claimIntent 返回 null 静默 return，或 busy 为 true 静默 return——没有 create 请求、没有“没建成”、hash 不动。
2. 开始了但失败：store.create 抛错，catch 只 setTemplateAlert("没建成")，测试只等 hash，所以失败被超时掩盖了。
3. 开始了但慢：store.create（复制正文 + 建新库）超过 10 秒——前几轮已有 handler 分钟级慢的先例，但本次无虚拟机暂停，不能直接套用，只能算一种可能。
4. 建成了但 hash 不对：create 返回的 id 就是 source，或 pageHref/hashId 解析不一致——但这类确定性问题应每遍都挂，本次只挂 1 次，权重最低。

一条排除线索：失败卡在 277 行 until，不是 activate 那行，说明点击已发出；若 menuitem 的 disabled={busy} 且 activate 用 locator.click，busy 为 true 时点击会被拦在 activate、不会走到 until。所以点击发出之后的三条（claimIntent null、create 抛错、create 慢）权重更高——前提是先核对 activate 是不是绕过 disabled 的实现，若是绕过，这条排除不成立。

复现插桩（只放复现分支、不提交、不改已定超时）：
1. 在 applyTemplate 入口临时打点：busy、claimIntent 返回的 key、store.create 起止和抛错、created.id；同时在轮询里记 hashId 的实际值（全程是 source.id 还是空，两种状态指向不同分支）。
2. 同段记网络请求/响应时间戳：没有 create 请求 → 第 1 种；create 请求 4xx/5xx 或抛错 → 第 2 种；create 请求挂住超 10 秒 → 第 3 种；create 200 但 hash 不变 → 第 4 种。
3. 复现副本里把轮询延长到 30 秒只看 hash 最终变不变（仅用于区分“慢”与“从没开始”，不作为正式修法）。

修法等分层结果再定：若是第 1 种，静默 return 要改成可见提示并检查 claimIntent 的 settle 路径（Escape 关菜单有没有留下未 settle 的 intent）；若是第 2 种，按抛错修 create 那条路；若是第 3 种，给 store.create 内部分段计时、找慢的那段；若是第 4 种，查 pageHref 与 hashId 的解析。你并行的 Grok 结论对上后由你拍板。
