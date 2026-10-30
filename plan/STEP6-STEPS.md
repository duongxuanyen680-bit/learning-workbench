# 学习工作台 第 6 步分步计划：资料模块 P5 更多视图（2026-10-24 18:05 台北时间写）

范围：只做资料模块 P5 更多视图，并收掉第 5 步表格留下的四件具体毛病。基线是已经含第 1 到第 5 步的 master。操作者给出的提交是 `b844a84`。本回合不能跑 git，没有自行核对这个提交。三条线各自一个 worktree，按顺序做。6.1 绿了才开 6.2，6.2 绿了才开 6.3。会话按 grok-4.7 xhigh 估。近几条线每条 1 到 3 小时，另加验收。这里按这个速度估，不用资料计划里 P5「约 12 小时」的旧数字。

视觉基准：`/workspace/workbench-plan/ref/notion-ref.png`。沿用 `DESIGN.md` 和 `AGENTS.md`。正文白底、侧栏浅灰、淡分隔线、选中用 `--hover`、字用 `--text` / `--muted`、系统无衬线、每个视图只有一个实心主按钮、焦点环 2px `--accent` 偏移 3px。不新增颜色、字号、圆角 token。状态不另做一套彩色标签，继续用已有徽标（`--hover` 底、`--muted` 字）加上分组文字（未开始、进行中、完成）。

用户拍板（沿用 2026-10-23，本步不再改）：上传仍是本地模拟。允许的文件类型仍不含 mp3、mp4。垃圾箱仍是 30 天。编辑器仍只用 BlockNote 核心包，不碰 `@blocknote/xl-*`。

本步做：在现有的那一个视图上切换类型。类型是表格、看板、列表、画廊、日历。看板按一个单选或状态分列，把卡片拖到另一列就改这个值。列表和画廊在选了同一个分组属性时，拖到另一组也改这个值。画廊的封面用这一行上的文件属性，不新做页面封面上传。日历按一个日期属性摆月历，拖到某一天就改这个日期。分组只有一层，不做子分组。筛选在保留现有 AND 数组的同时，增加 AND/OR 嵌套，最多 3 层。筛选、排序、类型、分组、封面属性、日期属性和嵌套筛选写进这一个视图，刷新还在。拖完之后切回表格，格子里是新值。拖拽可以用键盘完成。全部走 `forUser`，别人的视图是 404。

本步同时修四件第 5 步留下的毛病。没有排序时，行按已经写在页面上的 `sort_key` 排，不再按随机的行 id 排。两个窗口同时点「新建」时，同一次在途创建只落一行。状态徽标不再把行撑到 41px，画出来的行高跟虚拟滚动用的 40px（窄屏 44px）是同一个数。打开的行菜单和列菜单跟着页面和表格滚动走。

本步不做：第二套各自保存的命名视图、子分组、列拖拽、冻结列、时间线、图表、表单。关联、汇总、公式、分栏（P6）。模板、历史、反向链接（P7）。导入导出、CSV、增量同步（P8）。不把 `pages.cover` 做成上传。不在列内做手工排序。不改 `MAX_PAGE_SIZE`（仍是 50）。不把数据库行画进侧栏或六个主导航。

注意：`worker/migrations/` 里已有 `0001_init.sql`、`0002_user_accent.sql`、`0003_pages_tree.sql`、`0004_files_search.sql`、`0005_databases.sql`。下一号是 **0006**。这是列出目录得到的，本计划没有跑迁移。`database_views` 在 0001 已有，`type` 和 `config_json` 都在。现在每个库只插一行，`type` 固定 `'table'`，`config_json` 是 `{"filters":[],"sorts":[]}`。`pages.sort_key` 在 0003 已有，建行时已经写入，但 `loadRows` 没把它读出来，`orderRows` 在没有排序时只比行 id。`pages.cover` 只有列，没有任何读写。`@dnd-kit/core`、`@dnd-kit/sortable`、`@dnd-kit/utilities` 已在 `apps/web/package.json`，侧栏树已经用 `KeyboardSensor`。本步不装新的 npm 包。`test/` 里以 `test(` 开头的调用共 144 处，与本步要求的起点一致。这个数是搜索 `test/*.mjs` 得到的，本计划没有跑 `npm test`。

旧断言按下面处理，其余标题和断言一字不改。

- `test/databases.test.mjs` 里「视图保存后重启仍是那份筛选和排序，行序跟着变」对 PUT 的响应做了整份 `deepEqual`。请求体只有 `filters` 和 `sorts` 时，响应体也只能是这两项。多出来的 `type` 或 `filter` 会让这条旧断言失败。GET 详情可以多字段，因为旧测试只读 `detail.filters` 和 `detail.sorts`。
- 同文件「两级排序在第一键相同时按第二键排，空值在最后，再以行 id 稳定」要求显式排序打平时按行 id，不按创建时间。没有排序时才改用 `sort_key`。有排序时的平局规则不动。
- 「两个 AND 条件只留下同时满足的行」继续走 `filters` 数组。空数组仍然表示没有限制、行都在。不要把空数组改成「什么都不匹配」。
- 「不认识的旧视图配置当成没有筛选和排序」继续把 `{"columns":["a"]}` 读成空筛选、空排序，不能 500。
- `test/boundaries.test.mjs` 只允许 `packages/dal/src/index.ts`、`packages/dal/src/pages.ts`、`worker/src/test-identity.ts` 出现 `.prepare(`。新的 SQL 只能写进前两个文件。允许列表一字不改。
- `test/http.test.mjs` 用 `INSERT INTO database_views ... type 'table'` 和 `INSERT INTO pages` 的现有列清单。0006 给 `pages` 加的 `create_key` 必须可空，不能让这些旧插入失败。SQLite 的 UNIQUE 允许多个 NULL，没有键的行可以有很多条。
- `test/database-table.test.mjs`「筛选和排序保存后，刷新菜单条件和行顺序还在」点的是「筛选和排序」「添加条件」「条件 1 操作」「条件 1 值」「添加排序」「排序 1 方向」「保存」。这些名字留下。默认仍是一层 AND。没使用 OR 时，保存结果仍是原来的 `filters` 数组，不强制包一层 `filter`。
- 「状态徽标不撑高行，过长表头停在本列里」允许两行高度相差 1px。不要改这条断言。新测试另行要求两行都是 40px。
- `test/ui.test.mjs` 仍锁六个导航，正文不能出现数字。视图切换不进侧栏，不在首页展示行。

开工前先建集成分支，它不是第四条实现线。从 master 拉 `step6`，worktree 放在 `/workspace/workbench-wt/step6`。之后只把三条线 `--ff-only` 合进 `step6`。不合 master。不推远程。

## 步骤 6.1：视图配置、嵌套筛选、默认顺序、创建去重（分支 step6-data，worktree /workspace/workbench-wt/step6-data）

依赖：无。从刚拉出的 `step6` 拉出。

内容：

- 数据形状先定死，仍写在 `packages/domain/src/databases.ts` 那一张表上，不新开视图框架。一个数据库仍然只有 `database_views` 里的一行。`ViewConfig` 在现有 `filters` 和 `sorts` 上增加可选字段，旧的调用点继续只传这两项也能通过类型检查。`type` 缺省按表格。允许的字符串只有 `table`、`board`、`list`、`gallery`、`calendar`。`groupPropertyId` 只能是本库的单选或状态，多选不行，因为拖过去必须写成一个值。`coverPropertyId` 只能是本库的文件属性。`datePropertyId` 只能是本库的日期属性，不能是创建时间或编辑时间，因为那两列拒绝写入，拖到某一天存不下去。这三个 id 可以是 null。属性不属于本库、类型不对，都是 400，旧配置还在。
- 嵌套筛选是一棵组。组是 `{ op: "and" | "or", items: [...] }`。`items` 里是现有的条件，或又一个组。根组算第 1 层，里面的组算第 2 层，再里面算第 3 层。第 3 层的组里只能放条件。空的 `items`、第 4 层、超过 30 个节点（组加条件）、整份视图 JSON 超过 8KB，都是 400。条件的操作符和值继续走现有那张按属性类型列出的表，不在表里就是 400。`filter` 这个键不出现时，匹配仍是 `filters.every`，和现在一字一样。`filter` 出现时，只按这棵树匹配，不再把 `filters` 数组再套一层 AND，避免同一份配置滤两次。空的 `filters` 数组仍然留下所有行。空组不能当成「匹配全部」，解析阶段就拒绝。
- `viewJson` 只写出请求里真正带上的可选字段。请求只有 `filters` 和 `sorts` 时，PUT 的响应体也只有这两项，好让旧的整份 `deepEqual` 通过。请求带了 `type: "table"` 就把 `table` 写回去。GET `/api/databases/{id}` 可以多返回 `type`（缺省 `table`）、`groupPropertyId`、`coverPropertyId`、`datePropertyId`、`filter`。缺了的 id 和 `filter` 用 null。`readViewConfig` 遇到解析失败，包括旧的 `{"columns":["a"]}`，仍然返回空筛选和空排序，不 500。删属性时，同一 batch 里从 `filters`、`sorts` 和这棵树里拿掉引用，空组删掉，根组空了就把 `filter` 收成 null。分组、封面或日期属性被删掉时，对应 id 收成 null，视图类型留着。
- `database_views.type` 列和配置一起改。同一次 `UPDATE` 写 `config_json` 和 `type`。没带类型时列写回 `'table'`。不新增视图行，也不做按视图 id 的第二套路由。`PUT /api/databases/{id}/view` 仍是整份替换。
- 查询仍是纯函数。`loadRows` 把 `sort_key` 读出来。`orderRows` 在 `sorts` 为空时按 `sort_key` 升序，再用行 id 打破平局。`sorts` 非空时，打平仍只比行 id，创建时间不插进去。筛选值、属性 id、排序方向、视图类型都不进 SQL。SQL 仍只绑定 `user_id` 和 `database_id`。`queryDatabase` 和驾驶舱继续走这一个函数。`unfiltered=1` 仍是空筛选、空排序，因此也会吃到新的默认顺序。
- 迁移只新增 `worker/migrations/0006_row_create_key.sql`。不改 0001 到 0005。`ALTER TABLE pages ADD COLUMN create_key TEXT`。部分唯一索引 `(user_id, database_id, create_key) WHERE create_key IS NOT NULL AND deleted_at IS NULL`。0005 已经用过这种部分索引。没有键的旧行和普通页面不受影响。
- 建行仍是 `POST /api/databases/{id}/rows`，正文仍是 `{ title }`。可选请求头 `Idempotency-Key`，用现有的 `ROW_ID_PATTERN`（1 到 80 位，字母、数字、下划线、连字符）。不带这个头时，每次请求仍是新的一行，旧测试不用改。带了同一个键、标题也相同，就返回已经存在的那一行，状态仍是 201，行列表里只有这一条。同一个键配另一个标题是 400 `VALIDATION_ERROR`，原来的行还在，标题不变。键和标题都用参数绑定。唯一索引冲突时去读那一行。读到了就按上面的规则返回或 400。没读到就 409，客户端再试一次，不要趁冲突再插一行。垃圾箱里的行不占这个部分索引。删掉之后用同一个键再提交，会得到新的一行。这是写明的界限。
- 两个窗口的「新建」用这个键收口，不靠把整个库锁死。浏览器在 `navigator.locks.request` 里同步读写 `localStorage` 的 `wb:row-create:{databaseId}`。已经有键就复用，没有就写下新的 UUID。锁只包住这一下读写，不包住整个 POST，这样第二个窗口能看见第一个窗口正在用的键。请求结束才把这个键清掉。清掉之后再点，是新的一行。同一文档里用一个 ref 在 `setState` 之前挡住第二次点击。`rowBusy` 仍负责把按钮设成 `disabled`，但 ref 才是真正的闸，因为状态要等渲染才生效。不带浏览器的调用方不共享这个键。两个不同的键仍然是两行。
- 建行的 `sort_key` 不再是「先读最大键，再无条件插入」。插入语句加上「同一个未删除的父页下还没有这个 `sort_key`」。插不进去又不是幂等键重放时，重新取键，最多 5 次。宿主没了仍是 null，路由继续 404。这修的是两个合法创建撞上同一个分数键。它不代替幂等键。
- 新测试加在 `test/databases.test.mjs`，沿用 `unstable_dev` 和 `x-workbench-test-user`。不断言内部函数被调用了几次。不要改旧测试的标题和断言。

验收：`npm test` 通过。用例数不少于 144。既有测试的标题和断言不改。没有 `test.skip`、`test.only`、`it.only`。产品代码和测试不新增 `console.log`。`scripts/check-design-md.mjs` 里原有的那一行日志是检查器自己的，不算失败。下面这些是新行为。三层 OR/AND 只留下该留的行。第 4 层和空组是 400，库里仍是上一份配置。只带 `filters` 和 `sorts` 的 PUT，响应体跟请求体深度相等，重启后 GET 的这两项还在。带上 `type`、`groupPropertyId` 和 `filter` 的 PUT，重启后 GET 仍是这一份，行序和筛选跟着变。驾驶舱带 `databaseId` 读到的行和公开列表一致，并且吃进这棵树。没有排序时，按创建先后返回 8 行，不按 id 的字典序。有排序时，平局仍是 id 较小的在前。B 用 A 的库 id 去 GET 和 PUT 这份新配置，都是 404，A 的类型和筛选还在，响应正文没有 A 的行标题。同一个 `Idempotency-Key` 并发两次，只有一行，两次都拿到同一个页 id。同一个键换标题是 400，标题没被盖掉。不带头连续两次，仍是两行。`javascript:` 仍是 400。`npm run build` 通过。`node scripts/check-licenses.mjs` 通过。本步不改界面，不装包。

预计完成：10/24 21:30。按 18:30 开工、3 小时计。计划本身写于 18:05，开工要等这份计划被接受。接受得更晚会整段顺延。

## 步骤 6.2：看板、列表、画廊、日历，以及表格的两处显示毛病（分支 step6-ui，worktree /workspace/workbench-wt/step6-ui）

依赖：6.1 已 `--ff-only` 合进 `step6`，并且 6.1 的验收已经重跑过。从更新后的 `step6` 拉出。

内容：

- 不装新包。拖拽用已经在侧栏里的 `@dnd-kit/core`。用 `DndContext`、`useDraggable`、`useDroppable` 和 `KeyboardSensor`。不用 `sortable` 来改属性值，因为列内顺序不是一个属性。指针传感器用侧栏那套 6px 激活距离，避免一点击就拖走。键盘用空格拿起、方向键移动、再按空格放下、Esc 取消。方向键的坐标步进按列宽或日期格走，不复用侧栏那套左右缩进。放下时调用现有的单元格 PUT。失败就留在原列，并出现 `role="alert"`。成功就把返回的那一行写回同一份行状态。切到表格时不用再猜，格子里已经是新值。
- 拖拽之外保留单击就能改值的路径。看板、列表、画廊的卡片上有一个按钮，打开现有的选项 `dialog`，用来改分组属性。日历卡片上有带 label 的日期输入。这是给不能拖的指针用的。键盘拖和这个按钮都要能改到同一个值。拖拽过程用 `aria-live` 说「已拿起」和「已放到某列」或「已放到某日」。焦点环仍是 2px `--accent`、偏移 3px。卡片标题是链到 `#/library/{行id}` 的链接。拖动手柄是按钮，热区至少 40px，窄屏至少 44px。封面图有 alt，文件名存在就用文件名，否则用「封面」。装饰图标 `aria-hidden`。
- 视图切换是一排 ghost 按钮，文字是「表格」「看板」「列表」「画廊」「日历」。当前项 `aria-pressed="true"`，底用 `--hover`，不加第二个实心主按钮。整页数据库唯一的 `.primary` 仍是「新建」。内联数据库的「新建」仍是文字按钮。切换会 `PUT` 视图的 `type`，筛选和排序留在原配置里。刷新后停在上一次的类型。
- 看板的列是分组属性的选项，顺序跟属性里的选项一致，最后一列是「未分组」。拖到选项列写入那个选项 id。拖到「未分组」写入 null。没选分组属性时，不画假列，一句「先选一个单选或状态」加上现有的筛选入口。列宽用现成的 240 这个下限，间距 12，列自己横滑，页面不横着溢出。列头 12px muted。计数用 `tabular-nums`。列面用 `--card`，不用新的灰，不用阴影。被拖起来的卡片可以用现成的浮层阴影。
- 列表是一列，密度对齐表格行，行间 1px `--line`。选了分组属性时按组画小节，拖到另一组改值。没选分组时不提供拖动手柄，因为没有可改的值。
- 画廊是自动换行的格子，`minmax(200px, 1fr)`，间距 16。卡片圆角 12、内边距 16、底 `--card`，不加阴影，不用现在带阴影的 `.card`。封面只在 `coverPropertyId` 指向的文件格上。名字以 png、jpg、jpeg、webp、gif 结尾时，`img` 的 src 用现有的 `fileContentPath`，不把格子里的字符串当网址。其它文件只显示文件名。文件已删除时显示「文件已删除」，不留破图。封面高 120，`object-fit: cover`，上沿圆角跟卡片一致。分组拖拽和看板同一套放下逻辑。
- 日历是月历，周一开头，表头是「一」到「日」，不用英文缩写，不用序号眉题。日期格用 `YYYY-MM-DD` 这个字符串本身，不用本地时区再换算一天。打开时停在客户端当天所在的月份，这个月份不写入视图。上一月、下一月是文字按钮。拖到某一天写入那天的日期。没有日期的行放在月历下面的「未定日期」，不塞进一个假日期。没选日期属性时，一句「先选一个日期属性」。
- 四个新视图吃同一份已经加载的行，沿用 2000 行上限和同一套游标。不给它们再做一套虚拟滚动。一列或一个月里最多画 200 张，多了用 `role="status"` 写「还有更多，这里先显示 200 张」。`shortcut: 单列或单月最多画 200 张，再多就沿用表格那套固定行高窗口。` 表格的 1000 行虚拟滚动保持原样，旧的 40 行和 100ms 断言不改。
- 筛选对话框仍叫「筛选和排序」。一层 AND 时，旧的「添加条件」「条件 1 操作」这些控件还在，保存仍写 `filters` 数组。加上「满足全部」和「满足任一」，以及「添加一组」。组最多嵌到第 3 层，第 4 层的按钮不可用。保存有 OR 或嵌套时才写 `filter`。排序仍是上移、下移，不靠拖拽。
- 行高的根子在表格的盒模型，不在状态徽标。`height` 在表格里是最小值。`.db-cell` 现在是 `line-height: 40px`，里面的 `.db-badge` 又是 22px 的 inline-flex，状态行会被撑过 40。虚拟滚动的垫片却按 `rowPxNow()` 的 40 或 44 算。修在 `.db-table` 的单元格上。`box-sizing: border-box`，`height` 和 `max-height` 都等于这个行高，内容用 flex 居中并 `overflow: hidden`。状态行和普通行都锁在这个高度里，不为徽标单写一条。窄屏的 44px 同样锁死。
- 菜单的根子是打开时把 `getBoundingClientRect` 抄进 `position: fixed`，之后不再算。`.db-scroll` 有 `overflow: auto`，菜单不能改回格子里的 absolute，否则会被裁掉。继续 fixed。在 `window` 和 `.db-scroll` 的 scroll（捕获阶段）以及 resize 上，用触发按钮的矩形重算 `top` 和 `left`。按钮被滚出表格可视区，或行被虚拟滚动卸掉时，关掉菜单并把焦点还回去。
- 新的浏览器测试放在 `test/database-views.test.mjs`，用现有的 `scripts/browser.mjs` 和 `scripts/local-worker.mjs`。浏览器不发送 `x-workbench-test-user`。跨用户仍由 6.1 的 HTTP 测试负责。行高和菜单的新断言也放在这个文件，不去改「状态徽标不撑高行」那条旧断言。

验收：`npm test` 通过，用例数不少于 144，且不少于 6.1 结束时的数量。6.1 之前的断言仍不改。没有 `test.skip`、`test.only`、`it.only`，也没有新的 `console.log`。每个新视图都做一次键盘拖拽。看板把卡片从一列拖到另一列。列表和画廊在选了分组之后，从一组拖到另一组。日历从一天拖到另一天。每次放下之后，表格视图里能看见新的状态或新的日期，刷新后 GET 的格子还是这个值。单击那条非拖拽路径同样能改值，表格也跟着变。筛选做成三层 AND/OR 后刷新，对话框里的组和行的去留都还在。只做一层 AND 的旧路径仍能保存，刷新后「条件 1 操作」还是 `gt`。1280 下带状态徽标的行和普通行的 `getBoundingClientRect().height` 都是 40。窄屏是 44。打开行菜单后滚动页面和 `.db-scroll`，菜单和按钮的纵向距离不超过 2px。两个浏览器页同时点「新建」，在途时只有一行。第一下结束后再点，变成两行。`npm run build` 通过。许可脚本通过，锁文件没有 GPL，也没有 `@blocknote/xl-`。`node scripts/check-design-md.mjs` 通过。本步不新增 token。若实现时发现必须新增，同一提交里改 `DESIGN.md` 和 `shell.css`，并在报告里逐条说明。

预计完成：10/25 00:45。6.1 约 21:30 绿，重跑验收后约 21:45 开 6.2，按 3 小时计。

## 步骤 6.3：验收并合进 step6（分支 step6-accept，worktree /workspace/workbench-wt/step6-accept）

依赖：6.2 的验收已经在 `step6-ui` 上通过。从 `step6-ui` 拉出。验收里发现的修正只提交在这条分支。

内容：在这条 worktree 上独立重跑 `npm test`、`npm run build`、`node scripts/check-licenses.mjs`、`node scripts/check-design-md.mjs`，并检查 worker 生产包不含 `test-identity`、`x-workbench-test-user`、`usr_test_a`、`usr_test_b`、`x-workbench-test-workspace`、`test-main`、`x-workbench-test-now`。用 `scripts/screenshots.mjs` 补下面这些图，再由人看，报告里写每张实际看到的东西。造数走公开接口，不在产品代码里加测试开关。并排图沿用脚本里 `compare-table.png` 的做法。左是 `ref/notion-ref.png`，右是该视图的 1280 图，两张图高 800，间距 12，白底。图先落在仓库的 `qa/`，再拷到 `/workspace/workbench-plan/step6-shots/`。不要改脚本末尾已经拷到 `step4-shots` 的那一份清单。

每个视图四张，视图名用 board、list、gallery、calendar。

- `{view}-1280.png`。1280 宽。看板能看见至少两列和一张卡片。列表能看见分组后的两节。画廊能看见一张封面。日历能看见当月格子和一天上的卡片。整页库只有一个实心「新建」。
- `{view}-dark.png`。`colorScheme: "dark"`。字和底跟着 `dark-*`。封面图还在。
- `{view}-560.png`。侧栏是覆盖层。视图不把页面撑出屏幕。按钮仍能点到。看板的列在视图内部横滑。
- `compare-{view}.png`。左参考图，右 1280。

另加一张 `filter-1280.png`。筛选对话框打开，能看见三层组和「满足全部」或「满足任一」。浮层白底、浅阴影。

安全自审写进 `/workspace/workbench-plan/step6-shots/SECURITY.md`，对着本步实际 diff，不写空话。按四档归类。要改、可考虑、记下、驳回。本计划写的时候没有第二份模型审查，也没有 diff。执行时如果能开一个只读的第二意见，就开。开不了就由验收线自己填，并写明只有一条线看过。不要拿这份计划冒充已经审过代码。至少核对这些项。B 对 A 的库做 GET 和 PUT，包括带嵌套筛选和 `type: "board"` 的正文，都是 404，正文不泄露 A 的标题、选项和单元格。筛选树、属性 id、操作符、排序方向、幂等键都不进 SQL 拼接。同一个幂等键配另一个标题是 400，不覆盖原行。不带这个头的 POST 仍能再建一行，不会变成全库一把锁。`javascript:` 和 `data:` 仍不能进 URL 属性，封面的 `img` 也不使用格子里的原始字符串。分组、封面、日期属性必须属于这个库。第 4 层和空组是 400，失败时上一份配置还在。空的 `filters` 数组不会被解析成「什么都不匹配」。旧的 `{"columns":["a"]}` 不会让查询 500。`create_key` 为 NULL 的行不受那条唯一索引阻挡。生产包没有测试身份入口。本步没有创建远程资源，也没有 deploy。锐边再写四条。忘记带头的客户端仍可能在两个进程里各插一行。Web Locks 只覆盖同一个浏览器源，覆盖不到裸的第二次 POST。看板没选分组属性时是一句提示，不是崩溃。画廊遇到非图片文件时不渲染 `img`。日历当前看的月份不进视图配置，刷新会回到客户端当天所在的月。

然后把 `step6-accept` `--ff-only` 合进 `step6`。不合 master。不推远程。

验收：上面的命令都重新通过，用例数不少于 144，且不少于 6.2 结束时的数量。16 张视图图加 `filter-1280.png` 都在 `step6-shots/`，并排图的左侧能对上参考图。`SECURITY.md` 在。`step6` 的头是这次快进的结果。报告逐条列出相对 `DESIGN.md` 的偏离。预期没有新的偏离。拖拽中的卡片用浮层阴影，算浮层，不算偏离。当前视图的浅灰底算选中态，不算偏离。复选框和焦点环用重点色，算选中态和焦点，不算偏离。

预计完成：10/25 03:30。6.2 约 00:45 绿，约 01:00 开验收，按 2.5 小时计。截图比第 5 步多，所以验收比第 5 步的 2 小时略长。若 6.1 和 6.2 都在 1 小时左右做完，整步可以提前到 10/25 00:30 左右。不要为了赶这个钟点省掉截图或安全自审。

不做：看板、列表、画廊、日历以外的视图。不做第二套命名视图，不做子分组，不做列内手工排序，不做页面封面上传。不做关联、汇总、公式、模板、历史、反向链接、导入导出。不引入 Queues、Durable Objects、Analytics Engine、新的 D1 绑定或 R2 绑定。不改 `compatibility_date`，不跑 `wrangler login`，不跑不带 `--dry-run` 的 deploy。不装 TanStack、zod、第二套拖拽库或筛选库。

风险：PUT 响应多一个字段就会打断「视图保存后重启」那条整份比较。6.1 的第一轮 `npm test` 就是这个事实的证据。若旧断言失败，收掉响应里的额外字段，不要改旧断言。默认顺序只在 `sorts` 为空时改。有排序的平局若改成比 `created_at`，那条 id 稳定的旧测试会断。幂等键是可选的。旧的「不带头就再插一行」必须还在，否则现有建行测试会少行。部分唯一索引若在这份 D1 上建不起来，建行和迁移测试会一起红。那时停在 6.1，不要改用应用层先查再插来假装唯一。两个窗口的去重依赖 `localStorage` 和 Web Locks。Playwright 的两个页必须在同一个浏览器上下文里，锁和存储才共享。不同上下文会各插一行，那不叫这条验收通过。表格行高若只改徽标的 margin，普通行和垫片仍可能差 1px。判定是状态行和普通行都等于 `rowPxNow()`。客户端 200 张的上限到不了表格那条 1000 行。四个新视图不承诺 1000 个 DOM。内联库和整页库共用这一套视图。内联页上如果再出现第二个实心按钮，`资料列表的主按钮仍是新建页面` 不会抓到它，6.2 要自己断言该页 `.primary` 的个数。

## 取舍

- 一个库仍是一行视图。类型、分组、封面、日期和筛选树都放进这一行的 `config_json`，`type` 列跟着改。不建「每个类型一行」的表，也不做命名视图列表。切换类型时其它字段留着，所以从看板切到日历不会丢掉分组。这是 ponytail。代价是不能同时保存两套互不相干的筛选。操作者若要各自保存的命名视图，得另说，那会变成第四块行为，本步装不下。
- 嵌套筛选是 domain 里的一棵组，不是另一套查询语言，也不下推成动态 SQL。`filter` 缺省时走原来的 `filters.every`。这是 api-and-interface-design 的加字段、不改旧合同，也是 blast-radius。安全所依赖的事实是查询仍只绑定用户 id 和数据库 id。本计划没有跑测试，这条在 6.1 的 HTTP 测试里证明。证明之前算未证实。
- 拖拽不新写指针数学，沿用已安装的 dnd-kit 和侧栏的键盘传感器。放下只调用现有的单元格 PUT。表格能对上，是因为大家读同一格，不是因为做了同步协议。这是 principle-prove-it-works 和 principle-test-behavior-not-implementation。测试看的是放下之后表格里的字、刷新后的 GET、键盘能完成这件事。不看 `onDragEnd` 有没有被调用。
- 四个显示毛病按 principle-fix-root-causes 修第一处写错的地方。随机顺序是因为 `orderRows` 在没有排序时只比 UUID，而 `sort_key` 当时已经写上了，只是没读。修读取和比较，不在界面里再排一次。两个窗口的重复行是因为每个文档各发一次 POST，`disabled` 看不见另一个窗口。修在可选的幂等键和跨窗口能看见的那个键，不把「新建」改成全库只能有一行。同一文档里连点两下，是因为 `rowBusy` 要等渲染才挡住，所以另加一个同步的 ref。41px 是表格行高只是最小值，徽标把行撑高，垫片却按 40 算。修单元格的盒模型，不给状态行写死高度。菜单不跟滚动，是因为坐标只抄了一次。修在滚动时按按钮重算，不把菜单搬回会被 `overflow` 裁掉的格子里。
- 幂等键按 api-and-interface-design 用唯一索引一次认领，不先 SELECT 再 INSERT。同一个键换标题必须失败，不能把第一次的行返回给第二次。错误码沿用本库的 400 `VALIDATION_ERROR`，不新开 422，避免一份接口里两套校验错误。不带头的请求保持「再提交就再有一行」，这是旧测试已经依赖的行为。
- 封面不用 `pages.cover`。那一列没有任何读写，接上它等于新做上传。画廊只读这一行已经有的文件属性，src 走现成的文件内容路径。非图片不放进 `img`。这是 ponytail，也挡住把格子里的字符串当成网址。
- 界面不另起一套视觉。frontend-design 里「做一版新样子、换字体、用新的重点色」不采用，因为 `DESIGN.md` 已经规定了这个工作台，技能自己也说正文的规定优先。看板、画廊和月历是这一屏唯一显眼的结构，边框、字号和颜色都用现成 token。没有渐变，没有序号眉题，没有中点分隔，没有第二颗实心按钮。accessibility 落在原生按钮、链接、日期输入、`dialog`、键盘拖、拖拽之外的单击改值、焦点环、40 和 44 的热区、封面的 alt，以及拖拽时的 `aria-live`。
- 安全自审用 interrogate 的四档，但不在本计划里假装已经审过。没有 diff 的时候，四档都是空的。6.3 对着 diff 填。

未核对：没有跑 `npm test`、`git rev-parse`、`wrangler` 和 `check-plan.mjs`。144 这个数是搜索 `test(` 得到的。`b844a84` 是操作者给出的，不是本回合命令的输出。0006 是目录里 0005 之后的下一号，迁移有没有在这份 D1 上建得成部分唯一索引，要 6.1 第一次跑测试才知道。两个窗口的锁在 Playwright 里是否同一上下文，也要 6.2 的浏览器测试才知道。本回合不能跑 shell。

## 实际读过的技能

- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/poteto-mode/SKILL.md`
- `/home/box/.grok/installed-plugins/ponytail-3d1ab158/skills/ponytail/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-fix-root-causes/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-prove-it-works/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-test-behavior-not-implementation/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/blast-radius/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/interrogate/SKILL.md`
- `/home/box/.grok/skills/frontend-design/SKILL.md`
- `/home/box/.grok/skills/accessibility/SKILL.md`
- `/home/box/.grok/skills/api-and-interface-design/SKILL.md`
