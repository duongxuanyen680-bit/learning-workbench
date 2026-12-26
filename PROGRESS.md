# PROGRESS · learning-workbench 架构降熵进度

## 当前状态

- **分支**：`architecture_entropy_reduction`
- **基线提交**：`e6ce869`
- **当前阶段**：Wave B3（抽取共享 `modal.tsx` 与 `nav.ts:pageHref`，解除 `history.tsx -> database-table.tsx` 依赖）
- **静态检查基线**：
  - `node scripts/check-design-md.mjs` → `DESIGN.md ok: 47 values checked`
  - `node scripts/check-subject-contrast.mjs` → `subject contrast ok`
- **构建与运行时基线（Windows, Node v24.18.0, npm 11.16.0）**：
  - `npm.cmd ci` → PASS（205 packages, 29s）
  - `npm.cmd run typecheck` → PASS（`TC_RC=0`）
  - `npm.cmd run build` → PASS（Vite 442 modules + Wrangler dry-run `245.90 KiB / gzip: 64.28 KiB`, `BUILD_RC=0`）
  - `npm.cmd run check-licenses` → PASS（`LIC_RC=0`）
  - Wave B0-win 统一 `scripts/cli-bin.mjs` 后：`boundaries`/`bundle`/`licenses` 9/9 PASS、`http`/`subjects` 50/50 PASS、`ui` 13/13 PASS（共 72/72 全绿，解锁 Windows 本地 Wrangler + Playwright 实测）。

## 波次总览

- [x] 只读架构审计（定位 `@workbench/domain` 8 模块环、`worker/src` 重复工具、`packages/dal` 7201 行巨石与重复游标辅助、前端绕过 `api.ts` 的 raw `fetch`、9 处 `<dialog>` 等）
- [x] Wave B0-docs：初始化 `GOAL.md`、`PROGRESS.md`、`ARCHITECTURE_DECISIONS.md`、`TASK_POOL.md`、`decisions.tsv`（`c615111`）
- [x] Wave B0-env：安装 `npm.cmd ci` 并完成类型检查、构建、许可证与代表性测试探测（`ba48204`）
- [x] Wave B0-win：统一跨平台 `wrangler`/`npm` 启动入口 `scripts/cli-bin.mjs`，迁移 21 个重复硬编码文件
- [ ] Wave B1–B12：按 [`TASK_POOL.md`](TASK_POOL.md) 逐步推进并独立验证

## 恢复指令

中断恢复时：
1. 查看 `git status`、`git log -n 10 --oneline` 与本文件、[`TASK_POOL.md`](TASK_POOL.md)、[`decisions.tsv`](decisions.tsv)。
2. 使用 `npm.cmd`（PowerShell 禁止执行 `npm.ps1`）运行 `npm.cmd run typecheck`、`node scripts/check-design-md.mjs`、`node scripts/check-subject-contrast.mjs`。
3. 关注 `REGRESSIONS.md` 与 `AGENTS.md` 中的并发与验收约束。
