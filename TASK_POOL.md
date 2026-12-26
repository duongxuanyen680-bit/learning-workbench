# TASK_POOL · learning-workbench

| ID | 优先级 | 任务 | 依赖 | 状态 | 备注 |
| --- | --- | --- | --- | --- | --- |
| B0-docs | P0 | 初始化 `GOAL.md`、`PROGRESS.md`、`ARCHITECTURE_DECISIONS.md`、`TASK_POOL.md`、`decisions.tsv` | - | done | `c615111` |
| B0-env | P0 | 执行 `npm.cmd ci`，跑 `typecheck`/`build`/`check-licenses`/纯 Node 测试及 `http`/`ui`/`bundle` 探测 | B0-docs | done | `ba48204` |
| B0-win | P0 | 将 `wrangler` 与 `npm` 子进程启动收口到单一跨平台辅助模块 `scripts/cli-bin.mjs` | B0-env | done | `c6d4642`（72/72 测试全绿） |
| B1 | P0 | 抽取 `worker/src/http.ts` 公共辅助（`missing`、`listQuery`、`readBoundedBytes`/`readBoundedText`、`readBoundedJson`、`contentDisposition`） | B0-win | done | `733eeb1`（139/140 + `files` 复跑 9/9 PASS） |
| B2 | P0 | 消除 `@workbench/domain` 8 模块循环依赖并导出缺失常量（`PROPERTY_TYPES`、`VIEW_TYPES`、`ROLLUP_FNS`、`SUBJECT_COLOR_KEYS`、`MANUAL_SWATCHES`、`isManualSwatch`、`SubjectPublicList`），清除前端重复字面量 | B1 | done | `89b9ecf`（192/192 测试全绿） |
| B3 | P0 | 抽取共享 `apps/web/src/modal.tsx` 与 `pageHref`（`nav.ts`），解除 `history.tsx -> database-table.tsx` 依赖 | B2 | done | 67/67 UI 测试全绿 |
| B4 | P0 | 统一 `packages/dal/src/sql.ts` 共享分页/游标/类型/分块辅助，复用 `@workbench/domain` 的 `parseRowId` | B3 | done | 134/134 测试全绿（参数化 `maxCursor` 256/512） |
| B5 | P1 | 前端 HTTP 集中化至 `apps/web/src/api.ts`（共享 `requestJson`/`ApiError`），迁移 `subjects.tsx`（9 处）、`pdf-text.ts`、`file-block.tsx`、`pdf-view.tsx` 裸 `fetch`，收紧内部导出 | B2 | done | 55/56 PASS（`pdf-text.test.mjs:227` 因既有 `HANDOFF.md` 命中）+ `pdf-text-ui` 5/6 PASS（缺 Linux Chromium 140 路径） |
| B6 | P0 | 扩展 `test/boundaries.test.mjs` 与 `scripts/check-design-md.mjs`（环依赖、层级方向、裸 `fetch`、重复 `Modal`、领域常量 SSOT、CLI spawn SSOT） | B1–B5 | done | `DESIGN.md ok: 47 values checked`、`subject contrast ok`、`check-licenses` PASS、14/14 边界/产物/许可测试全绿 |
| B7 | P1 | 按域拆分 `packages/dal/src/index.ts`（1,977 行）为 `review.ts`/`files.ts` + 薄装配 `index.ts` | B4, B6 | done | `build` PASS；126/127 + `files.test.mjs` 复跑 9/9 PASS（`review.ts` 764L、`files.ts` 578L、`index.ts` 664L） |
| B8 | P1 | 按域拆分 `packages/dal/src/pages.ts`（5,057 行）为 `page-shared.ts`/`databases.ts`/`pages.ts`（保持门面不变） | B7 | done | `build` PASS；160/160 测试全绿（`page-shared.ts` 268L、`databases.ts` 1,999L、`pages.ts` 2,855L；`trashPageById` 回调解耦，零环依赖） |
| B9 | P2 | 抽取共享串行异步保存队列辅助，覆盖 `persistView`、`editor` 保存队列与 `titleWrites` | B5 | skipped | Deletion Test：三者并发与回滚不变量不同（`fix-ackedref`/`72a43ac`/per-page map），见 ADR-006 |
| B10 | P2 | 拆分 `apps/web/src/database-table.tsx`（2,411 行）与 `materials.tsx`（2,179 行） | B3, B5 | done | `build` PASS；122/122 UI/边界测试全绿（`database-dialogs.tsx` 1,277L、`database-table.tsx` 1,174L、`page-store.tsx` 278L、`sidebar-pages.tsx` 546L、`trash-page.tsx` 194L、`materials.tsx` 1,163L） |
| B11 | P2 | CSS token 卫生治理（抽取 `--shadow-float`、删除死选择器 `.db-rules`） | B6 | done | `DESIGN.md ok: 47 values checked`、`subject contrast ok`、`build` PASS、19/19 UI/分隔线/横滑测试全绿（顺带统一 `editor.css` `--bn-shadow-medium`） |
| B12 | P0 | 全量串行回归与跨仓收敛核验 | B1–B11 | done | `learning-workbench` 39 文件 530/533 PASS（仅 3 项既有基线/环境命中）+ `kaoyan-skills` `d14de2a` `SHARED_SYNC_OK`/`STATIC CHECK PASSED`/`TEST SUITE PASSED` |

## 待确认 / 暂缓事项

| 项 | 原因 | 当前处理 |
| --- | --- | --- |
| `DESIGN.md` 既有视觉偏差收敛（`.card` 圆角 14px→12px 与阴影、提示框 10px→12px、开关动效 `linear`→`ease-out`、字号 30px/13px） | 涉及可见 UI 样式变更，按 `AGENTS.md` 需对照截图验收与明确确认 | 记录待确认，不在无批准下改动视觉外观 |
| 删除 `--tone-1..4` 旧装饰色变量 | 源码零引用，但 `DESIGN.md` 正文仍有说明，需同步文档确认 | 在 B12 确认无外部依赖后处理或保留记录 |
| `worker/src/files.ts:19` 本地占位 `UPLOAD_SECRET` | 属配置/部署设计范围，且无授权修改生产配置 | 记录待确认 |
| `apps/web/src/App.tsx` `?demo=1` 示例卡片 | 需核实 `test/ui.test.mjs`/`polish.test.mjs` 是否引用 | 暂缓，B0 跑测后核查 |
| 偶发 workerd 挂起问题 | `AGENTS.md` 已定案按专门诊断计划推进，不属本次降熵重构范围 | 严禁通过放宽超时或加重试绕过 |
| `worker/src/files.ts:putContent` 过期竞态 | `worker/src/files.ts:261-270`：并发 `reserveFile` 在 `storeUpload` 与 `readHead` 间过期并删除 R2 对象，导致 `!head` 落入 `400 VALIDATION_ERROR "File contents do not match its type"` 而非 `409 CONFLICT "Upload expired"`；`git diff e6ce869..HEAD -- worker/src/files.ts` 确认 `putContent` 自基线未改动；B1/B7 单独复跑 9/9 PASS，B11 全量与单独复跑均命中（8/9） | 选 Option A 保持零语义改动，记录为待确认真实缺陷 |
| `test/pdf-text.test.mjs:227` 禁词命中 | 扫描到未改动的交接文档 `HANDOFF.md` 内含禁词字符串（非代码或构建产物） | 严禁改动 `HANDOFF.md`，记录为既有基线命中 |
| `test/pdf-text-ui.test.mjs:418` 环境缺失 | Windows 下不存在硬编码 Linux 路径 `/home/box/pw-1187-disabled/chromium-1187/chrome-linux/chrome`（`CHROMIUM_140_EXECUTABLE`） | 不弱化/跳过测试，记录为 Windows 环境命中 |
