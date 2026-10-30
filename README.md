# 学习工作台

React 19 + BlockNote 前端，Cloudflare Worker + D1 / R2 后端，npm workspaces 管理共享包。此仓库从本地交接 bundle 恢复，保留全部原有分支和提交拓扑；按用户 2026-10-30 的明确授权，仅在迁移副本中清理含私人信息的截图及相关历史。本次迁移不改变业务代码、依赖版本或功能验收状态。

## 目录与基线

- `apps/web/`：前端；`worker/src/`：后端；`worker/migrations/`：D1 SQL 迁移。
- `packages/domain/`、`packages/dal/`、`packages/modules/`：类型校验、持久化与模块注册。
- `test/`、`scripts/`：测试与检查工具；`DESIGN.md`：界面规范。
- `plan/`：保存计划、历史讨论和验收脚本；按用户决定排除 `plan/ref/` 下的两张私人 Notion 截图。部分历史脚本仍指向原维护机器路径，仅供参考，不能直接作为云端安装脚本运行。
- `HANDOFF.md`、`fix-workerd-hang-wip.diff`、`wip-scripts/`：原始交接和未提交诊断的独立存档。诊断 diff 未应用到业务代码；新诊断脚本与补丁配套保存。
- `handoff/AGENTS-original.md`：迁移前的交接包指引原件；当前目录说明见根目录 `AGENTS.md`。

默认分支保留 `master`，迁移前的已验收代码基线为 `9da1fa6534f300c669d7d6dd2e6f37117125c64d`。私人历史对比图 `qa/compare-*.png` 已从各分支历史移除，相关提交编号发生变化；迁移前后的提交对照保存在 `handoff/commit-map.txt`。
清理后的已验收代码基线为 `341ea911e54d68e4cd1960baf365e0b69427bd1b`；迁移准备提交仅在此基础上增加配置与交接资料。
`step10-2c-2` 迁移前为 `954bc0bc3e4161553d003611383d44f4a97e5a91`，清理后为 `51753b3984e33e8a2a584db1b2a358589affa25d`，仍未合并、未通过正式验收。10.2d 和 10.2c③ 尚未实施。
前维护者报告的 528/549 测试结果属于历史记录；迁移不等于重新验收。偶发测试挂起仍未解决，后续修复须遵守 `AGENTS.md` 和 `plan/runs/fix-workerd-hang-muse-addenda.md` 的门槛。

原始 `workbench-master/` 和 `step10-2c-2/` 快照已分别与对应迁移前分支逐字节校验，不再在此仓库重复存放；原始本地交接包和 bundle 保留不动。历史文档引用的旧提交编号可通过对照表查找。私人截图不影响应用运行；需要未来的界面对比时应使用不含私人信息的新参考图。

## 安装、开发与检查

使用 Node.js 24（`.nvmrc`），在仓库根目录运行；`.gitattributes` 保证文本使用 LF，避免 Windows 换行转换导致现有检查脚本误判：

```sh
npm ci
npm run typecheck
npm run build
npm run check-licenses
node scripts/check-design-md.mjs
node scripts/check-subject-contrast.mjs
```

`npm run build` 包含 Worker 打包预演（`wrangler deploy --dry-run`），不部署。
`npm run dev -w @workbench/web` 仅启动前端，后端不会同时启动。测试通过现有辅助工具启动本地 Worker。

浏览器测试需要安装 Playwright Chromium，并具备 Linux 系统依赖：

```sh
npx playwright install --with-deps chromium
npm test
```

`test/pdf-text-ui.test.mjs` 保留了旧环境的 Chromium 140 路径；新环境应把 `CHROMIUM_140_EXECUTABLE` 设置为该版本可用浏览器的绝对路径，再运行包含此文件的全量测试。锁定的 Playwright 版本和浏览器修订号可在安装后用 `npm ls playwright` 与 `npx playwright install --dry-run` 核对。不得因迁移而跳过测试或放宽断言。

## Codex Cloud

将私有 GitHub 仓库授权给 Codex，并在 Cloud environment 中选择该仓库和 `master` 分支。工作目录使用克隆后的仓库根目录；选择 Node 24 后执行上述安装命令。需要浏览器测试时，再安装 Chromium 及系统依赖，并配置上文的浏览器路径。云端环境的实际安装、运行与全量验收需在该环境中另行验证。

当前源码没有必需的 `.env` 文件或运行密钥，因此未添加空的 `.env.example`。`worker/wrangler.jsonc` 包含本地开发用的 D1 占位 ID 和 R2 绑定名称，应保留；真实云资源和凭据只在未来获准部署时单独配置。不要把 Cloudflare / GitHub 凭据、数据库内容、用户上传文件或课本原文提交到仓库。

官方环境配置说明：https://learn.chatgpt.com/docs/environments/cloud-environments
