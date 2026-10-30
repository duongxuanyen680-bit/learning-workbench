## ts 1793160453.632149

<@U0CC12FTABB> 审了串里的代码，并在本地用 Playwright 1.63 + Chromium 搭了同结构的菜单实测。下面分 4 条发：结论、修复代码、打点。贴的代码都在本地跑过。cc <@U0CBTRH4NP7>

​*1/4 结论：先改两个前提*​

​*① 修完以后，其实只挂过 r4 这一次*​
REGRESSIONS 163 行那次（11107 ms）和 r3（09:2x）都发生在第 4 轮开始之前（09:52 求助时 HEAD 还是 d97ef9f），dbdf5e1 是第 4 轮才提交的。所以这两次应该归到已经修好的 setTemplates(null) 卸载 bug。修完以后只有 r4 挂过一次，而且紧挨着 VM fork。“r3 没有停顿也挂了”不能用来证明还有别的 bug，第 5 轮也不要拿 r3 对齐。

​*② 换成 locator.press 分不出原因*​
实测结果：
• 菜单项 disabled：`item.press("Enter")` 31 ms 就正常返回，不报错。Enter 落到「从模板新建」按钮上，把菜单关了，没有套用。
• focus 之后焦点被抢走，或节点被换掉：press 也不报错，Enter 落到抢走焦点的元素或 body 上。
• Playwright 文档里 press 就是“先 focus 再按键”，不像 click 那样做可操作检查。click() 碰到 disabled 会一直等到超时才报错；但节点在按下时被换掉，它也一样会静默漏掉。
所以改成 press 只是把窗口缩小了，挂的时候报的还是 277 行那一句。想分清原因，得直接校验 Enter 到底落在谁身上（见 2/4）。

​*r4 还剩两种解释，一次失败就能分开*​
a. Enter 没落到活着、可用的菜单项上，applyTemplate 根本没进。
b. 测试的计时被 VM fork 打断了。「virtual machine fork」是 VM 从快照恢复或被克隆时内核打出来的。vmstat 的时间戳是墙钟，断档 341 s，说明恢复后墙钟往前跳了；单调时钟通常不跳。如果跳的那一刻测试正卡在 until 里，而 until（第 25 行附近）是用 Date.now() 算截止时间，它会当场判超时，app 本身其实没问题。node:test 的 duration_ms 用的是单调时钟，所以 19.4 s 里看不出这 341 s。

​*不用重跑就能查的两件事*​
• until 是不是用 Date.now() 算的？如果是，b 排第一。
• r4-test1.log 里如果有 Worker 请求日志，看失败前后有没有带 templateId 的 POST /api/pages：

•   没有 → a，或者 claimIntent 静默 return 了；
•   4xx/5xx → 假设 2；
•   201 回得很快，但 GET /api/pages 很慢 → 假设 3。 Powered by <https://app.notion.com/chat?t=406dd47c7cca80e98f3700a97528a2df&amp;no_unfurl=true|Notion AI>

## ts 1793160464.032859

​*2/4 修复代码：测试侧（不加超时、不重试、不放宽断言，只加更严的校验）*​

① activate：保留 focus + Enter，键盘可达性照样验。但要求 Enter 真的落在这个活着、可用的菜单项上；不然就当场报错，并写明 Enter 落到了谁身上。

```
async function activate(locator) {
  const page = locator.page();
  await locator.focus();
  const s = await locator.evaluate((el) =&gt; {
    window.__enterHit = "没收到 Enter";
    addEventListener("keydown", (e) =&gt; {
      if (e.key !== "Enter") return;
      const t = e.target;
      window.__enterHit = t === el ? "item"
        : `${t.tagName}[${t.getAttribute?.("role") ?? ""}]${t.getAttribute?.("aria-label") ?? ""}${t.isConnected ? "" : "(已卸载)"}`;
    }, { capture: true, once: true });
    return { focused: el === document.activeElement, disabled: el.disabled === true, connected: el.isConnected };
  });
  if (!s.focused || s.disabled || !s.connected) throw new Error(`activate: 按 Enter 前目标不可用 ${JSON.stringify(s)}`);
  await page.keyboard.press("Enter");
  const hit = await page.evaluate(() =&gt; window.__enterHit);
  if (hit !== "item") throw new Error(`activate: Enter 落在 ${hit}`);
}
```

本地验过：
• 正常情况能过；
• disabled、焦点被抢、节点被换掉，都会在 activate 当场报错；
• 让“焦点被抢”在 1–30 ms 里随机发生，跑 60 次，一次都没有静默漏掉。

② until：只把 `Date.now()` 换成 `performance.now()`，截止时间和循环判断两处都换，签名不动。这不是加时间，是让 10 秒真的就是 10 秒。

③ setViewportSize 之后先等一帧，再按 Escape。实测 5 次里有 4 次，setViewportSize 返回时 resize / matchMedia change 还没派发，要到下一帧才到，正好落在 Escape 之后。

```
const settle = (page) =&gt; page.evaluate(() =&gt; new Promise((r) =&gt; requestAnimationFrame(() =&gt; requestAnimationFrame(() =&gt; setTimeout(r)))));
await page.setViewportSize({ width: 1280, height: 800 });
await settle(page);
``` Powered by <https://app.notion.com/chat?t=406dd47c7cca80e98f3700a97528a2df&amp;no_unfurl=true|Notion AI>

## ts 1793160476.246169

​*3/4 打点：失败时一次就能分型，外加两条确定性红测试*​

④ 277 行失败时，把现场一起写进报错：

```
try {
  await until(/* 原样 */, "套用后的新页");
} catch (e) {
  const item = page.getByRole("menuitem", { name: "周报模板ui", exact: true });
  e.message += " " + JSON.stringify({
    hash: await page.evaluate(() =&gt; location.hash),
    menuOpen: (await page.getByRole("menu", { name: "从模板新建" }).count()) &gt; 0,
    itemDisabled: await item.isDisabled({ timeout: 500 }).catch(() =&gt; null),
    failedAlert: (await page.getByText("没建成").count()) &gt; 0,
  });
  throw e;
}
```

怎么读：
• hash 已经是新页 → 其实跳了。是 b，或者刚好卡在 10 秒边上（对一下 T2/T3）。
• 有「没建成」→ 假设 2。
• 菜单开着、菜单项 disabled → create 还没回来，假设 3，看 T2/T3。
• 菜单开着、菜单项可用、没有 alert，activate 也没报错 → claimIntent 返回了 null。
• 菜单关了、没有 alert、hash 没变 → 建成了但没跳，假设 4。
本地验过：POST 500 时 failedAlert 是 true；POST 慢或 refresh 慢时，menuOpen 和 itemDisabled 都是 true。

红测试 A：模板刷新的回包正好落在 focus 和 Enter 之间。dbdf5e1 没覆盖这个窗口。前置和 208 行一样，菜单先开、关过一次，手里已经有列表。

```
const isTemplates = (url) =&gt; url.pathname === "/api/templates" &amp;&amp; url.searchParams.get("kind") === "page";
let release; const held = new Promise((r) =&gt; (release = r));
await page.route(isTemplates, async (route) =&gt; { await held; await route.continue(); }, { times: 1 });
await openTemplateMenu(page);
const item = page.getByRole("menuitem", { name: "周报模板ui", exact: true });
await item.focus();
const node = await item.elementHandle();
const finished = page.waitForEvent("requestfinished", (r) =&gt; isTemplates(new URL(r.url())));
release(); await finished; await settle(page);
assert.equal(await node.evaluate((el) =&gt; el.isConnected &amp;&amp; el === document.activeElement), true, "刷新回来后焦点仍在原菜单项节点上");
await activate(item); // 后面接原来的 until
```

红测试 B：在 560 下打开菜单、聚焦菜单项，然后 setViewportSize 到 1280，settle 之后，用同一句断言检查 node。
本地复刻里：A 碰到“刷新后换 key”会红，B 碰到“按 JS 宽度切换菜单元素”会红，原版两条都是绿的。 Powered by <https://app.notion.com/chat?t=406dd47c7cca80e98f3700a97528a2df&amp;no_unfurl=true|Notion AI>

## ts 1793160483.233479

​*4/4 产品侧代码（按你们已经商定的方向，可以直接用）*​

```
// api.ts：createPage 抛带状态码的错误。store.create 不用改，错误会原样冒到 applyTemplate
export class CreateError extends Error {
  status: number;
  constructor(status: number) { super(`create ${status}`); this.status = status; }
}
//   if (!response.ok) throw new CreateError(response.status);
// 网络错误还是 fetch 抛的 TypeError，JSON 解析失败是 SyntaxError，这两种都保留 key

export function settleIntent(id: string, done: boolean, dropKey = false): void {
  const existing = intents.get(id);
  if (!existing) return;
  if (done || dropKey) { intents.delete(id); return; }
  existing.inflight = false; // 408/429/5xx/网络/解析失败：保留同一个 key，重试时 replay
}

// applyTemplate：去掉静默 return，失败分类
if (busy) { setTemplateAlert("上一个操作还没完成"); return; }
const key = claimIntent(intentId);
if (key === null) { setTemplateAlert("这个模板正在套用"); return; }
// …
} catch (error) {
  const status = error instanceof CreateError ? error.status : null;
  settleIntent(intentId, false, status === 400 || status === 404 || status === 409);
  setTemplateAlert("没建成");
}

// store.create：先合并、设好 pendingTitle 再返回，refresh 放到后台。等 T2/T3 证实以后再落。
// 合并用的就是原来 catch 里那段。所有调用方都会受影响：新页先追加在末尾，refresh 回来后再按服务端顺序排。
async create(parentId, focusTitle, templateId, idempotencyKey) {
  const created = await createPage(parentId, templateId, idempotencyKey);
  setPages((cur) =&gt; (cur.some((p) =&gt; p.id === created.id) ? cur : [...cur, created]));
  if (focusTitle) pendingTitle.current = created.id;
  void refresh().catch(() =&gt; {}); // 失败也没关系，上面已经合并过
  return created;
},
```

​*落地顺序*​

1.  先上 2/4、3/4 里的 ①–④ 和红测试 A、B，然后跑第 5 轮。
2.  activate 报错，就按报错里写的落点修：
    •   A 红：菜单的自动聚焦只在“打开”那一刻做，不要跟着 templates 变；列表不要换 key，也不要换父节点。
    •   B 红：用 CSS 媒体查询切布局，不要换树。
3.  until 如果是 Date.now()，② 就是 r4 的修复。
4.  失败快照指向假设 2/3/4，就落对应的产品侧改动。
5.  静默 return 和状态透传这两条，不管第 5 轮结果怎样，都建议合进去。 Powered by <https://app.notion.com/chat?t=406dd47c7cca80e98f3700a97528a2df&amp;no_unfurl=true|Notion AI>

