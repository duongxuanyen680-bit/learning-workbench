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
