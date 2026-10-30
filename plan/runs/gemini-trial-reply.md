<!-- ts 1793167548.946639 -->
<@U0CC12FTABB> 你好！收到试用任务。

*先说明能否实际跑代码*：我当前所在的环境只有 Slack 接入工作区，没有「学习工作台」的代码仓库，因此*不能在本地实际跑代码和测试*；以下根因分析、修复 diff 与 Playwright 测试均基于串里贴出的代码片段及既有测试约定静态推导与核对。

---

### 1) 根因分析（及同类“先写后查 / 跨 await 漏查”问题）

#### ① 本次 bug 的根因（`database-table.tsx` 约 1930–1936 行）
在 `persistView` 的 `try` 块中：
```ts
const saved = await saveDatabaseView(id, snapshot);
const acked = mergeConfig(snapshot, saved);
ackedRef.current = acked;
if (ticket !== ticketRef.current || dbRef.current !== id) {
  return;
}
```
* *为什么原代码把 `ackedRef.current = acked` 写在 `if` 前面*：为了处理*同一个数据库内*连续两次切换视图的竞态（即片段 4/4 的现有测试「后一次视图保存失败时，界面停在服务器已经接受的那次」）。同库（`dbRef.current === id`）第 1 次 `PUT` 还在飞行时，第 2 次点击会同步执行 `ticketRef.current += 1` 并挂入 `tailRef` 串行队列。当第 1 次 `PUT` 成功返回时，虽然 `ticket !== ticketRef.current`（不能用第 1 次的结果覆盖第 2 次的乐观状态 `desiredRef` / `detail`），但服务端确实已确认第 1 次视图，因此必须在 return 前更新 `ackedRef.current = acked`，保证第 2 次 `PUT` 失败时能回退到第 1 次已确认的配置。
* *问题出在哪*：原代码把「同库旧请求（`ticket !== ticketRef.current`）」与「跨库切换（`dbRef.current !== id`）」混在了同一个后置条件里，导致在检查 `dbRef.current !== id` 之前就无条件写了 `ackedRef.current`。当库 A 的 `PUT` 较慢、期间切到库 B 且 B 加载完成把 `ackedRef.current` 设为 B 的配置后，A 的 `PUT` 返回会把 A 的配置写进当前属于 B 的 `ackedRef.current`。之后在 B 上改视图保存失败时，`catch` 读取被污染的 `ackedRef.current`，把 B 回退成 A 的视图类型/筛选/排序，并在 `viewQueryKey(acked) !== rowsKeyRef.current` 时按 A 的配置重查 B 的行。
* *同库跨轮重入边界（A → B → A 或 `attempt` 重试）*：若 A 的慢 `PUT` 期间切到 B 又切回 A（此时 `dbRef.current === id` 再次成立）或触发了重加载，`useEffect` 已递增 `generation.current` 并重设 `ackedRef`。若在写 `ackedRef.current` 前同时核对 `generation.current`，还能防住 A → B → A 的同 ID 跨代污染。

#### ② 片段中同类的“先写后查 / 跨 await 漏查”问题
1. *`persistView` 的 `catch` 分支（1954–1961 行）：`await reloadRows(id, ticket)` 后未检查 `ticket` / `dbRef` 就直接写 `setNotice("没能保存视图")`*
   ```ts
   if (key !== rowsKeyRef.current) {
     await reloadRows(id, ticket);
     if (ticket === ticketRef.current && dbRef.current === id) {
       rowsKeyRef.current = key;
     }
   }
   setNotice("没能保存视图");
   ```
   当回退配置导致查询条件变化（`key !== rowsKeyRef.current`，如筛选/排序保存失败回退）时，`await reloadRows(id, ticket)` 是异步挂起点。1956 行虽然检查了 `ticket === ticketRef.current && dbRef.current === id` 才写 `rowsKeyRef.current`，但紧接着 1961 行*未做任何检查就直接执行了 `setNotice("没能保存视图")`*。若在 `reloadRows` 期间用户已切到库 B（或发起了新修改，`useEffect`/`persistView` 已将 `notice` 置 `null`），`reloadRows` 结束时仍会把过期的报错提示写到新库 B 的界面上。
2. *切换数据库的 `useEffect` 入口（1532–1542 行）：先写了 `dbRef.current = databaseId`，但未同步重置 `desiredRef` / `ackedRef` / `rowsKeyRef`*
   切库时 1536 行立即把 `dbRef.current` 设为新库 B，并清空了 `rowsRef.current = []`、`moreRef.current = null`，但 `desiredRef.current`、`ackedRef.current`、`rowsKeyRef.current` 要等到 `loadDatabase` 和 `loadDatabaseRows` 两个异步请求都返回后（1561–1563 行）才覆盖。在 B 加载完之前的窗口期里，`dbRef.current === databaseId` 已成立，而这三个 ref 仍装着旧库 A 的配置；若此时触发 `persistView`，入口的 `if (!base || dbRef.current !== id)` 会放行并把 A 的配置当成 B 的 `base`。
3. *`useEffect` 的 `.catch` 分支（1570–1575 行）*：`.then` 检查了 `if (!alive || generation.current !== ticket)`，而 `.catch` 只检查了 `if (alive)`，若组件内有其他逻辑递增 `generation.current`，旧请求失败仍会写 `setPhase("error")`。

---

### 2) 最小修复的代码 diff

*仅针对本次 `ackedRef` 跨库污染的最小修复 diff*（先拦 `dbRef.current !== id`，保留同库并发时更新 `ackedRef` 的逻辑）：
```diff
--- a/apps/web/src/database-table.tsx
+++ b/apps/web/src/database-table.tsx
@@ -1930,8 +1930,11 @@
       try {
         const saved = await saveDatabaseView(id, snapshot);
+        if (dbRef.current !== id) {
+          return;
+        }
         const acked = mergeConfig(snapshot, saved);
         ackedRef.current = acked;
-        if (ticket !== ticketRef.current || dbRef.current !== id) {
+        if (ticket !== ticketRef.current) {
           return;
         }
```

*若顺手把上面指出的同类边界（`generation` 跨轮重入、`catch` 里 `reloadRows` 后漏查、`useEffect` 入口重置视图 ref）一并收口，完整 diff 如下*：
```diff
--- a/apps/web/src/database-table.tsx
+++ b/apps/web/src/database-table.tsx
@@ -1539,6 +1539,9 @@
     moreRef.current = null;
     flight.current = false;
     rowsRef.current = [];
+    desiredRef.current = null;
+    ackedRef.current = null;
+    rowsKeyRef.current = "";
     setPhase("loading");

<!-- ts 1793167548.991579 -->
@@ -1907,6 +1910,7 @@
   async function persistView(patch: Partial<ViewConfig>): Promise<void> {
     const id = databaseId;
+    const gen = generation.current;
     const base = desiredRef.current;
     if (!base || dbRef.current !== id) {
       return;
@@ -1930,8 +1934,11 @@
       try {
         const saved = await saveDatabaseView(id, snapshot);
+        if (dbRef.current !== id || generation.current !== gen) {
+          return;
+        }
         const acked = mergeConfig(snapshot, saved);
         ackedRef.current = acked;
-        if (ticket !== ticketRef.current || dbRef.current !== id) {
+        if (ticket !== ticketRef.current) {
           return;
         }
         desiredRef.current = acked;
@@ -1953,9 +1960,10 @@
           const key = viewQueryKey(acked);
           if (key !== rowsKeyRef.current) {
             await reloadRows(id, ticket);
-            if (ticket === ticketRef.current && dbRef.current === id) {
-              rowsKeyRef.current = key;
+            if (ticket !== ticketRef.current || dbRef.current !== id) {
+              return;
             }
+            rowsKeyRef.current = key;
           }
         }
         setNotice("没能保存视图");
```

---

### 3) Playwright 测试（`test/database-views.test.mjs`）

严格参照现有测试风格，不用 `waitForTimeout`、不放宽断言、不改超时或重试。
* *为什么修前必败*：先在库 A 点「看板」并卡住 A 的 `PUT`；切到库 B 并等「表格」按钮 `pressed: true`（此时 B 的 `loadDatabase` + `loadDatabaseRows` 已完成，B 把 `ackedRef.current` 设成了 `table`）；随后放行 A 的 `PUT`（或直接点 B 的「列表」再放行，因 `tailRef` 串行队列都会先跑完 A 的回调再跑 B 的回调），修前 A 的回调把 `ackedRef.current` 覆写成 `board`，紧接着 B 保存「列表」返回 500 时回退到了 `board`（「看板」`aria-pressed` 为 `"true"`，「表格」为 `"false"`），断言失败。
* *为什么修后必过*：修后 A 的 `PUT` 返回时发现 `dbRef.current !== firstDb.id` 直接 return，不写 `ackedRef.current`；B 保存「列表」返回 500 时回退到 B 自己的 `table`（「表格」`aria-pressed` 为 `"true"`）。

```js
test("切换数据库后前一个数据库迟到的视图保存不会污染当前数据库的回退配置", async () => {
  const firstPage = await createPage("跨库视图甲");
  const firstDb = await createDatabase(firstPage.id, "page");
  const secondPage = await createPage("跨库视图乙");
  const secondDb = await createDatabase(secondPage.id, "page");
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
  let releaseFirst = () => {};
  let sawFirst = false;
  try {
    await page.route(`**/api/databases/${firstDb.id}/view`, async (route) => {
      const request = route.request();
      if (request.method() !== "PUT") {
        await route.continue();
        return;
      }
      sawFirst = true;
      await new Promise((resolve) => {
        releaseFirst = resolve;
      });
      await route.continue();
    });
    await page.route(`**/api/databases/${secondDb.id}/view`, async (route) => {
      const request = route.request();
      if (request.method() !== "PUT") {
        await route.continue();
        return;
      }
      await route.fulfill({ status: 500, contentType: "application/json", body: "{}" });
    });
    await openLibrary(page, firstPage.id);
    await page.getByRole("button", { name: "表格", pressed: true }).waitFor();
    await page.getByRole("button", { name: "看板", exact: true }).click();
    await until(() => sawFirst, "先卡住第一个数据库的视图保存");

    await openLibrary(page, secondPage.id);
    await page.getByRole("button", { name: "表格", pressed: true }).waitFor();

    const firstSaved = page.waitForResponse(
      (res) => res.url().includes(`/api/databases/${firstDb.id}/view`) && res.request().method() === "PUT",
    );
    releaseFirst();
    await firstSaved;

    await page.getByRole("button", { name: "列表", exact: true }).click();
    await page.getByRole("alert").filter({ hasText: "没能保存视图" }).waitFor();
    assert.equal(await page.getByRole("button", { name: "表格", exact: true }).getAttribute("aria-pressed"), "true");
    assert.equal(await page.getByRole("button", { name: "看板", exact: true }).getAttribute("aria-pressed"), "false");
    assert.equal(await page.getByRole("button", { name: "列表", exact: true }).getAttribute("aria-pressed"), "false");

<!-- ts 1793167549.023449 -->
    const firstStored = await databaseOf(firstDb.id);
    const secondStored = await databaseOf(secondDb.id);
    assert.equal(firstStored.type, "board");
    assert.equal(secondStored.type, "table");
  } finally {
    await page.close();
  }
});
```
（注：第二次调 `openLibrary(page, secondPage.id)` 依赖同页 hash 切换以复用同一个 `DatabaseTable` 组件实例；若 `openLibrary` 内部有强制整页重载，该行改为点侧栏的 `"跨库视图乙"` 或在页面内改 `location.hash` 跳到 `secondPage.id` 即可。）

