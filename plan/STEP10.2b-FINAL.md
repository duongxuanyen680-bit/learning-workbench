# 学习工作台 10.2b 最终计划（科目库 + 颜色 + 删科目保护 + 目标日期）

定稿：2026-10-28（台北）。来源：STEP10.2-PLAN.md「10.2b」节、runs/step10.2b-discussion.md、round2–5、step10.2b-muse-round5.md（Muse 15:37 台北回复「对齐基本无漏」+ 三条补充，已并入）。各材料冲突时以本文件为准。

## 范围
- 做：科目库（固定数据库，每科一行，复习库科目列引用它）、六色轮流配色与手动改色、删科目保护、用户设置里的「目标日期」。
- 不做（留 10.2c）：今天页、首页 hero、科目卡片 StatCard、倒计时显示、侧栏 N、粒子背景。不做备考航线、每科目标日期。
- 界面文案不出现「数据库」「序号」等内部词（测试断言）。
- 颜色：科目按创建顺序（color_seq，只增不减，删科目不回退）在 棕、红、橙、黄、绿、蓝 六色轮流；第 7 个与第 1 个同色；不跳过已占用色。
- `DELETE /api/settings/goal` 已取消：测试按现有路由框架实际返回 405 或 404（取一种写进报告），并确认数据不变。
- 迁移补 seq：旧行按 created_at、同时间再按 id 排序。

## 提交拆法（一步一提交，红测试先于修复）
① 红测试单独一个提交 → ② 迁移+dal → ③ domain 纯函数 → ④ DESIGN.md token + 对比度脚本 → ⑤ worker 接口 → ⑥a 科目库页 → ⑥b 删除对话框 → ⑦ 科目下拉 → ⑧ 目标日期设置 → ⑨ 截图+对比度复核 → 文档/REGRESSIONS。若某组需要追加红测试，也先单独提交。

## 验收清单 ①–⑨（第 5 轮定稿 + Muse 第 5 轮三条）

*A 定死*：删掉 `DELETE /api/settings/goal`，只留 `GET/PUT`。清空唯一路径 = PUT 两项都显式为空。加一条测试：DELETE 该路径返回 405（或路由不存在的 404，实施时按现有路由框架取一种并写进报告），且数据不变。

*goal PUT 校验顺序定死*（按你建议）：① 两项是否都出现，缺任一 → 400 `goal_incomplete` → ② 两项都空（goal_name trim 后为空）→ 清空 → ③ 一空一有 → 400 `goal_incomplete` → ④ 日期格式和真实日期 → 400 `goal_date_invalid` → ⑤ goal_name 控制字符 → 400 `name_invalid_chars` → ⑥ 长度 → 400 `name_too_long`。「缺字段 + 日期错」回 goal_incomplete。

*B 定死*：按 ①–⑨ 对齐（第 4 轮写 ①–⑥ 是笔误）。每个产品改动单独提交，红测试先于修复提交。

*① 失败测试*（单独一个提交，跑红）：下面 ②–⑧ 列的接口测和 domain 测先写好。

*② 迁移 0016 + dal*
• review_subjects(user_id, id, name, name_key, color_seq, color NULL, created_at)，UNIQUE(user_id, name_key)；users 加 next_subject_color_seq、goal_name、goal_on。
• migration: 3 个无 seq 旧行 → seq 按 created_at、同时间按 id 为 0/1/2，计数 = 3，再建一科拿 3；无科目行计数 = 0。
• migration: 迁移报告统计 items/logs 悬空行数，不改数据。
• seed: 种子先建科目再引用，断言悬空行数 = 0；依赖旧种子科目 id 的测试同步改。

*③ domain 纯函数*
• 颜色：seq%6 轮转棕红橙黄绿蓝，第 7 个 = 第 1 个；color=null 用序号色；gray 是灰；未知值/空串读成「默认」。
• 名字校验（科目名和 goal_name 同一个函数）：空 → name_required；中间 \n、\t、DEL、C1 → name_invalid_chars；首尾换行 trim 后合法；41 码点 → name_too_long、40 通过（按 trim → NFKC → 码点数）；组合 emoji（含 ZWJ）通过。
• name_key：全角字母/全角空格与半角重名；「数学」「數學」不重名；仅差零宽字符不重名。
• 不归类判定函数：空或悬空都算。

*④ DESIGN.md token + 对比度脚本*：六色和新增「忘了/逾期」红 token 写进 DESIGN.md；脚本对深浅两主题六色 + 红 + 灰过对比度，跑通是门槛。

*⑤ worker 接口*
• subjects: 建/列/改名/改色/删；列表按 color_seq、created_at、id 排，带 itemCount（一次 GROUP BY）；name_key 不出现在 GET。
• 重名：建重名 409 且计数不跳号（数学 → 数学 409 → 英语 seq 紧接数学）；并发同建同名一个 201 一个 409；改名只改大小写、只改色不报 409；改名去空格后为空 400 name_required；**改名到同用户另一已存在科目名 → 409（靠 UNIQUE(user_id, name_key)，改名与 name_key 在同一 batch 更新）**（Muse 第 5 轮 1）。
• 颜色写值：6 色键 + gray 通过，"default"/其它 400；color 缺席 = 不改，null = 恢复自动。
• 删除：有行 409 `{itemCount}`；moveTo=none 同 batch 移到不归类后删，回 `{movedCount}` = UPDATE meta.changes；开对话框后另一 tab 加 1 条，movedCount 多 1；另一 tab 先移走，movedCount=0 不报错；二次删 404；删后不归类计数、各科行数、到期日、档位不变；不连带删复习行。
• items: 引用不存在/已删/别人的科目 400 subject_not_found；URL 上科目找不到或别人的 404；悬空行读出来按不归类、别人科目不透名；手工悬空行不报错不丢行。
• 跨库：切换复习库后科目列表不变，科目操作不写错库。
• goal: 两项合法设定成功；只传日期、只传名字、一空一有、goal_name 全空格 + 合法日期 各 400 goal_incomplete；两项空串清空；非 YYYY-MM-DD 和 2026-02-30 各 400 goal_date_invalid；缺字段 + 日期错回 goal_incomplete；过去日期允许；goal_name 存去空格后的值；控制字符和超长走同一校验；DELETE 不再可用。

*⑥a 科目库页：列表/新建/改名/改色*
• UI: 「不归类（N 条）」固定顶上、不可删改；点进复习库带「科目：不归类」筛选，造 1 空 + 1 悬空，计数 2、列出这 2 条。
• UI: 改色菜单有「恢复自动」和「灰色」两项，灰块和无色描边看得出不同。
• UI: 粘贴带换行的名字照提交，显示服务端的 name_invalid_chars 提示。
• 页面不出现「数据库」「序号」字样。

*⑥b 删除拦截对话框*
• UI: 有行时文案「将 N 条复习行移到不归类」「到期日和档位不变」，删后提示用 movedCount。
• UI: movedCount=0 提示「科目已删除，没有需要移动的复习行」，不写「已移动 0 条」。
• UI: 0 条科目弹专用确认「这个科目下没有复习行，删除后不可恢复」，无「移到不归类」。
• UI: 二次删 404 不弹错，静默刷新、该科消失。

*⑦ 复习行科目下拉*
• UI: 选项 = 不归类 + 科目列表（带色块）；悬空行选中态落在「不归类」，下拉里没有悬空选项；打开不动不发 PATCH、不算 dirty；主动选不归类发 PATCH 写 NULL。

*⑧ 目标日期设置*
• UI: 名称 + 日期选择，设定、清空（PUT 两项空）；错误提示对应四个错误码 goal_incomplete / goal_date_invalid / name_invalid_chars / name_too_long，各一条 UI 测试（Muse 第 5 轮 2）；不收时刻。

*⑨ 截图和对比度复核*：科目库页窄/宽 × 深/浅、改色菜单（恢复自动 vs 灰色）、删除：有行对话框文案、0 条对话框文案各一张 + movedCount=0 删后提示（非对话框）一张（Muse 第 5 轮 3）、下拉、目标日期设置；对比度脚本再跑一遍。

*合并门槛*：全量 3 遍全过；构建、许可、design 检查、git 干净；抖一次查根因，同一条二抖停合并；回归清单照 10.1 格式记。


## 合并门槛（由主线验收，编码会话不合并）
全量 npm test 连跑 3 遍全过且测试数 ≥ master 基线 447；构建（含 deploy --dry-run）、check-licenses、check-design-md 过；prod.js 无测试身份词；git 干净、qa/ 旧截图还原；同一条测试二次抖动即停查根因，写 REGRESSIONS.md（10.1 格式）。
