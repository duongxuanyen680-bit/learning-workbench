# TASK_POOL · learning-workbench

| ID | 优先级 | 任务 | 依赖 | 状态 | 备注 |
| --- | --- | --- | --- | --- | --- |
| B0-docs | P0 | 初始化 `GOAL.md`、`PROGRESS.md`、`ARCHITECTURE_DECISIONS.md`、`TASK_POOL.md`、`decisions.tsv` | - | done | `c615111` |
| B0-env | P0 | 执行 `npm.cmd ci`，跑 `typecheck`/`build`/`check-licenses`/纯 Node 测试及 `http`/`ui`/`bundle` 探测 | B0-docs | done | `ba48204` |
| B0-win | P0 | 将 `wrangler` 与 `npm` 子进程启动收口到单一跨平台辅助模块 `scripts/cli-bin.mjs` | B0-env | done | `c6d4642`（72/72 测试全绿） |
| B1 | P0 | 抽取 `worker/src/http.ts` 公共辅助（`missing`、`listQuery`、`readBoundedBytes`/`readBoundedText`、`readBoundedJson`、`contentDisposition`） | B0-win | done | 139/140 + `files.test.mjs` 复跑 9/9 PASS；记下 `files.ts:putContent` 既有竞态 |
| B2 | P0 | 消除 `@workbench/domain` 8 模块循环依赖并导出缺失常量（`PROPERTY_TYPES`、`VIEW_TYPES`、`ROLLUP_FNS`、`SUBJECT_COLOR_KEYS`、`MANUAL_SWATCHES`、`isManualSwatch`、`SubjectPublicList`），清除前端重复字面量 | B1 | in_progress | 注意 `load-ts.mjs` 无扩展名相对导入 |
| B3 | P0 | 抽取共享 `apps/web/src/modal.tsx` 与 `pageHref`（`nav.ts`），解除 `history.tsx -> database-table.tsx` 依赖 | B0-env | pending | 保留 `showModal()`/Esc/焦点归还语义 |
| B4 | P0 | 消除 `packages/domain/src/` 8 模块循环依赖（抽取 `errors.ts`/`primitives.ts`，清理 `csv.ts` 重复导入） | B2 | pending | 保持无扩展名相对导入 |
| B5 | P1 | 统一 `packages/dal/src/sql.ts` 共享分页/游标/类型辅助，复用 `@workbench/domain` 的 `parseRowId` | B4 | pending | 参数化 `maxCursor`（256 vs 512） |
| B6 | P1 | 前端 HTTP 集中化至 `apps/web/src/api/`（共享 `requestJson`/`ApiError`），迁移 `subjects.tsx`（9 处）、`pdf-text.ts`、`file-block.tsx`、`pdf-view.tsx` 裸 `fetch` | B2 | pending | 保留 `CreateError.status` 与幂等键丢键逻辑 |
| B7 | P0 | 扩展 `test/boundaries.test.mjs` 与 `scripts/check-design-md.mjs`（环依赖、层级方向、裸 `fetch`、重复 `Modal`、领域常量 SSOT） | B1–B6 | pending | 棘轮固化已治理边界 |
| B8 | P1 | 按域拆分 `packages/dal/src/index.ts`（2,058 行）为 `review.ts`/`subjects.ts`/`files.ts`/`modules.ts` + 薄装配 `index.ts` | B5, B7 | pending | 同步更新 `boundaries.test.mjs` SQL 白名单 |
| B9 | P1 | 按域渐进拆分 `packages/dal/src/pages.ts`（5,143 行）为内聚域模块（保持门面不变） | B8 | pending | 注意 D1 batch 与跨模块调用 |
| B10 | P2 | 抽取共享串行异步保存队列辅助，覆盖 `persistView`、`editor` 保存队列与 `titleWrites` | B6 | pending | 严守 `fix-ackedref` 与 `72a43ac` 竞态约束 |
| B11 | P2 | 拆分 `apps/web/src/database-table.tsx`（2,446 行）与 `materials.tsx`（2,176 行） | B3, B6 | pending | 保留 `useLayoutEffect` 与模板焦点保持 |
| B12 | P2 | CSS token 卫生治理（抽取 `--shadow-float`、评估死选择器 `.db-rules`） | B7 | pending | 遵守 `DESIGN.md` 与视觉一致性约束 |

## 待确认 / 暂缓事项

| 项 | 原因 | 当前处理 |
| --- | --- | --- |
| `DESIGN.md` 既有视觉偏差收敛（`.card` 圆角 14px→12px 与阴影、提示框 10px→12px、开关动效 `linear`→`ease-out`、字号 30px/13px） | 涉及可见 UI 样式变更，按 `AGENTS.md` 需对照截图验收与明确确认 | 记录待确认，不在无批准下改动视觉外观 |
| 删除 `--tone-1..4` 旧装饰色变量 | 源码零引用，但 `DESIGN.md` 正文仍有说明，需同步文档确认 | 在 B12 确认无外部依赖后处理或保留记录 |
| `worker/src/files.ts:19` 本地占位 `UPLOAD_SECRET` | 属配置/部署设计范围，且无授权修改生产配置 | 记录待确认 |
| `apps/web/src/App.tsx` `?demo=1` 示例卡片 | 需核实 `test/ui.test.mjs`/`polish.test.mjs` 是否引用 | 暂缓，B0 跑测后核查 |
| 偶发 workerd 挂起问题 | `AGENTS.md` 已定案按专门诊断计划推进，不属本次降熵重构范围 | 严禁通过放宽超时或加重试绕过 |
| `worker/src/files.ts:putContent` 过期竞态 | Wave B1 验证时 `test/files.test.mjs:683` 复现：并发 `reserve` 在 `storeUpload` 与 `readHead` 间过期并删除 R2 对象，导致返回 400 `File contents do not match its type` 而非 409 `Upload expired`；单独复跑 9/9 PASS | 记录为待确认真实缺陷，不在结构重构波次改语义 |
