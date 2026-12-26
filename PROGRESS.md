# PROGRESS · learning-workbench 架构降熵进度

## 当前状态

- **分支**：`architecture_entropy_reduction`
- **基线提交**：`e6ce869`
- **当前阶段**：已收敛（Wave B0–B11 全部完成，待最终复审）
- **静态检查基线**：
  - `node scripts/check-design-md.mjs` → `DESIGN.md ok: 47 values checked`
  - `node scripts/check-subject-contrast.mjs` → `subject contrast ok`
- **构建与运行时基线（Windows, Node v24.18.0, npm 11.16.0）**：
  - `npm.cmd ci` → PASS（205 packages, 29s）
  - `npm.cmd run typecheck` → PASS（`TC_RC=0`）
  - `npm.cmd run build` → PASS（Vite 448 modules + Wrangler dry-run `242.70 KiB / gzip: 63.63 KiB`, `BUILD_RC=0`）
  - `npm.cmd run check-licenses` → PASS（`LIC_RC=0`）
  - Wave B11 全量串行回归（显式传入全部 39 个 `test/*.test.mjs`，10m46s）：**530/533 PASS**（0 挂起、0 跳过、0 新增回归），仅命中 3 项既有基线/环境问题（`test/pdf-text.test.mjs:227` `HANDOFF.md` 词条、`test/pdf-text-ui.test.mjs:418` 缺 Linux `CHROMIUM_140_EXECUTABLE`、`test/files.test.mjs:683` 既有 `worker/src/files.ts:261-270` `putContent` 过期竞态）；`kaoyan-skills`（`d14de2a`）只读复核全绿（`SHARED_SYNC_OK`、`STATIC CHECK PASSED`、`TEST SUITE PASSED`）。

## 波次总览

- [x] 只读架构审计（定位 `@workbench/domain` 8 模块环、`worker/src` 重复工具、`packages/dal` 7201 行巨石与重复游标辅助、前端绕过 `api.ts` 的 raw `fetch`、9 处 `<dialog>` 等）
- [x] Wave B0-docs：初始化 `GOAL.md`、`PROGRESS.md`、`ARCHITECTURE_DECISIONS.md`、`TASK_POOL.md`、`decisions.tsv`（`c615111`）
- [x] Wave B0-env：安装 `npm.cmd ci` 并完成类型检查、构建、许可证与代表性测试探测（`ba48204`）
- [x] Wave B0-win：统一跨平台 `wrangler`/`npm` 启动入口 `scripts/cli-bin.mjs`，迁移 21 个重复硬编码文件
- [x] Wave B1–B11：按 [`TASK_POOL.md`](TASK_POOL.md) 全部完成并提交（B9 经 Deletion Test 跳过，见 ADR-006）

## 恢复指令

中断恢复时：
1. 查看 `git status`、`git log -n 10 --oneline` 与本文件、[`TASK_POOL.md`](TASK_POOL.md)、[`decisions.tsv`](decisions.tsv)。
2. 使用 `npm.cmd`（PowerShell 禁止执行 `npm.ps1`）运行 `npm.cmd run typecheck`、`node scripts/check-design-md.mjs`、`node scripts/check-subject-contrast.mjs`。
3. 关注 `REGRESSIONS.md` 与 `AGENTS.md` 中的并发与验收约束。
