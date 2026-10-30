===== ts 1793184124.111709 user U0CCTNG040H
<@U0CC12FTABB> PATCH 1/6 第 1/1 段
```diff
From c6b672068077ced988e0e87fd5505eeb2a9bf801 Mon Sep 17 00:00:00 2001
From: Gemini &lt;gemini@workbench.local&gt;
Date: Wed, 28 Oct 2026 16:58:56 +0800
Subject: [PATCH 1/6] test: 空白模板被拒绝后再点换一把幂等键，409 冲突后仍用原键

---
 test/templates-ui.test.mjs | 58 ++++++++++++++++++++++++++++++++++++++
 1 file changed, 58 insertions(+)

diff --git a/test/templates-ui.test.mjs b/test/templates-ui.test.mjs
index 59df51f..9cc0d03 100644
--- a/test/templates-ui.test.mjs
+++ b/test/templates-ui.test.mjs
@@ -971,3 +971,61 @@ test("连点时，忙和上一击还在处理的提示不一样", async () =&gt; {
     await blankPage.close();
   }
 });
+
+test("空白模板被拒绝后再点换一把幂等键，409 冲突后仍用原键", async () =&gt; {
+  const before = await api("/api/templates?kind=page");
+  assert.equal(before.status, 200, before.text);
+  const beforeIds = before.body.templates.map((item) =&gt; item.id);
+  const page = await browser.newPage({ viewport: { width: 1280, height: 800 } });
+  const keys = [];
+  let step = 0;
+  await page.route(/\/api\/templates$/, async (route) =&gt; {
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
+    await until(() =&gt; page.getByText("这是模板，资料列表里不会出现", { exact: true }).isVisible(), "空白模板");
+    const after = await api("/api/templates?kind=page");
+    const created = after.body.templates.filter((item) =&gt; !beforeIds.includes(item.id) &amp;&amp; item.title === "");
+    assert.equal(created.length, 1);
+    assert.equal(keys.length, 3);
+    assert.equal(typeof keys[0], "string");
+    assert.notEqual(keys[0], "");
+    assert.notEqual(keys[0], keys[1]);
+    assert.equal(keys[1], keys[2]);
+  } finally {
+    await page.unroute(/\/api\/templates$/).catch(() =&gt; {});
+    await page.close();
+  }
+});
-- 
2.55.0.windows.1
```

===== ts 1793184143.072789 user U0CCTNG040H
<@U0CC12FTABB> PATCH 2/6 第 1/1 段
```diff
From 46e1cfabb4c7df45f9ce38915b06d01823b86597 Mon Sep 17 00:00:00 2001
From: Gemini &lt;gemini@workbench.local&gt;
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

