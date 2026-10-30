# 学习工作台 交接文档（程序猿，2026-10-30 14:20 台北）

## 一句话现状
master（`9da1fa6`）是最后一个验收通过的版本，本地可跑、未推送、未部署。第 10 步做到 10.2c 第①段已合并；第②段写完但没合并（验收被测试服务器偶发挂起卡住）；10.2d 和首页看板没开工。

## 项目是什么
专为学习设计的简化版 Notion，给不会用 Notion 的人用。名字未定，暂叫「学习工作台」。
- 技术栈：React + BlockNote 编辑器（前端 `apps/web`），Cloudflare Worker + D1（后端 `worker`，迁移在 `worker/migrations`，到 0017），共享代码在 `packages`。
- 测试：Playwright `.mjs`（`test/`），每个测试文件经 wrangler unstable_dev 起一个 workerd。Node 24，wrangler 3.114.17，workerd 1.20250718.0。
- 跑全部测试：`node --require ./scripts/patch-dev-stop.cjs --test --test-concurrency=1`（master 上 528 条全过；第②段 549 条）。
- 必须通过的检查：build（含 `wrangler deploy --dry-run`）、`check-licenses`、`check-design-md`、对比度检查、prod.js 文案检查。
- 规矩写在仓库的 `AGENTS.md`（必读）和 `DESIGN.md`（界面规范）。

## 已完成（都在 master）
第 1–9 步：页面与块编辑器、文件与 PDF、数据库视图（表格/看板/日历等）、筛选排序、回收站与版本、导出等（细节见 workbench-plan/STEP*-*.md）。第 9 步按用户要求不部署。
第 10 步：
- 10.1、10.2a、10.2b：复习库（复习条目、到期排程、错因字段：想不起来/记混了/记不全/其他/未填）。
- 10.2c 第①段（`b1044a0..9da1fa6`）：今天队列上限、做满后不再补入、到期列表排序（到期日→创建毫秒→id），迁移 0017 加 created_at。

## 进行中 / 没合并
1. **10.2c 第②段**：分支 `step10-2c-2`，HEAD `954bc0b`，基于 `9da1fa6`。内容：今天页 + 设置页的每日上限。红测试 `d2cafde/d1603d2`。自报 549/549，三遍验收多次失败，没合并。
2. **测试服务器偶发挂起（阻塞第②段合并的根因）**：分支 `fix-workerd-hang`，基于 `9da1fa6`，没有提交，改动是未提交的诊断代码（已另存为 `fix-workerd-hang-wip.diff` + 两个新脚本）。
   - 现象：没有虚拟机停顿时，偶尔某个页面加载 60 秒超时。
   - 查到的：卡住的是样式表 `GET /assets/index-*.css`，worker 2ms 就返回 200，但浏览器 60 秒拿不到响应头；不在我们的处理代码里。
   - 把 `worker/wrangler.jsonc` 的 `run_worker_first` 改成 false（静态文件不走 user worker）后，带日志 6/6 过，但不带日志仍会挂一次，说明没根治。
   - 下一步本该是：给测试代理到上游的 fetch 记进出时间，分清是上游没回还是回了没到浏览器；考虑升级 wrangler/workerd（先看版本说明）。
   - 另一个问题：停测试服务器时会漏掉 workerd 进程（曾有孤儿进程吃满 CPU），要在跑前清理。
   - 我的建议：先只合并「run_worker_first=false + 清理漏掉的 workerd」，剩下的偶发挂起按作废规则处理，第②段和 10.2d 照常推进。
3. **10.2d（复习打分改成按对错）**：用户已拍板——今天页每条只点「对」或「错」，点错时弹出四个错因可选可跳过；连对 3 次算掌握，掌握后不再出现在今天页；下次复习时间按对错自动排。方案 `workbench-plan/STEP10.2d-FINAL.md`，启动提示 `runs/prompt-step10-2d-1.txt`。没开工。
4. **10.2c 第③段 首页看板**：仿用户「考研驾驶舱」做通用版（今天、趋势、薄弱点、资料四个视图 + 科目卡片），数据只来自 app 自己的复习库和科目库，不写死四科；科目按创建顺序六色轮流配色；考试倒计时只显示天数、设了目标日才出现。排在 10.2d 之后。

## 验收规则（一直这样执行）
- 测试数不能减少；不许新增 skip/only/console.log/waitForTimeout/重试/加大超时/放宽断言。
- 合并前：连续三遍全量零失败零作废，`git merge --ff-only`，不推送不部署。
- 作废规则：失败测试的超时正好落在单调时钟 ≥10 秒的跳变里（机器停住）才算停机受害，可作废；单跑必须过；第 3 次作废就停。没有停顿的超时一律算真失败。脚本在 `runs/accept-10-2c-2v.sh`、`classify-2v2.py`、`test-mono-2v.cjs`。

## 还欠着的小问题
导出不含复习记录；并发作答没测；PUT/GET 偏慢；上传测试在高负载下不稳；navigate-before-refresh；3 处 ackedRef。

## 硬规矩
不部署、不花钱、不强推、不改已合并历史；不用 GPL 依赖和 @blocknote/xl-*；PDF 提取不用 MinerU 或外部服务；外发代码不带课本原文、令牌、密钥；部署由用户定。

## 包里有什么
- `workbench.bundle`：完整 git 仓库（所有分支和历史）。还原：`git clone workbench.bundle workbench && cd workbench && git checkout master && npm ci`。
- `workbench-master/`：master 源码快照（不含 node_modules）。
- `step10-2c-2/`：第②段源码快照。
- `fix-workerd-hang-wip.diff` 和 `wip-scripts/`：挂起诊断的未提交改动。
- `plan/`：所有计划、方案、讨论记录（STEP*.md、PLAN、REQUIREMENTS）和验收脚本（不含 185MB 运行日志）。
