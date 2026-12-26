# GOAL · learning-workbench 架构降熵与规范治理

## 原始目标

对整个代码库进行系统性的架构降熵、规范化归一、模块解耦和复杂度治理，将其逐步演进为一个高度规整、极易理解、极易维护、适合大量 Agent 并行开发的工程系统。

核心思想：假设今天是产品诞生的第一天，但已经知道当前所有真实需求、业务约束和产品形态。通过安全、渐进、可验证的重构向理想状态收敛。

## 七项工程属性

1. **Single Source of Truth**：每种业务规则、数据定义、配置、状态和设计规范拥有唯一权威来源。
2. **Canonical Implementation**：同一语义、同一职责只保留一种标准实现；保留有真实调用方或明确契约要求的兼容能力。
3. **Deep Modules**：将复杂性封装在内部，通过简单稳定的接口暴露能力，减少浅模块和透传层。
4. **High Cohesion, Low Coupling**：模块职责、所有权与依赖方向清晰，消除循环依赖、隐式耦合与跨层访问。
5. **Locality of Change**：修改一个业务概念时尽可能只改一个逻辑位置。
6. **Deletion over Accumulation**：引入新标准实现时同步迁移旧调用方并删除旧实现，禁止新旧并存。
7. **Enforceable Architecture**：把确立的规范转化为机器可执行的检查（类型系统、边界测试、设计校验、契约测试与构建门禁）。

## 本仓库硬约束

- 严格遵守 `AGENTS.md`、`DESIGN.md`、`HANDOFF.md` 与 `plan/runs/fix-workerd-hang-muse-addenda.md`。
- 不推送、不部署、不产生费用、不改写已合并历史、不引入 GPL 依赖或 `@blocknote/xl-*`、不使用外部 PDF 提取服务。
- 不修改 `worker/migrations/*.sql`，不删除或改写 `fix-workerd-hang-wip.diff`、`wip-scripts/`、`plan/`、`handoff/`。
- 不减少测试数量，不新增 skip/only/重试/waitForTimeout，不加大超时，不放宽断言。
- 保留外部 HTTP API 契约、`PLANNED` 404 路由、`sample.ping` 模块及测试身份与生产包隔离。
- 修改界面 token 或样式时必须同步更新 `DESIGN.md` 并通过 `node scripts/check-design-md.mjs` 与 `node scripts/check-subject-contrast.mjs`。

## 验收标准

- 每种核心业务概念拥有明确的权威实现（以 `@workbench/domain`、`worker/src/http.ts`、`packages/dal/`、`apps/web/src/api` 等为清晰边界）。
- 核心模块间无循环依赖（消除 `@workbench/domain` 8 模块循环引用）。
- 前端统一经 `api.ts` 发起请求，通用对话框/链接辅助函数收口。
- `test/boundaries.test.mjs` 与 `scripts/check-design-md.mjs` 具备可执行架构防回归检查。
- 全部现有功能、数据兼容性、对外契约与测试覆盖保持完整。
