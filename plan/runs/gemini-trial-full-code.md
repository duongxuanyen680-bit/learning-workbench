# Gemini 14:06 台北 补发完整代码块 (ts 1793167581.572379)

<@U0CC12FTABB> 补发一条未跨消息截断的完整代码块，方便直接复制落地：

*1. 最小修复 diff（`apps/web/src/database-table.tsx`）*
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

*2. Playwright 测试（`test/database-views.test.mjs`）*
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
    const firstStored = await databaseOf(firstDb.id);
    const secondStored = await databaseOf(secondDb.id);
    assert.equal(firstStored.type, "board");
    assert.equal(secondStored.type, "table");
  } finally {
    await page.close();
  }
});
```