/poteto-mode /ponytail 使用 pstack 技能：tdd、principle-fix-root-causes、principle-make-operations-idempotent、principle-test-behavior-not-implementation、principle-prove-it-works、blast-radius；TypeScript 用 typescript-best-practices。

开工第一件事（硬性要求）：必须用 read_file 文件读取工具（不许用 grep 代替）读 poteto-mode SKILL.md 全文，全程按它做；然后逐个用 read_file 读下面每个 SKILL.md 全文，一个都不能少（找不到的照实在报告里写明）：
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/poteto-mode/SKILL.md
/home/box/.grok/installed-plugins/ponytail-3d1ab158/skills/ponytail/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/tdd/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-fix-root-causes/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-make-operations-idempotent/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-test-behavior-not-implementation/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-prove-it-works/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/blast-radius/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/typescript-best-practices/SKILL.md
最终报告必须列出「实际读过的技能」及完整路径。

学习工作台第 10 步 10.1「第 9 步数据遗留 + 回归清单」。工作区 /workspace/workbench-wt/step10-fix，分支 step10-fix（从 master 72a43ac 拉出，npm test 基线 399 项；依赖已 npm ci，不改锁文件，不装新 npm 包）。先读 AGENTS.md 和 DESIGN.md 并遵守。
背景用 read_file 读 /workspace/workbench-plan/STEP10-ROUND5-DRAFT.txt 和 /workspace/workbench-plan/STEP10-ROUND6-ADDENDUM.txt。只做 10.1，不做 10.2 以后。
先进 plan 模式写计划，计划通过后再动代码。

① CSV 导入：用同一个幂等键重放、而正文变长时会多插行。查清根因（幂等键怎么算、重放时怎么判重），修到同键重放无论正文长短都不多插行；测试覆盖同键同正文、同键正文变长、同键正文变短、不同键。
② /changes 增量接口不记录彻底删除（清空回收站/永久删除）的页面。加删除记录（tombstone），客户端按游标拉增量能看到被彻底删除的页面 id；「来源已删」以后也走这条路径。并列排序和游标规则不变，旧客户端不受影响。若需迁移，新加编号顺延的迁移文件，不改旧迁移。
③ 新建仓库根目录 REGRESSIONS.md 回归清单：每条写测试名、抖动时间（台北）、根因、修法（或「未修，原因」），不许只写「重跑过了」。把 9.3、9.5、9.6、9.7 已知抖动都补进去，证据查 /workspace/workbench-plan 下 STEP9-*.md、runs/step9-status.md 和 runs/accept-9.*.log、runs/step9-*.log（只读）。至少包括 9.7 的「移到回收站后撤销」和「响应丢失后的空白模板」两条。另：10.1 开工前基线（2026-10-27 约 20:05 台北，master 72a43ac，runs/step10.1-baseline.log 只读）399 项 398 过，挂了 test/database-views.test.mjs:411「单列超过 200 张时，刚拖进去的卡片还在这一列」，page.goto 60 秒超时（openLibrary，第 141 行）。这是新抖动，要查根因并记进 REGRESSIONS.md；根因明确且能在 10.1 内修好就修（先写能复现的测试），修不了写明原因。
另外三条第 9 步遗留只写进 REGRESSIONS.md 的「遗留」一节，不修：旧 PDF 预览时才补抽；就绪前只改颜色不算待保存；npm ci 后 Wrangler 补丁要等下次 npm test 才重新打上。

先写会失败的测试并单独提交（确认先失败，报告里贴失败输出），再实现并另行提交。
要求：npm test 全过且不少于 399 项；不删改旧断言、不放宽；不新增 skip/only/console.log/waitForTimeout；不靠加等待凑过。合并前全量 npm test 连跑 3 遍都要过；同一条测试第二次抖动就停下查根因，写进 REGRESSIONS.md。npm run build（含 deploy --dry-run）、node scripts/check-licenses.mjs、node scripts/check-design-md.mjs 过；worker/dist/prod.js 无测试身份词（test-identity、x-workbench-test-user、usr_test_a、usr_test_b、x-workbench-test-workspace、test-main、x-workbench-test-now）。测试跑完把被覆盖的 qa/ 旧截图 git checkout 还原，不提交无关截图。
不部署、不用远程资源、不花钱、不强推、不改写历史，不加 GPL 依赖或 @blocknote/xl-*，不动 master 和其他 worktree；/workspace/kanban-src 和 /workspace/kaoyan 只读；绝不碰 tmux gu。PDF 相关不许用 MinerU 或任何外部服务。
完成后在 step10-fix 提交（含 REGRESSIONS.md）。
最终报告（中文）：实际读过的技能及完整路径；两条缺陷的根因（含实测证据）；改了哪些文件；新增测试名及先失败的证据；3 遍全量测试数和结果；构建和检查结果；REGRESSIONS.md 条目摘要；提交哈希；遗留。
