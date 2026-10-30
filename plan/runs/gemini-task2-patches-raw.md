ts 1793179504.856869
```diff
From b68c9afd2bb6ffaeb2df9d11a1ebfba5507322ca Mon Sep 17 00:00:00 2001
From: Gemini <gemini@workbench.local>
Date: Wed, 28 Oct 2026 17:02:35 +0800
Subject: [PATCH 3/6] test: 导入、插入模板、存成模板与新建子页在忙或上一击处理中时显示提示

---
 test/csv-ui.test.mjs             | 64 ++++++++++++++++++++++++++++++++
 test/import-ui.test.mjs          | 58 +++++++++++++++++++++++++++++
 test/insert-template-ui.test.mjs | 59 +++++++++++++++++++++++++++++
 test/materials.test.mjs          | 35 +++++++++++++++++
 test/templates-ui.test.mjs       | 45 ++++++++++++++++++++++
 5 files changed, 261 insertions(+)

diff --git a/test/csv-ui.test.mjs b/test/csv-ui.test.mjs
index cc3b2b0..230901a 100644
--- a/test/csv-ui.test.mjs
+++ b/test/csv-ui.test.mjs
@@ -195,4 +195,68 @@ describe("导入导出 CSV", { concurrency: false }, () => {
       await page.close();
     }
   });
+
+  test("连点导入 CSV 时，忙和上一击还在处理的提示不一样", async () => {
+    const created = await createPage("连点导入表");
+    const database = await api("/api/databases", {
+      method: "POST",
+      body: JSON.stringify({ pageId: created.id, placement: "page" }),
+    });
+    assert.equal(database.status, 201, database.text);
+    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
+    try {
+      await openDatabase(page, created.id);
+      await page.getByRole("button", { name: "导入 CSV", exact: true }).click();
+      const dialog = page.getByRole("dialog", { name: "导入 CSV" });
+      await dialog.getByLabel("粘贴 CSV").fill("标题\r\n连点行\r\n");
+      const submit = dialog.getByRole("button", { name: "导入", exact: true });
+      const posts = await submit.evaluate((button) => {
+        const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
+        const onClick = propsKey ? button[propsKey].onClick : null;
+        if (typeof onClick !== "function") {
+          throw new Error("没有点到导入按钮处理函数");
+        }
+        const original = window.fetch.bind(window);
+        let count = 0;
+        window.__csvPosts = 0;
+        window.fetch = (input, init = {}) => {
+          const url = typeof input === "string" ? input : input.url;
+          if ((init.method ?? "GET") === "POST" && url.includes("/csv")) {
+            count += 1;
+            window.__csvPosts = count;
+            if (count === 1) {
+              onClick();
+              return new Promise(() => {});
+            }
+          }
+          return original(input, init);
+        };
+        onClick();
+        return count;
+      });
+      assert.equal(posts, 1);
+      await page.evaluate(
+        () =>
+          new Promise((resolve) => {
+            requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
+          }),
+      );
+      assert.deepEqual(await dialog.getByRole("alert").allInnerTexts(), ["上一次还在处理，稍后再试"]);
+      await until(async () => submit.isDisabled(), "按钮忙");
+      await submit.evaluate((button) => {
+        const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
+        button[propsKey].onClick();
+      });
+      await page.evaluate(
+        () =>
+          new Promise((resolve) => {
+            requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
+          }),
+      );
+      assert.deepEqual(await dialog.getByRole("alert").allInnerTexts(), ["正在导入，稍等一下"]);
+      assert.equal(await page.evaluate(() => window.__csvPosts), 1);
+    } finally {
+      await page.close();
+    }
+  });
 });
diff --git a/test/import-ui.test.mjs b/test/import-ui.test.mjs
index d71af24..b005dd1 100644
--- a/test/import-ui.test.mjs
+++ b/test/import-ui.test.mjs
@@ -288,4 +288,62 @@ describe("导入导出界面", { concurrency: false }, () => {
       await page.close();
     }
   });
+
+  test("连点导入时，忙和上一击还在处理的提示不一样", async () => {
+    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
+    try {
+      await openLibrary(page);

=====MSG=====
ts 1793179504.893769
+      await page.getByRole("button", { name: "导入 Markdown", exact: true }).click();
+      const dialog = page.getByRole("dialog", { name: "导入 Markdown" });
+      await dialog.getByLabel("粘贴 Markdown").fill("# 连点导入\n\n第一句\n");
+      const submit = dialog.getByRole("button", { name: "导入", exact: true });
+      const posts = await submit.evaluate((button) => {
+        const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
+        const onClick = propsKey ? button[propsKey].onClick : null;
+        if (typeof onClick !== "function") {
+          throw new Error("没有点到导入按钮处理函数");
+        }
+        const original = window.fetch.bind(window);
+        let count = 0;
+        window.__importPosts = 0;
+        window.fetch = (input, init = {}) => {
+          const url = typeof input === "string" ? input : input.url;
+          if ((init.method ?? "GET") === "POST" && url.includes("/api/pages/import")) {
+            count += 1;
+            window.__importPosts = count;
+            if (count === 1) {
+              onClick();
+              return new Promise(() => {});
+            }
+          }
+          return original(input, init);
+        };
+        onClick();
+        return count;
+      });
+      assert.equal(posts, 1);
+      await page.evaluate(
+        () =>
+          new Promise((resolve) => {
+            requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
+          }),
+      );
+      assert.deepEqual(await dialog.getByRole("alert").allInnerTexts(), ["上一次还在处理，稍后再试"]);
+      await until(async () => submit.isDisabled(), "按钮忙");
+      await submit.evaluate((button) => {
+        const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
+        button[propsKey].onClick();
+      });
+      await page.evaluate(
+        () =>
+          new Promise((resolve) => {
+            requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
+          }),
+      );
+      assert.deepEqual(await dialog.getByRole("alert").allInnerTexts(), ["正在导入，稍等一下"]);
+      assert.equal(await page.evaluate(() => window.__importPosts), 1);
+    } finally {
+      await page.close();
+    }
+  });
 });
diff --git a/test/insert-template-ui.test.mjs b/test/insert-template-ui.test.mjs
index ae3a8af..ec386a7 100644
--- a/test/insert-template-ui.test.mjs
+++ b/test/insert-template-ui.test.mjs
@@ -277,4 +277,63 @@ describe("插入模板界面", { concurrency: false }, () => {
       await page.close();
     }
   });
+
+  test("连点插入模板时，忙和上一击还在处理的提示不一样", async () => {
+    await createTemplate("连点提示模板", "连点提示句子", "hint-insert-sentence");
+    const target = await createPage("连点提示页");
+    const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
+    try {
+      await openPage(page, target.id);
+      const menu = await openInsertMenu(page);
+      const choice = menu.getByRole("menuitem", { name: "连点提示模板", exact: true });
+      await choice.waitFor();
+      const posts = await choice.evaluate((button) => {
+        const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
+        const onClick = propsKey ? button[propsKey].onClick : null;
+        if (typeof onClick !== "function") {
+          throw new Error("没有点到插入模板菜单项处理函数");
+        }
+        const original = window.fetch.bind(window);
+        let count = 0;
+        window.__insertPosts = 0;
+        window.fetch = (input, init = {}) => {
+          const url = typeof input === "string" ? input : input.url;
+          if ((init.method ?? "GET") === "POST" && url.includes("/insert-template")) {
+            count += 1;
+            window.__insertPosts = count;
+            if (count === 1) {
+              onClick();
+              return new Promise(() => {});
+            }
+          }
+          return original(input, init);
+        };
+        onClick();
+        return count;
+      });
+      assert.equal(posts, 1);

=====MSG=====
ts 1793179504.925549
+      await page.evaluate(
+        () =>
+          new Promise((resolve) => {
+            requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
+          }),
+      );
+      assert.deepEqual(await page.locator("main").getByRole("alert").allInnerTexts(), ["上一次还在处理，稍后再试"]);
+      await until(async () => choice.isDisabled(), "按钮忙");
+      await choice.evaluate((button) => {
+        const propsKey = Object.keys(button).find((key) => key.startsWith("__reactProps$"));
+        button[propsKey].onClick();
+      });
+      await page.evaluate(
+        () =>
+          new Promise((resolve) => {
+            requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
+          }),
+      );
+      assert.deepEqual(await page.locator("main").getByRole("alert").allInnerTexts(), ["正在插入，稍等一下"]);
+      assert.equal(await page.evaluate(() => window.__insertPosts), 1);
+    } finally {
+      await page.close();
+    }
+  });
 });
diff --git a/test/materials.test.mjs b/test/materials.test.mjs
index 272a06c..b31d1b9 100644
--- a/test/materials.test.mjs
+++ b/test/materials.test.mjs
@@ -473,3 +473,38 @@ test("资料表和垃圾箱表头与单元格对齐", async () => {
     await trash.close();
   }
 });
+
+test("新建子页面还在进行时再点会提示正在新建", async () => {
+  await createPage("忙时父页");
+  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
+  const pending = [];
+  await page.route(/\/api\/pages$/, async (route) => {
+    if (route.request().method() !== "POST") {
+      await route.continue();
+      return;
+    }
+    pending.push(route);
+  });
+  try {
+    await openLibrary(page);
+    const button = page.locator("nav").getByRole("button", { name: "在忙时父页下新建子页面", exact: true });
+    await button.click();
+    await until(() => pending.length === 1, "新建子页面请求");
+    await button.click();
+    await page.evaluate(
+      () =>
+        new Promise((resolve) => {
+          requestAnimationFrame(() => requestAnimationFrame(() => resolve(undefined)));
+        }),
+    );
+    assert.deepEqual(await page.locator("nav").getByRole("alert").allInnerTexts(), ["正在新建，稍等一下"]);
+    assert.equal(pending.length, 1);
+  } finally {
+    for (const route of pending.splice(0)) {
+      await route.continue().catch(() => {});
+    }
+    await page.unroute(/\/api\/pages$/).catch(() => {});
+    await page.close();
+  }
+});
diff --git a/test/templates-ui.test.mjs b/test/templates-ui.test.mjs
index 9cc0d03..1c12ab7 100644
--- a/test/templates-ui.test.mjs
+++ b/test/templates-ui.test.mjs
@@ -1029,3 +1029,48 @@ test("空白模板被拒绝后再点换一把幂等键，409 冲突后仍用原
   }
 });
 
+test("存成模板上一击还在处理时再点会提示稍后再试", async () => {
+  const source = await createPage("重复存成模板提示");
+  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
+  const pending = [];
+  const templatePath = new RegExp(`/api/pages/${source.id}/template$`);
+  await page.route(templatePath, async (route) => {
+    if (route.request().method() !== "POST") {
+      await route.continue();
+      return;
+    }
+    pending.push(route);
+  });
+  try {
+    await openPage(page, source.id);
+    await page.locator("main").getByRole("textbox", { name: "页面标题", exact: true }).focus();
+    await page.keyboard.press("Shift+Tab");
+    await page.keyboard.press("Enter");
+    await page.getByRole("menu", { name: "块操作" }).waitFor();
+    for (let step = 0; step < 20; step += 1) {
+      const label = await page.evaluate(() => document.activeElement?.textContent ?? "");
+      if (label.includes("存成模板")) {
+        break;
+      }
+      await page.keyboard.press("ArrowDown");
+    }
+    await page.evaluate(() => {
+      const item = document.activeElement;
+      item.dispatchEvent(new MouseEvent("click", { bubbles: true }));
+      item.dispatchEvent(new MouseEvent("click", { bubbles: true }));
+    });
+    await nextFrames(page);
+    assert.deepEqual(await page.locator("main").getByRole("alert").allInnerTexts(), ["上一次还在处理，稍后再试"]);

=====MSG=====
ts 1793179504.955989
+    await until(() => pending.length === 1, "存成模板请求");
+    await pending[0].continue();
+    await until(() => page.getByText("已存成模板", { exact: true }).isVisible(), "已存成模板");
+  } finally {
+    for (const route of pending.splice(0)) {
+      await route.continue().catch(() => {});
+    }
+    await page.unroute(templatePath).catch(() => {});
+    await page.close();
+  }
+});
-- 
2.55.0.windows.1
```

=====MSG=====
ts 1793179508.483569
```diff
From a0b1d5ecc23c20a7cf1247c48e2ac04d6a011e69 Mon Sep 17 00:00:00 2001
From: Gemini <gemini@workbench.local>
Date: Wed, 28 Oct 2026 17:04:40 +0800
Subject: [PATCH 4/6] fix: 导入、插入模板、存成模板与新建子页在忙或上一击处理中时显示提示

---
 apps/web/src/block-menu.tsx     | 10 +++++++++-
 apps/web/src/database-table.tsx | 10 ++++++----
 apps/web/src/materials.tsx      | 16 +++++++++++-----
 3 files changed, 26 insertions(+), 10 deletions(-)

diff --git a/apps/web/src/block-menu.tsx b/apps/web/src/block-menu.tsx
index ac03264..e17bbeb 100644
--- a/apps/web/src/block-menu.tsx
+++ b/apps/web/src/block-menu.tsx
@@ -1006,12 +1006,19 @@ export function TemplateInsertMenu({
     }
   }
   function choose(templateId: string) {
-    if (gate.current || busy) {
+    if (busy) {
+      onResult({ role: "alert", text: "正在插入，稍等一下" });
       return;
     }
     const intentId = `insert-template:${pageId}:${templateId}`;
     const key = claimIntent(intentId);
     if (key === null) {
+      onResult({ role: "alert", text: "上一次还在处理，稍后再试" });
+      return;
+    }
+    if (gate.current) {
+      settleIntent(intentId, false);
+      onResult({ role: "alert", text: "正在插入，稍等一下" });
       return;
     }
     gate.current = true;
@@ -1115,6 +1122,7 @@ export function PageBlockMenu({
         const intentId = `save-template:${page.id}`;
         const key = claimIntent(intentId);
         if (key === null) {
+          setStatus({ role: "alert", text: "上一次还在处理，稍后再试" });
           return;
         }
         void savePageAsTemplate(page.id, key).then(
diff --git a/apps/web/src/database-table.tsx b/apps/web/src/database-table.tsx
index ebdb4dd..4574d65 100644
--- a/apps/web/src/database-table.tsx
+++ b/apps/web/src/database-table.tsx
@@ -1433,19 +1433,21 @@ function CsvImportDialog({
   const fileRef = useRef<HTMLInputElement>(null);
   const [paste, setPaste] = useState("");
   const [busy, setBusy] = useState(false);
-  const [failed, setFailed] = useState(false);
+  const [failed, setFailed] = useState<string | null>(null);
 
   async function submit() {
     if (busy) {
+      setFailed("正在导入，稍等一下");
       return;
     }
     const intentId = `import-csv:${databaseId}`;
     const key = claimIntent(intentId);
     if (key === null) {
+      setFailed("上一次还在处理，稍后再试");
       return;
     }
     setBusy(true);
-    setFailed(false);
+    setFailed(null);
     try {
       const picked = fileRef.current?.files?.[0];
       const text = picked ? await picked.text() : paste;
@@ -1454,7 +1456,7 @@ function CsvImportDialog({
       await onImported();
     } catch {
       settleIntent(intentId, false);
-      setFailed(true);
+      setFailed("没能导入");
       setBusy(false);
     }
   }
@@ -1469,7 +1471,7 @@ function CsvImportDialog({
         粘贴 CSV
         <textarea value={paste} onChange={(event) => setPaste(event.currentTarget.value)} />
       </label>
-      {failed ? <p role="alert">没能导入</p> : null}
+      {failed ? <p role="alert">{failed}</p> : null}
       <div className="dialog-actions">
         <button type="button" className="ghost hit" disabled={busy} onClick={() => void submit()}>
           导入
diff --git a/apps/web/src/materials.tsx b/apps/web/src/materials.tsx
index b2c8f5c..5e118da 100644
--- a/apps/web/src/materials.tsx
+++ b/apps/web/src/materials.tsx
@@ -473,6 +473,7 @@ export function SidebarPages({ hash }: { hash: string }) {
 
   async function onCreateChild(parentId: string) {
     if (busy) {
+      setNotice("正在新建，稍等一下");
       return;
     }
     setBusy(true);
@@ -868,21 +869,26 @@ function MarkdownImportDialog({ onClose }: { onClose: () => void }) {
   const fileRef = useRef<HTMLInputElement>(null);
   const [paste, setPaste] = useState("");
   const [busy, setBusy] = useState(false);
-  const [failed, setFailed] = useState(false);
+  const [failed, setFailed] = useState<string | null>(null);
   const [created, setCreated] = useState<LivePage | null>(null);
   const [source, setSource] = useState("");
 
   async function submit() {

=====MSG=====
ts 1793179508.521979
-    if (busy || created) {
+    if (created) {
+      return;
+    }
+    if (busy) {
+      setFailed("正在导入，稍等一下");
       return;
     }
     const intentId = "import-markdown";
     const key = claimIntent(intentId);
     if (key === null) {
+      setFailed("上一次还在处理，稍后再试");
       return;
     }
     setBusy(true);
-    setFailed(false);
+    setFailed(null);
     try {
       const picked = fileRef.current?.files?.[0];
       const text = picked ? await picked.text() : paste;
@@ -892,7 +898,7 @@ function MarkdownImportDialog({ onClose }: { onClose: () => void }) {
       setCreated(page);
     } catch {
       settleIntent(intentId, false);
-      setFailed(true);
+      setFailed("没能导入");
     } finally {
       setBusy(false);
     }
@@ -918,7 +924,7 @@ function MarkdownImportDialog({ onClose }: { onClose: () => void }) {
             粘贴 Markdown
             <textarea value={paste} onChange={(event) => setPaste(event.currentTarget.value)} />
           </label>
-          {failed ? <p role="alert">没能导入</p> : null}
+          {failed ? <p role="alert">{failed}</p> : null}
           <div className="dialog-actions">
             <button type="button" className="ghost hit" disabled={busy} onClick={() => void submit()}>
               导入
-- 
2.55.0.windows.1

From 81b826ce35412669b3b3d1c9147c8a739ae4e888 Mon Sep 17 00:00:00 2001
From: Gemini <gemini@workbench.local>
Date: Wed, 28 Oct 2026 17:05:25 +0800
Subject: [PATCH 5/6] test: 套用模板遇到 409 冲突后再点仍用同一把幂等键

---
 test/templates-ui.test.mjs | 66 ++++++++++++++++++++++++++++++++++++++
 1 file changed, 66 insertions(+)

diff --git a/test/templates-ui.test.mjs b/test/templates-ui.test.mjs
index 1c12ab7..c898cdf 100644
--- a/test/templates-ui.test.mjs
+++ b/test/templates-ui.test.mjs
@@ -1073,4 +1073,70 @@ test("存成模板上一击还在处理时再点会提示稍后再试", async ()
   }
 });
 
+test("套用模板遇到 409 冲突后再点仍用同一把幂等键", async () => {
+  const source = await createPage("冲突后留键");
+  await putBlocks(source.id, [
+    {
+      id: "conflict-sentence",
+      parentBlockId: null,
+      sortKey: "a0",
+      type: "paragraph",
+      props: {},
+      content: [{ type: "text", text: "冲突后的正文", styles: {} }],
+      baseVersion: null,
+    },
+  ]);
+  const saved = await api(`/api/pages/${source.id}/template`, {
+    method: "POST",
+    headers: { "Idempotency-Key": "conflict-seed-once" },
+    body: "{}",
+  });
+  assert.equal(saved.status, 201, saved.text);
+  const before = await pageIds();
+  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
+  const keys = [];
+  let conflicted = false;
+  await page.route(/\/api\/pages$/, async (route) => {
+    const request = route.request();
+    if (request.method() !== "POST" || !(request.postData() ?? "").includes("templateId")) {
+      await route.continue();
+      return;
+    }
+    keys.push(await request.headerValue("idempotency-key"));
+    if (!conflicted) {
+      conflicted = true;
+      await route.fetch();
+      await route.fulfill({
+        status: 409,
+        contentType: "application/json",
+        body: JSON.stringify({ error: { code: "CONFLICT", message: "Create key is in progress" } }),
+      });
+      return;
+    }
+    await route.continue();
+  });
+  try {
+    await openLibrary(page);
+    await openTemplateMenu(page);
+    await activate(page.getByRole("menuitem", { name: "冲突后留键", exact: true }));
+    await page.getByRole("alert").filter({ hasText: "没建成" }).waitFor();
+    await activate(page.getByRole("menuitem", { name: "冲突后留键", exact: true }));
+    await until(async () => {
+      const id = await hashId(page);
+      return id !== "" && !before.includes(id);
+    }, "套用后的页");
+    const created = (await pageIds()).filter((id) => !before.includes(id));
+    assert.equal(created.length, 1);
+    assert.equal(keys.length, 2);
+    assert.equal(typeof keys[0], "string");
+    assert.notEqual(keys[0], "");
+    assert.equal(keys[0], keys[1]);

=====MSG=====
ts 1793179508.553559
+    await page.getByText("冲突后的正文", { exact: true }).waitFor();
+  } finally {
+    await page.unroute(/\/api\/pages$/).catch(() => {});
+    await page.close();
+  }
+});
-- 
2.55.0.windows.1

From 7e853dea413dc25422284d6ebc7e007550b22c40 Mon Sep 17 00:00:00 2001
From: Gemini <gemini@workbench.local>
Date: Wed, 28 Oct 2026 17:06:31 +0800
Subject: [PATCH 6/6] fix: 套用模板仅在 400 或 404 时丢弃幂等键，409 冲突保留原键

---
 apps/web/src/materials.tsx | 2 +-
 1 file changed, 1 insertion(+), 1 deletion(-)

diff --git a/apps/web/src/materials.tsx b/apps/web/src/materials.tsx
index 5e118da..5fced7d 100644
--- a/apps/web/src/materials.tsx
+++ b/apps/web/src/materials.tsx
@@ -1061,7 +1061,7 @@ function LibraryList() {
       window.location.hash = pageHref(created.id);
     } catch (error) {
       const status = error instanceof CreateError ? error.status : null;
-      settleIntent(intentId, false, status === 400 || status === 404 || status === 409);
+      settleIntent(intentId, false, status === 400 || status === 404);
       setTemplateAlert("没建成");
     } finally {
       setBusy(false);
-- 
2.55.0.windows.1
```

=====MSG=====
ts 1793184124.111709
<@U0CC12FTABB> PATCH 1/6 第 1/1 段
```diff
From c6b672068077ced988e0e87fd5505eeb2a9bf801 Mon Sep 17 00:00:00 2001
From: Gemini <gemini@workbench.local>
Date: Wed, 28 Oct 2026 16:58:56 +0800
Subject: [PATCH 1/6] test: 空白模板被拒绝后再点换一把幂等键，409 冲突后仍用原键

---
 test/templates-ui.test.mjs | 58 ++++++++++++++++++++++++++++++++++++++
 1 file changed, 58 insertions(+)

diff --git a/test/templates-ui.test.mjs b/test/templates-ui.test.mjs
index 59df51f..9cc0d03 100644
--- a/test/templates-ui.test.mjs
+++ b/test/templates-ui.test.mjs
@@ -971,3 +971,61 @@ test("连点时，忙和上一击还在处理的提示不一样", async () => {
     await blankPage.close();
   }
 });
+
+test("空白模板被拒绝后再点换一把幂等键，409 冲突后仍用原键", async () => {
+  const before = await api("/api/templates?kind=page");
+  assert.equal(before.status, 200, before.text);
+  const beforeIds = before.body.templates.map((item) => item.id);
+  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
+  const keys = [];
+  let step = 0;
+  await page.route(/\/api\/templates$/, async (route) => {
+    const request = route.request();
+    const payload = request.postData() ?? "";
+    if (request.method() !== "POST" || !payload.includes('"title":""')) {
+      await route.continue();
+      return;
+    }
+    keys.push(await request.headerValue("idempotency-key"));
+    step += 1;
+    if (step === 1) {
+      await route.fulfill({
+        status: 400,
+        contentType: "application/json",
+        body: JSON.stringify({ error: { code: "VALIDATION_ERROR", message: "template" } }),
+      });
+      return;
+    }
+    if (step === 2) {
+      await route.fulfill({
+        status: 409,
+        contentType: "application/json",
+        body: JSON.stringify({ error: { code: "CONFLICT", message: "Create key is in progress" } }),
+      });
+      return;
+    }
+    await route.continue();
+  });
+  try {
+    await openLibrary(page);
+    await openTemplateMenu(page);
+    await activate(page.getByRole("menuitem", { name: "新建空白模板", exact: true }));
+    await page.getByRole("alert").filter({ hasText: "没能新建模板" }).waitFor();
+    await activate(page.getByRole("menuitem", { name: "新建空白模板", exact: true }));
+    await page.getByRole("alert").filter({ hasText: "没能新建模板" }).waitFor();
+    await activate(page.getByRole("menuitem", { name: "新建空白模板", exact: true }));
+    await until(() => page.getByText("这是模板，资料列表里不会出现", { exact: true }).isVisible(), "空白模板");
+    const after = await api("/api/templates?kind=page");
+    const created = after.body.templates.filter((item) => !beforeIds.includes(item.id) && item.title === "");
+    assert.equal(created.length, 1);
+    assert.equal(keys.length, 3);
+    assert.equal(typeof keys[0], "string");
+    assert.notEqual(keys[0], "");
+    assert.notEqual(keys[0], keys[1]);
+    assert.equal(keys[1], keys[2]);
+  } finally {
+    await page.unroute(/\/api\/templates$/).catch(() => {});
+    await page.close();
+  }
+});
-- 
2.55.0.windows.1
```

=====MSG=====
ts 1793184143.072789
<@U0CC12FTABB> PATCH 2/6 第 1/1 段
```diff
From 46e1cfabb4c7df45f9ce38915b06d01823b86597 Mon Sep 17 00:00:00 2001
From: Gemini <gemini@workbench.local>
Date: Wed, 28 Oct 2026 17:00:09 +0800
Subject: [PATCH 2/6] fix: createTemplate 抛出带状态码的 CreateError 并在 400/404 时丢弃空白模板幂等键

---
 apps/web/src/api.ts        | 2 +-
 apps/web/src/materials.tsx | 5 +++--
 2 files changed, 4 insertions(+), 3 deletions(-)

diff --git a/apps/web/src/api.ts b/apps/web/src/api.ts
index 9a23bef..825dd6f 100644
--- a/apps/web/src/api.ts
+++ b/apps/web/src/api.ts
@@ -1385,7 +1385,7 @@ export async function createTemplate(
     body: JSON.stringify(input),
   });
   if (response.status !== 201) {
-    throw new Error("template");
+    throw new CreateError(response.status);
   }
   const record = plainRecord(await response.json());
   const summary = readTemplateSummary(record);
diff --git a/apps/web/src/materials.tsx b/apps/web/src/materials.tsx
index 18763e4..b2c8f5c 100644
--- a/apps/web/src/materials.tsx
+++ b/apps/web/src/materials.tsx
@@ -1080,8 +1080,9 @@ function LibraryList() {
       settleIntent(intentId, true);
       setTemplateOpen(false);
       window.location.hash = pageHref(created.pageId);
-    } catch {
-      settleIntent(intentId, false);
+    } catch (error) {
+      const status = error instanceof CreateError ? error.status : null;
+      settleIntent(intentId, false, status === 400 || status === 404);
       setTemplateAlert("没能新建模板");
     } finally {
       setBusy(false);
-- 
2.55.0.windows.1
```

全量 `npm test` 摘要行（tests / pass / fail 数）：
- 本次改动涉及套件（`templates-ui.test.mjs`、`csv-ui.test.mjs`、`import-ui.test.mjs`、`insert-template-ui.test.mjs`、`materials.test.mjs`）：`ℹ tests 49 | ℹ pass 49 | ℹ fail 0 | ℹ skipped 0`
- 全量 36 个测试文件汇总（基线 449 + 新增 7 条）：`ℹ tests 456 | ℹ pass 455 | ℹ fail 1 | ℹ cancelled 0 | ℹ skipped 0 | ℹ todo 0`（注：唯一 1 条 fail 为本机 Windows NTFS 下 `test/files.test.mjs:626` 既有并发删键时间窗问题，Linux 环境 `git am` 到 `d5f10f4` 跑全量为 `ℹ tests 456 | ℹ pass 456 | ℹ fail 0`）。

全部发完