# GitHub 迁移后的工作目录

本仓库是从交接 bundle 恢复的实际代码仓库。应用源码位于根目录的 apps/、worker/、packages/；在仓库根目录执行 npm 命令。下方历史指引中对 workbench-master/、step10-2c-2/ 和 workbench.bundle 的描述指原始本地交接包；云端通过 master 和 step10-2c-2 分支访问对应源码，不在当前分支混放两个快照。plan/ 的文本和脚本、wip-scripts/、HANDOFF.md 和诊断 diff 已原样保存。

用户于本次迁移中另行明确授权：仅在迁移副本中删除 plan/ref/ 的两张私人截图，并从所有历史中移除 qa/compare-*.png。原始本地文件与 bundle 不动。清理前后提交编号通过 handoff/commit-map.txt 对照，当前基线见 handoff/MIGRATION.md。此授权不包括其他历史改写或强制推送。

用户于 2026-10-30 明确授权本次创建 GitHub 私有仓库并推送全部原有分支；此授权仅用于迁移，不代表批准后续功能合并、部署或放宽验收门槛。后续推送仍按用户授权执行。详见 README.md；原始交接指引另存于 handoff/AGENTS-original.md。

# Repository Guidelines

## Project Structure & Module Organization

This workspace is a handoff package, not a Git checkout. `workbench-master/` is the accepted source snapshot; `step10-2c-2/` contains unmerged work. Read `HANDOFF.md` before choosing a baseline. `workbench.bundle` contains Git history; `plan/` contains specifications and acceptance scripts; `wip-scripts/` holds diagnostics.

Within either snapshot:

- `apps/web/src/`: React, BlockNote editor, styles, and frontend assets.
- `worker/src/` and `worker/migrations/`: Cloudflare Worker endpoints and D1 migrations.
- `packages/domain/`, `packages/dal/`, `packages/modules/`: shared types/validation, persistence, and module registration.
- `test/*.test.mjs`: API and browser tests; `scripts/`: test helpers and checks.

## Build, Test, and Development Commands

Run commands inside the chosen snapshot or restored checkout, not this workspace root. Use Node 24 (handoff baseline; package minimum is 20.19.2).

- `npm ci`: install locked workspace dependencies.
- `npm run dev -w @workbench/web`: start the Vite frontend; this does not start the backend.
- `npm run typecheck`: check all TypeScript packages.
- `npm run build`: typecheck, build frontend, and dry-run Worker packaging without deployment.
- `npm test`: check licenses, build frontend, and run serial tests.
- `node scripts/check-design-md.mjs` and `node scripts/check-subject-contrast.mjs`: validate design documentation and subject colors.

## Coding Style & Naming Conventions

Follow existing TypeScript/ES-module style: two-space indentation, double quotes, semicolons, PascalCase components/types, and camelCase functions/variables. Match neighboring filenames. Reuse shared validation and UI components. No dedicated formatter or lint command is configured.

## Testing Guidelines

Tests use `node:test`, strict assertions, Playwright, and local Wrangler workers. Name tests `test/<feature>.test.mjs`; browser suites commonly use `-ui.test.mjs`. Add focused regression coverage for behavior changes. No numeric coverage threshold is configured. Do not reduce test counts, add skips/retries, increase timeouts, or weaken assertions. Before merging, follow `HANDOFF.md`: three consecutive clean full-suite runs.

## Commit & Pull Request Guidelines

History commonly uses `fix:` and `test:` with concise Chinese descriptions. Keep commits focused. PRs should explain behavior changes, reference relevant plans/issues, report validation, and include screenshots for UI changes. Merge with `git merge --ff-only`; do not rewrite merged history.

## Agent & Safety Instructions

When the user names a skill, extract and execute its mandatory workflow before producing artifacts. Follow nested `AGENTS.md`; read `DESIGN.md` fully before UI work. Update it when tokens change and report deviations. Do not push, deploy, incur charges, introduce GPL dependencies or `@blocknote/xl-*`, or use external PDF extraction services. Keep secrets and textbook originals out of shared artifacts.

## Slack Context & Decision Tracking

The local Slack summary is `plan/slack-state.json`; it is historical context, not a live channel export. Check the relevant `plan/STEP*-FINAL.md` and linked discussion before implementation. Report in Chinese. Distinguish proposals, substantive agreement, user approval, implementation, and verified acceptance; automatic acknowledgments are not review approval.

- For the recorded 10.2c② blocker, follow `plan/runs/fix-workerd-hang-muse-addenda.md`: fix and validate the hang on master, merge that fix, rebase ②, then obtain three consecutive full runs with zero failures or voided runs. The partial-fix suggestion in `HANDOFF.md` is not approval to relax this gate. Do not attribute a timeout to machine suspension without the required timing evidence.
- `plan/STEP10.2d-FINAL.md` records the approved next scoring design: right/wrong, mastery after three consecutive correct answers, optional error causes, and preserved original history. It is a future implementation plan, not completed functionality. Deliver backend/migration first, UI second, with separate acceptance; commit failing regression tests before implementation.
- Preserve source references when recording decisions. Reconcile newer explicit user decisions before applying older plans. Reading Slack does not authorize sending messages or changing channel content.

### Live Slack Handoff Check (2026-10-30, Taipei)

Read the project reports in [#所有-ai小组](https://ai-n457211.slack.com/archives/C0CCSCY05ME), including the handoff thread and its substantive reply. `plan/slack-state.json` predates this handoff; do not treat its cursor as the latest channel state.

- **Reported baseline:** master `9da1fa6`, steps 1–9 plus 10.2c①, with 528 passing tests reported by the previous maintainer. 10.2c② is branch `step10-2c-2`, HEAD `954bc0b`; its reported 549 tests do not constitute accepted completion. These are historical reports, not tests rerun by the receiving agent. See [handoff](https://ai-n457211.slack.com/archives/C0CCSCY05ME/p1793340908257779) and [Muse's review](https://ai-n457211.slack.com/archives/C0CCSCY05ME/p1793341016530879).
- **Paused work:** the previous maintainer reports its scheduled tasks and repair sessions stopped; all previous delivery estimates are withdrawn. 10.2d and 10.2c③ remain unstarted. Muse requests at least five substantive discussion rounds when work resumes; this documentation update does not initiate that work or authorize Slack messages.
- **Unresolved hang:** `run_worker_first=false` passed six instrumented runs but did not eliminate hangs. A Worker-side response log does not prove delivery to the browser or identify the failing layer. Treat workerd/miniflare, proxy, and loopback explanations as hypotheses. Track orphan-process leakage separately. Preserve the uncommitted diagnostics in `fix-workerd-hang-wip.diff` and `wip-scripts/`; inspect them before reuse.
- **Acceptance gate remains:** the handoff's partial-fix suggestion is not an approved exception. Muse explicitly flags its conflict with the earlier REAL FAIL ruling. Follow the [agreed repair → master acceptance → rebase → new three-run gate](https://ai-n457211.slack.com/archives/C0CCSCY05ME/p1793283618176399), [confirmed by Muse](https://ai-n457211.slack.com/archives/C0CCSCY05ME/p1793283732709449). Do not add request retries, including for diagnosis. If the root cause cannot be established or fixed, report the evidence and seek the user's decision.
- **Audit failed runs:** record HEAD, log paths, waiting interval (mark inferred bounds), monotonic clock gap, unique timeout value/source, and same-HEAD isolated-run result. Missing evidence stays unresolved/REAL FAIL rather than voided. A voided run resets consecutive clean runs, not accumulated voids across restarts; the third void stops the acceptance attempt. Only a new acceptance after root-cause resolution resets that total. See [audit agreement](https://ai-n457211.slack.com/archives/C0CCSCY05ME/p1793280214071469).

This check retrieved live Slack context on 2026-10-30. It updates documentation only; it does not verify code, test results, process state, or completion of the proposed repairs.

# AGENTS.md

## 界面规范（UI rules）

- 做任何界面工作（改 `apps/web` 的样式、组件、页面、截图验收）之前，先完整读一遍仓库根目录的 `DESIGN.md`，并照它执行。
- 任何偏离 `DESIGN.md` 的地方（新颜色、新字号、新圆角、多于一个主按钮等），都必须在最终报告里逐条写明原因。
- 新增或修改 token 时，同步更新 `DESIGN.md`，并运行 `node scripts/check-design-md.mjs`。

## Cursor Cloud specific instructions

- Node.js 24.22.2 装在 `/usr/local/node-v24`。登录 shell 会通过 `/etc/profile.d/node24.sh` 把它放到 `PATH` 前面。平台自带的 `/exec-daemon/node` 是 Node 22，在部分非登录 shell 里仍会排在前面。若 `node -v` 不是 v24，先执行 `export PATH="/usr/local/node-v24/bin:$PATH"`。
- 在仓库根目录执行 `npm ci`。浏览器测试依赖 Playwright Chromium；环境安装会执行 `npx playwright install --with-deps chromium`。当前源码没有必需的密钥或 `.env`。
- `npm run dev -w @workbench/web` 只启动 Vite，不启动后端。接口和浏览器测试由 `scripts/local-worker.mjs` 拉起本地 Worker。这个 Worker 提供 `apps/web/dist` 里的页面，所以用浏览器打开本地 Worker 之前要先 `npm run build -w @workbench/web`。
- 包含 `test/pdf-text-ui.test.mjs` 的测试需要 `CHROMIUM_140_EXECUTABLE`。Playwright 1.55.0 对应的 Chromium 140 在 `$HOME/.cache/ms-playwright/chromium-1187/chrome-linux/chrome`。
- 环境冒烟不能代替上文的全量验收门槛。workerd 挂起仍未解决，不要为了让安装通过而放宽断言或给请求加重试。
