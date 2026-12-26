# PROGRESS · learning-workbench 架构降熵进度

## 当前状态

- **分支**：`architecture_entropy_reduction`
- **基线提交**：`e6ce869`
- **当前阶段**：Wave B0 完成，待规划 Milestone 2（Waves B1–B12）
- **静态检查基线**：
  - `node scripts/check-design-md.mjs` → `DESIGN.md ok: 47 values checked`
  - `node scripts/check-subject-contrast.mjs` → `subject contrast ok`
- **构建与运行时基线（Windows, Node v24.18.0, npm 11.16.0）**：
  - `npm.cmd ci` → PASS（205 packages, 29s）
  - `npm.cmd run typecheck` → PASS（`TC_RC=0`）
  - `npm.cmd run build` → PASS（Vite 442 modules + Wrangler dry-run `245.90 KiB / gzip: 64.28 KiB`, `BUILD_RC=0`）
  - `npm.cmd run check-licenses` → PASS（`LIC_RC=0`）
  - 纯 Node 测试（`boundaries.test.mjs`, `review-queue.test.mjs` 及 `formula`/`markdown`/`csv`/`subjects` 纯逻辑部分）→ PASS（`24` 条纯 Node 用例通过）
  - Wrangler / Playwright / `bundle` 探测 → 在 Windows 上因 `node_modules/.bin/wrangler` 与 bare `"npm"` 触发 `ENOENT`（共涉及 `scripts/local-worker.mjs`、`scripts/screenshots.mjs` 及 16 个 `test/*.test.mjs` 重复硬编码），属典型跨平台启动命令缺少单一权威辅助函数问题，将在 Milestone 2 中按规划决定是否先收口为跨平台 `scripts/cli-bin.mjs`（不改变任何测试断言、超时或重试语义）。

## 波次总览

- [x] 只读架构审计（定位 `@workbench/domain` 8 模块环、`worker/src` 重复工具、`packages/dal` 7201 行巨石与重复游标辅助、前端绕过 `api.ts` 的 raw `fetch`、9 处 `<dialog>` 等）
- [x] Wave B0-docs：初始化 `GOAL.md`、`PROGRESS.md`、`ARCHITECTURE_DECISIONS.md`、`TASK_POOL.md`、`decisions.tsv`（`c615111`）
- [x] Wave B0-env：安装 `npm.cmd ci` 并完成类型检查、构建、许可证与代表性测试探测
- [ ] Wave B1–B12：按 [`TASK_POOL.md`](TASK_POOL.md) 在 Milestone 2 逐步推进并独立验证

## 恢复指令

中断恢复时：
1. 查看 `git status`、`git log -n 10 --oneline` 与本文件、[`TASK_POOL.md`](TASK_POOL.md)、[`decisions.tsv`](decisions.tsv)。
2. 使用 `npm.cmd`（PowerShell 禁止执行 `npm.ps1`）运行 `npm.cmd run typecheck`、`node scripts/check-design-md.mjs`、`node scripts/check-subject-contrast.mjs`。
3. 关注 `REGRESSIONS.md` 与 `AGENTS.md` 中的并发与验收约束。
