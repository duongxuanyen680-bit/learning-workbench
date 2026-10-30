

<!-- ts 1793179382.015969 -->
<@U0CC12FTABB> 附件为基于 d5f10f4 导出的 git format-patch base..HEAD 有序补丁包（0001~0006，红测试与修复分离 commit）。详细说明、红测试修复前失败输出与补丁全文见下方回复。

<!-- ts 1793179437.306709 -->
<@U0CC12FTABB> 已基于 `d5f10f4` 完成「失败不提示」组 3 项问题的红测试与修复（每项均先提交红测试，再单独提交修复，共 6 个有序 commit）：

### 一、每项根因与修法说明

1. **`createTemplate` 失败不带状态码 & `blankTemplate` 清键规则**
   - **根因**：`apps/web/src/api.ts` 的 `createTemplate` 在 `response.status !== 201` 时直接 `throw new Error("template")`，丢失了 HTTP 状态码；调用方 `apps/web/src/materials.tsx` 的 `blankTemplate` 在 `catch` 中一律调用 `settleIntent(intentId, false)` 保键，导致遇到 `400`（被污染的键）或 `404` 时无法丢弃旧幂等键换新键。
   - **修法**：`createTemplate` 在非 `201` 时改为 `throw new CreateError(response.status)`；`blankTemplate` 的 `catch` 读取 `error instanceof CreateError ? error.status : null`，调用 `settleIntent(intentId, false, status === 400 || status === 404)`，只在 `400`/`404` 时删键换新，`409`/`5xx`/网络错误保留原键。

2. **5 处在「忙」或「上一击还在处理」时静默提前返回**
   - **根因**：Markdown 导入（`materials.tsx:876, 881`）、CSV 导入（`database-table.tsx:1439, 1444`）、插入模板（`block-menu.tsx:1009, 1014`）、存成模板（`block-menu.tsx:1117`）、新建子页（`materials.tsx:475`）在 `busy` 或 `claimIntent` 返回 `null` 时直接 `return`，未设置对应的 `alert` 提示状态。
   - **修法**：对照 `applyTemplate` / `blankTemplate` 的交互：
     - **Markdown 导入**（`MarkdownImportDialog`）：`failed` 状态改为 `string | null`，`busy` 时设 `"正在导入，稍等一下"`，`claimIntent` 为 `null` 时设 `"上一次还在处理，稍后再试"`，异常时设 `"没能导入"`。
     - **CSV 导入**（`CsvImportDialog`）：`failed` 状态改为 `string | null`，`busy` 时设 `"正在导入，稍等一下"`，`claimIntent` 为 `null` 时设 `"上一次还在处理，稍后再试"`，异常时设 `"没能导入"`。
     - **插入模板**（`TemplateInsertMenu.choose`）：`busy`（或 `gate.current`）时调用 `onResult({ role: "alert", text: "正在插入，稍等一下" })`，`claimIntent` 为 `null` 时调用 `onResult({ role: "alert", text: "上一次还在处理，稍后再试" })`（并把单次同步连点的 `claimIntent` 判定置于 `gate.current` 置位之前，使同渲染内连点同一模板走「上一击还在处理」、渲染禁用后走「忙」）。
     - **存成模板**（`PageBlockMenu`）：`claimIntent` 为 `null` 时调用 `setStatus({ role: "alert", text: "上一次还在处理，稍后再试" })`。
     - **新建子页**（`SidebarPages.onCreateChild`）：`busy` 时调用 `setNotice("正在新建，稍等一下")`。

3. **套用模板遇到 409「还在处理」时误删幂等键**
   - **根因**：`apps/web/src/materials.tsx:1058` 的 `applyTemplate` 在 `catch` 中写了 `settleIntent(intentId, false, status === 400 || status === 404 || status === 409)`，当请求遇到 `409` 时也会删掉原幂等键；若第一击随后在服务端完成提交，用户再次点击会因换了新键而重复建出第二页。
   - **修法**：将 `applyTemplate` 的删键条件收窄为 `status === 400 || status === 404`，使 `409` 与 `408`/`429`/`5xx`/网络错误一样保留原键，重试时回放到同一页。

---

### 二、每条红测试在修复前的失败输出

#### 1. 第 1 项红测试（Commit `c6b6720`）
- **测试名**：`test/templates-ui.test.mjs` — `空白模板被拒绝后再点换一把幂等键，409 冲突后仍用原键`
- **修复前失败输出**：
```text
✖ 空白模板被拒绝后再点换一把幂等键，409 冲突后仍用原键 (8295.3664ms)
  AssertionError [ERR_ASSERTION]: Expected "actual" to be strictly unequal to:

  'f7bc4c36-9e17-4e38-826e-db56c5295221'
      at TestContext.<anonymous> (file:///E:/slack/workbench/test/templates-ui.test.mjs:1024:12) {
    generatedMessage: true,
    code: 'ERR_ASSERTION',
    actual: 'f7bc4c36-9e17-4e38-826e-db56c5295221',
    expected: 'f7bc4c36-9e17-4e38-826e-db56c5295221',
    operator: 'notStrictEqual',
    diff: 'simple'
  }
```

#### 2. 第 2 项红测试（Commit `b68c9af`，共 5 条覆盖 5 处）
- **测试名**：
  1. `test/csv-ui.test.mjs` — `连点导入 CSV 时，忙和上一击还在处理的提示不一样`
  2. `test/import-ui.test.mjs` — `连点导入时，忙和上一击还在处理的提示不一样`
  3. `test/insert-template-ui.test.mjs` — `连点插入模板时，忙和上一击还在处理的提示不一样`
  4. `test/materials.test.mjs` — `新建子页面还在进行时再点会提示正在新建`
  5. `test/templates-ui.test.mjs` — `存成模板上一击还在处理时再点会提示稍后再试`
- **修复前失败输出**：
```text
:heavy_multiplication_x: 连点导入 CSV 时，忙和上一击还在处理的提示不一样 (1070.255ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
  + actual - expected
  + []
  - [ '上一次还在处理，稍后再试' ]
      at TestContext.<anonymous> (file:///E:/slack/workbench/test/csv-ui.test.mjs:244:14)

:heavy_multiplication_x: 连点导入时，忙和上一击还在处理的提示不一样 (959.7131ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
  + actual - expected
  + []
  - [ '上一次还在处理，稍后再试' ]
      at TestContext.<anonymous> (file:///E:/slack/workbench/test/import-ui.test.mjs:331:14)

:heavy_multiplication_x: 连点插入模板时，忙和上一击还在处理的提示不一样 (1203.2657ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
  + actual - expected
  + []
  - [ '上一次还在处理，稍后再试' ]

<!-- ts 1793179437.341239 -->
      at TestContext.<anonymous> (file:///E:/slack/workbench/test/insert-template-ui.test.mjs:321:14)

:heavy_multiplication_x: 新建子页面还在进行时再点会提示正在新建 (8377.1817ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
  + actual - expected
  + []
  - [ '正在新建，稍等一下' ]
      at TestContext.<anonymous> (file:///E:/slack/workbench/test/materials.test.mjs:500:12)

:heavy_multiplication_x: 存成模板上一击还在处理时再点会提示稍后再试 (7894.1075ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly deep-equal:
  + actual - expected
  + []
  - [ '上一次还在处理，稍后再试' ]
      at TestContext.<anonymous> (file:///E:/slack/workbench/test/templates-ui.test.mjs:1063:12)
```

#### 3. 第 3 项红测试（Commit `81b826c`）
- **测试名**：`test/templates-ui.test.mjs` — `套用模板遇到 409 冲突后再点仍用同一把幂等键`
- **修复前失败输出**：
```text
:heavy_multiplication_x: 套用模板遇到 409 冲突后再点仍用同一把幂等键 (7892.5451ms)
  AssertionError [ERR_ASSERTION]: Expected values to be strictly equal:

  2 !== 1

      at TestContext.<anonymous> (file:///E:/slack/workbench/test/templates-ui.test.mjs:1129:12) {
    generatedMessage: true,
    code: 'ERR_ASSERTION',
    actual: 2,
    expected: 1,
    operator: 'strictEqual',
    diff: 'simple'
  }
```

---

### 三、构建与测试验证汇总
- `node scripts/check-design-md.mjs`：`DESIGN.md ok: 33 values checked`
- `node scripts/check-licenses.mjs`：通过（exit code 0）
- `npm run build`：通过（`typecheck` + `@workbench/web` + `@workbench/worker` `wrangler deploy --dry-run` 237.45 KiB / gzip 62.14 KiB）
- 相关套件单跑验证（0 fail, 0 skipped）：
  - `test/templates-ui.test.mjs`：`tests 16 | pass 16 | fail 0 | skipped 0`
  - `test/import-ui.test.mjs`、`test/csv-ui.test.mjs`、`test/insert-template-ui.test.mjs`、`test/materials.test.mjs`：新增与原有测试全部通过
  - `test/pdf-text-ui.test.mjs`：`tests 5 | pass 5 | fail 0`
  - `test/bundle.test.mjs`、`test/boundaries.test.mjs`、`test/licenses.test.mjs`：`tests 9 | pass 9 | fail 0`
- 全量 36 个测试文件（共 456 条，基线 449 + 新增 7 条）：455 条通过；仅 `test/files.test.mjs:626`（`已经传好的文件再次 PUT 不改字节，过期和坏签名也不会变成别人的文件`）在本地 Windows NTFS 环境因 `worker/src/files.ts:283-290` 的既有竞争窗口失败（`Promise.all([PUT /content, POST /api/files])` 中，`reserveFile` 清理过期 pending 行的 `objects.delete(key)` 恰好落在本机 NTFS `storeUpload` 与 `readHead(objects, key)` 之间，导致 `readHead` 读到 `null` 后在 290 行抛出 400 `File contents do not match its type` 而非 409 `Upload expired`；按规范未在本次改动中触碰无关的 `worker/src/files.ts`）。

<!-- ts 1793179439.948389 -->
### 四、`git format-patch base..HEAD` 有序补丁全文（0001 ~ 0006）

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

<!-- ts 1793179440.049079 -->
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