/poteto-mode /ponytail 使用 pstack 技能：tdd、principle-model-the-domain、principle-foundational-thinking、principle-type-system-discipline、principle-fix-root-causes、principle-make-operations-idempotent、principle-test-behavior-not-implementation、principle-prove-it-works、blast-radius；TypeScript 用 typescript-best-practices。

开工第一件事（硬性要求）：必须用 read_file 文件读取工具（不许用 grep 代替）读 poteto-mode SKILL.md 全文，全程按它做；然后逐个用 read_file 读下面每个 SKILL.md 全文，一个都不能少（找不到的照实在报告里写明）：
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/poteto-mode/SKILL.md
/home/box/.grok/installed-plugins/ponytail-3d1ab158/skills/ponytail/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/tdd/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-model-the-domain/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-foundational-thinking/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-type-system-discipline/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-fix-root-causes/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-make-operations-idempotent/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-test-behavior-not-implementation/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-prove-it-works/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/blast-radius/SKILL.md
/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/typescript-best-practices/SKILL.md
最终报告必须列出「实际读过的技能」及完整路径。

学习工作台第 10 步 10.2a「排程纯函数 + 复习库模板 + 复习记录表 + 台北日期」。工作区 /workspace/workbench-wt/step10-review，分支 step10-review（从 master BASE_COMMIT 拉出，即 10.1 合并后的 master，npm test 基线 BASELINE_TESTS 项，基线结果 BASELINE_RESULT；依赖已 npm ci，不改锁文件，不装新 npm 包）。先读 AGENTS.md 和 DESIGN.md 并遵守。
背景用 read_file 读 /workspace/workbench-plan/STEP10.2-PLAN.md（本步范围和验收以其中「通用验收」和「10.2a」两节为准，「冲突处理」一节说明了各材料不一致时怎么定），再读 /workspace/workbench-plan/STEP10-DASH-ROUND4.txt、/workspace/workbench-plan/STEP10-DASH-ROUND5.txt 了解来由。只做 10.2a，不做 10.2b 以后：不做科目库、颜色、目标日期，不做任何界面（队列页、撤销按钮、首页、侧栏、趋势、薄弱点都不动），首页粒子背景这一步也不动。
先进 plan 模式写计划，计划通过后再动代码。计划里先写清核心类型（复习行、档位、状态、复习记录、错因键、复习会话）和非法状态怎么在类型上排除，再写模块放哪（纯函数放 @workbench/domain，存储和接口放 worker），最后写测试清单，逐条对上 STEP10.2-PLAN.md 的 10.2a 第 1–19 条。

要点（细节以 STEP10.2-PLAN.md 为准）：
① 台北日期：todayTaipei(now) 一处实现，所有到期判断只用它；假时钟测 UTC 15:59:59 / 16:00:00 和台北 23:59 / 00:01；测试在非 +8 时区下也要过。
② 排程纯函数：默认阶梯 1、2、4、7、15、30 天（库设置可改，中途改不回溯）；新行明天到期、1 天档、学习中；记得升档；忘了回 1 天档明天到期、当天不再进队列；30 天档再记得即毕业为已掌握；重新加入回 1 天档；到期 = 学习中且到期日 ≤ 今天（含逾期），按逾期天数从多到少；每日上限默认 30 可改，顺延和新到期合并计算，第二天不丢顺延。全部单元测试。
③ 复习库模板：预建类型（错题/卡片）、档位、到期日、状态、来源（可空）、科目 id（可空 = 不归类）；重复套用幂等。
④ 复习记录表（只追加）：字段按 10.2a 第 12 条（复习行 id、作答当时科目 id、创建时间 UTC 毫秒、台北日期、结果、作答前档位、作答后档位、作答前状态、应复习日期、下次到期日、错因键可空、会话 id）。改记录、删记录的接口一律拒绝，唯一例外是撤销。新加编号顺延的迁移文件，不改旧迁移。
⑤ 错因：只收固定键 forgot / confused / incomplete / other 或空，显示文字放一张对照表（想不起来 / 记混了 / 记不全 / 其他），分组时空值为「未填」；「其他」不收自由文本；只能随「忘了」提交；四条定义写进文档；改对照表措辞旧记录分组不变。
⑥ 会话与撤销（服务端）：每次进队列服务端发新会话 id，每用户只认最新会话；撤销三条件（当前会话、记录 id = 该会话最后一条、复习行没删没进垃圾箱），旧 id、新作答后发旧 id、连撤各一条拒绝测试；回滚按记录里的作答前档位、应复习日期、作答前状态，请求体里的状态一律忽略，只删那一行记录不写新行。
⑦ 派生纯函数 activity、streaks、dueBySubject，不设缓存计数；撤销后三者回到作答前。
⑧ 种子生成器：假时钟写死 UTC+8，60 天、3 科目，场景按 10.2a 第 19 条，后续 10.2c/d 复用。

先写会失败的测试并单独提交（确认先失败，报告里贴失败输出），再实现并另行提交。
要求：npm test 全过且不少于 BASELINE_TESTS 项（10.1 合并后的数）；不删改旧断言、不放宽；不新增 skip/only/console.log/waitForTimeout；不靠加等待凑过。合并前全量 npm test 连跑 3 遍都要过；同一条测试第二次抖动就停下查根因，写进仓库根目录 REGRESSIONS.md（格式照 10.1 已有条目）。npm run build（含 deploy --dry-run）、node scripts/check-licenses.mjs、node scripts/check-design-md.mjs 过；worker/dist/prod.js 无测试身份词（test-identity、x-workbench-test-user、usr_test_a、usr_test_b、x-workbench-test-workspace、test-main、x-workbench-test-now）。测试跑完把被覆盖的 qa/ 旧截图 git checkout 还原，不提交无关截图。
不部署、不用远程资源、不花钱、不强推、不改写历史，不加 GPL 依赖或 @blocknote/xl-*，不动 master 和其他 worktree；/workspace/kanban-src 和 /workspace/kaoyan 只读；绝不碰 tmux gu。PDF 相关不许用 MinerU 或任何外部服务。
完成后在 step10-review 提交。
最终报告（中文）：实际读过的技能及完整路径；核心类型和模块位置；10.2a 第 1–19 条逐条对应的测试名；新增测试先失败的证据；迁移文件名；3 遍全量测试数和结果；构建和检查结果；REGRESSIONS.md 新增条目（没有就写没有）；提交哈希；遗留。
