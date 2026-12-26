# ARCHITECTURE_DECISIONS · learning-workbench

## ADR-001：保留受测试与交接策略钉死的契约与存档目录

- **状态**：已采纳
- **背景**：仓库中存在 `worker/src/handler.ts` 的 `PLANNED` 404 路由、`packages/modules/registry.ts` 的 `sample.ping`、本地测试专用 `worker/src/test-main.ts` / `test-identity.ts` 以及 `handoff/`、`plan/`、`wip-scripts/`、`fix-workerd-hang-wip.diff`。
- **决策**：这些对象分别被 `test/http.test.mjs`、`test/ui.test.mjs`、`test/bundle.test.mjs` 或 `AGENTS.md` 明确钉死，架构降熵不得删除或改写其行为。
- **后果**：清理范围聚焦于真实重复实现、循环依赖、跨层泄漏与过宽模块，零破坏性变更。

## ADR-002：在 `packages/domain/src/` 与 `packages/dal/src/` 保持无扩展名相对 TS 导入

- **状态**：已采纳
- **背景**：`scripts/load-ts.mjs` 通过给相对路径追加 `.ts` 后缀实现 Node 直接加载 TypeScript 源码供 `test/*.test.mjs` 使用，不支持 `.js` 扩展名或目录 `index.ts` 隐式解析。
- **决策**：拆分 `packages/domain/src/` 与 `packages/dal/src/` 模块时，所有相对导入一律使用无扩展名路径（例如 `./errors`、`./sql`），并保持包入口 `src/index.ts` 导出面不变。
- **后果**：兼容 Vite、Wrangler、TypeScript bundler 解析与 `scripts/load-ts.mjs` 测试加载器。

## ADR-003：以 `test/boundaries.test.mjs` 与 `scripts/check-*.mjs` 作为架构防回归门禁

- **状态**：已采纳
- **背景**：目前 `test/boundaries.test.mjs` 仅检查 `modules` 包依赖与 `.prepare(` 出现位置，尚无循环依赖、层级方向、前端 `fetch` 集中度、重复 `Modal` 及领域常量唯一来源校验。
- **决策**：随 B1–B7 重构逐步把已收敛规范写入 `test/boundaries.test.mjs` 与 `scripts/check-design-md.mjs`，确保每条新规则在重构后稳定通过并能捕获真实回归。
- **后果**：减少对纯文字规范的依赖，便于多 Agent 并行演进时自动拦截越界改动。

## ADR-004：统一跨平台 `wrangler` 与 `npm` 子进程启动入口至 `scripts/cli-bin.mjs`

- **状态**：已采纳
- **背景**：21 个脚本与测试文件各自硬编码 POSIX 路径 `node_modules/.bin/wrangler` 或裸 `execFileSync("npm", ...)`，在 Windows PowerShell 上全部触发 `ENOENT`，导致本地无法运行 Wrangler D1 迁移、API 与 Playwright UI 测试。
- **决策**：新增 `scripts/cli-bin.mjs`，统一通过 `process.execPath` 执行 `node_modules/wrangler/bin/wrangler.js`（零 shell 风险、跨平台一致），并在 Windows 下以 `npm.cmd` 调用 `npm`。
- **后果**：消除 21 处重复启动代码，并在不弱化任何测试断言、超时或重试的前提下解锁 Windows 本地实测。


## ADR-005：以静态边界测试与设计规范脚本固化 Milestone 2 收敛结果

- **状态**：已采纳
- **背景**：Wave B1–B5 已消除 `@workbench/domain` 8 模块循环依赖、收敛 Worker HTTP 工具与 DAL 游标辅助、集中前端 `fetch` 至 `api.ts`、统一共享 `Modal` 并消除 POSIX `wrangler` 硬编码。
- **决策**：在 `test/boundaries.test.mjs` 固化零静态相对导入环、包层级方向（含 `worker/src/prod.ts` 传递闭包不触及测试入口）、前端唯一 HTTP 客户端、`http.ts`/`sql.ts`/`modal.tsx`/领域常量唯一实现及跨平台 CLI 约束；在 `scripts/check-design-md.mjs` 增设禁 `transition: all` 与禁 `var(--tone-` 棘轮。
- **后果**：后续重构与多 Agent 并行修改在运行单测时即能自动阻断边界回退。

## ADR-006：不强行合并 `persistView`、`editor` 保存队列与 `titleWrites`

- **状态**：已采纳（Deletion Test 决定跳过 B9）
- **背景**：最初计划将 `database-table.tsx` 的 `persistView`、`editor.tsx` 的 `tail` 保存链以及 `materials.tsx` 的 `titleWrites` 抽成共享串行异步保存队列辅助。
- **决策**：保持三处各自内聚实现，不引入合成抽象。三者各自编码了不同的并发与回滚不变量：`persistView` 依赖 `dbRef.current !== id` 先于 `ackedRef.current` 及 `reloadRows` 票号校验（`REGRESSIONS.md` `fix-ackedref`）；`editor.tsx` 需避免就绪前吸收未保存正文与默认属性回写（`72a43ac`）；`titleWrites` 是按页 id 隔离的改名串行表。统一抽象要么退化为浅包装，要么被迫暴露大量钩子泄漏内部实现。
- **后果**：零额外抽象层与回归风险，关键竞态约束留在各自调用现场。
