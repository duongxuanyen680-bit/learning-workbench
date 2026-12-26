# PROGRESS · learning-workbench 架构降熵进度

## 当前状态

- **分支**：`architecture_entropy_reduction`
- **基线提交**：`e6ce869`
- **当前阶段**：Wave B0（持久化治理文件初始化与运行基线验证）
- **静态检查基线**：
  - `node scripts/check-design-md.mjs` → `DESIGN.md ok: 47 values checked`
  - `node scripts/check-subject-contrast.mjs` → `subject contrast ok`
- **运行时基线**：`node_modules` 尚未安装；待 Milestone 1 Step 7 执行 `npm.cmd ci` 并探测纯 Node、Wrangler API 与 Playwright UI 测试。

## 波次总览

- [x] 只读架构审计（定位 `@workbench/domain` 8 模块环、`worker/src` 重复工具、`packages/dal` 7201 行巨石与重复游标辅助、前端绕过 `api.ts` 的 raw `fetch`、9 处 `<dialog>` 等）
- [ ] Wave B0-docs：初始化 `GOAL.md`、`PROGRESS.md`、`ARCHITECTURE_DECISIONS.md`、`TASK_POOL.md`、`decisions.tsv`
- [ ] Wave B0-env：安装 `npm.cmd ci` 并完成类型检查、构建、许可证与代表性测试探测
- [ ] Wave B1–B12：按 [`TASK_POOL.md`](TASK_POOL.md) 在 Milestone 2 逐步推进并独立验证

## 恢复指令

中断恢复时：
1. 查看 `git status`、`git log -n 10 --oneline` 与本文件、[`TASK_POOL.md`](TASK_POOL.md)、[`decisions.tsv`](decisions.tsv)。
2. 使用 `npm.cmd`（PowerShell 禁止执行 `npm.ps1`）运行 `npm.cmd run typecheck`、`node scripts/check-design-md.mjs`、`node scripts/check-subject-contrast.mjs`。
3. 关注 `REGRESSIONS.md` 与 `AGENTS.md` 中的并发与验收约束。
