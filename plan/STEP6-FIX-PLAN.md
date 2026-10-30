先把规定的技能和仓库规范读完，再按代码定位这 9 条遗留问题的根因，最后写出可执行的修复计划。技能已读完。接下来读设计规范和第 6 步资料，并在代码里定位这 9 条问题。资料和设计规范已经对上。下面按 9 条症状在代码里找第一处写错的地方。九条根因和取舍已经对齐。我再核对几个会写进计划的函数名和测试标题，然后把完整计划写入计划文件。日期格子、筛选合并和垃圾箱模型已经对上源码。接下来把完整计划写入计划文件。这份正文应原样保存为 `/workspace/workbench-plan/STEP6-FIX-PLAN.md`。本轮是无头计划，不改仓库，不写该路径，不实现。

# 第 6 步遗留修复计划

仓库是 `/workspace/workbench`。用户给出的 master 是 `2129365`，第 6 步已合并。本轮没有跑 git，这个 SHA 未核对。背景在 `/workspace/workbench-plan/STEP6-STEPS.md` 和 `MATERIALS-PLAN.md`。界面先读了 `AGENTS.md` 和 `DESIGN.md`。

九条都要做完。第一次用的人要能一眼看懂。一条本地分支，按下面的顺序做可核对的提交。操作者点头后再改代码。不做 9 乘 10 条泳道，不新开依赖，不改 `compatibility_date`，不登录 wrangler，不真部署。

根因都来自读代码。本轮不能跑 shell，也没有在浏览器里复现。标成推断，执行时先按「证明」一节看一眼再改。

## 已经定下的取舍

条 3 只留一个分组入口。删掉看板空状态里的下拉。留下工具栏的「分组」。

条 4 选择合并。工具栏新加的条件写进同一棵筛选树，并参与筛选。不选择「两套条件用 AND 一起算」。

条 5 保留单列最多先画 200 张。刚拖进去或刚改完的那张钉在画面里。不做虚拟列表。

条 7 和条 9 共用资料模块那一只 30 天垃圾箱钟。迁移文件是 `worker/migrations/0007_block_trash.sql`。同一份迁移里给 `pages` 加可空列 `trash_block_id`。

不新增颜色、字号、圆角。不新增第二颗实心主按钮。计划中的 DESIGN.md 偏离清单是空的。

## 原则怎样改变了选择

`principle-fix-root-causes` 要求修第一处错误决定。日期输入挪出格子，而不是在格子里跟浏览器的最小宽度较劲。拖动点在 `DragCard` 里跟标题同一行，而不是给每个视图单独垫空行。空状态删掉第二个下拉。筛选在保存时并进树。200 张上限保留，把刚提交的那张钉进窗口。键盘目标记成落点序号。内联库和行在同一次 `db.batch` 里进垃圾箱。收藏在调用点推进撤销栈。

`principle-model-the-domain` 要求一个概念一份数据。筛选只有一棵树。页面和内容块共用 `deleted_at` 加 `trashed_root`。键盘移动的是落点序号，滚动只是把那个落点带进视口。`trash_block_id` 用来记住「这些行是因为删了哪一块内联库才进垃圾箱」。恢复那一块只恢复这一批行。

`principle-test-behavior-not-implementation` 要求测试看用户能看见的结果。看还剩哪些行、垃圾箱 GET 里有什么、放下之后单元格的值、卡片标题在不在、收藏撤销后侧栏和接口是否一致。不要断言 `onDragEnd` 的调用次数。不要为了单测把 `drawn` 导出。

`principle-prove-it-works` 要求对着真实界面和接口验收。本轮没有跑这些检查。下面的验收清单全部未证实。

`blast-radius` 要求先点名调用方。安全结论在测试跑绿之前都未证实。调用方写在每条的爆炸半径里。改块的 SQL 之前，执行者要自己再搜 `.prepare(` 和 `FROM blocks`。

`ponytail` 要求最小的完整改动。删掉第二个分组下拉。不引入虚拟列表。不增加依赖。不写第二套筛选求值。日期用现成的 `.db-dialog`。撤销用现成的页面撤销栈。垃圾箱用现成的 30 天清除。拖动继续用已经安装的 `@dnd-kit/core`。多出来的一列只有 `pages.trash_block_id`。没有这一列时，恢复内联库块会留下一个空库，或者误恢复用户单独删掉的行。

`frontend-design` 和 `DESIGN.md` 要求不发明新的视觉语言。空状态是一句操作说明。主按钮仍只有资料页的「新建」。内联库的「新建」保持文字按钮。对话框按钮用 `ghost`。

`accessibility` 要求一个原生分组下拉、对话框里的日期输入有名字、点击区域桌面至少 40 像素、窄屏至少 44 像素。拖动之外仍能改分组、改日期（WCAG 2.5.7）。方向键仍然改值（WCAG 2.1）。删掉空状态下拉之后，说明用 `aria-describedby` 挂到工具栏的「分组」上。

`api-and-interface-design` 要求只加字段、不改旧形状。`GET /api/trash` 继续返回 `pages` 和 `nextCursor`，另加 `blocks`。恢复和彻底删除内容块走单独路径，避免和页面 id 撞车。筛选的只读折叠不做。恢复和彻底删除保持幂等。错误形状沿用现有的一种。

`interrogate` 本轮没有跑。下面不是多模型审查结论。四栏在有 diff 之前是空的。条 4、条 7、条 9 的 diff 在合并前，如果还有第二个模型，再跑一次 interrogate。

`differential-review`、`security-review`、`sharp-edges`、`workers-best-practices` 本轮只当作约束。没有 diff，所以没有发现清单。执行时对 SQL、垃圾箱和筛选 id 做一次聚焦检查。

## 条 1. 560px 下日历日期被截短

**根因**

`CalendarView` 在 `apps/web/src/database-views.tsx` 约 504 到 631 行。月内格子约 587 到 600 行、未定日期约 611 到 624 行，都在格子里放 `input[type=date]`。`apps/web/src/shell.css` 里 `.db-cal`（约 1994 行）是 7 列 `minmax(0, 1fr)`，最小宽度 504px。`.db-cal-wrap`（约 1988 行）横向滚动。`.db-date-field input`（约 2032 行）是 `width: 100%` 且 `min-width: 0`。560px 时 `main` 左右各 16px（约 519 行），内容大约 528px。原生日期控件比一天的格子宽，格子把控件裁掉。这是按样式推出来的，还没有截图量过。

**修法**

格子里改成一颗文字按钮。按钮上是日期，或「未定」。用现有的 `tabular-nums` 和现有字号。按钮的可访问名称是「改某张卡片的日期」，避免和输入框抢同一个名字。真正的 `input[type=date]` 放进现成的 `.db-dialog`（约 1269 行，宽 `min(520px, calc(100vw - 32px))`）。输入框保留 `aria-label`，形式仍是「某张卡片的日期」。月内和未定日期用同一种改法。对话框的动作按钮用 `ghost`。不新增 `.primary`。点击区域沿用 40 和 44。不改拖动落点。不新增 token。

**爆炸半径**

`test/database-views.test.mjs` 里「日历里改日期输入，表格里跟着变」（约 364 行）现在直接 `getByLabel("乙的日期").fill`。改完后要先点「改乙的日期」，再对同一个标签填写。键盘把卡片拖到另一天的测试保持能过。`scripts/screenshots.mjs` 里第 4 步的文案清单不动。

**证明**

浏览器里在 560px 打开日历，点日期按钮，对话框里能看见完整日期，改完后表格视图的同一行变成新日期。1280 和深色再各留一张。页面不要被撑出横向大滚动。截图放进 `/workspace/workbench-plan/step6-fix-shots/`。

## 条 2. 看板和画廊顶部的拖动点单独占一行

**根因**

`DragCard`（`database-views.tsx` 约 287 到 327 行）先渲染 40 乘 40 的 `.db-grip`，再渲染 `.db-card-title`。`.db-bcard` 和 `.db-ccard`（`shell.css` 约 1860 行）是纵向 flex。`.db-gbody`（约 1951 行）也是纵向 flex。握把就独占一行。`.db-list-row`（约 1911 行）已经是横向 flex，列表没有这个问题。560px 时握把变成 44px（约 2057 行）。

**修法**

在 `DragCard` 里把握把和标题包进 `.db-card-head`。看板、画廊、日历这些纵向卡片上，这一头是横向 flex，标题 `min-width: 0` 可以换行。分组按钮、日期按钮留在头的下面。列表行上让 `.db-card-head` 使用 `display: contents`，握把和标题仍是这一行的直接子项，避免列表被拆成两截。点击区域保持 40 和 44。不新增 token。

**爆炸半径**

`DragCard` 被看板、画廊、日历、列表共用。只改这一处结构。列表现有的一行布局要保持。

**证明**

1280 和 560 各截一张看板卡片、一张画廊卡片。握把在标题旁边，上面没有空行。顺手看一眼列表仍是一行。深色各一张。

## 条 3. 看板空状态和工具栏各有一个分组下拉

**推荐界面**

只留工具栏 `ViewBar`（约 354 到 409 行）里的「分组」下拉，`aria-label` 仍是「分组」。删掉 `BoardEmpty`（约 633 到 656 行）里的「看板分组属性」下拉。

空状态改成一句说明，指向这一个下拉。还没有选分组时写「先在上面的分组里选一个单选或状态，列才会出现。」一个单选或状态属性都没有时写「还没有单选或状态。先加一个，才能分成列。」第二种情况不放第二个下拉。看板没有分组时，用 `aria-describedby` 把这句说明挂到工具栏的「分组」上。

列表和画廊本来就没有第二个下拉，不要给它们加。

**理由**

两个下拉改的是同一个 `groupPropertyId`。第一次用的人会以为要设两次。留工具栏那一个，是因为选了分组之后空状态会消失，工具栏的下拉一直在。说明句告诉人下一步做什么。

**根因**

`ViewBar` 的 `onChange` 和 `BoardEmpty` 的 `onChange` 都调用 `onPatch({ groupPropertyId })`。`BoardEmpty` 只在 `RecordViews`（约 716 行）发现看板没有分组属性时出现。

**修法**

按上面的界面删控件、改文案、接上 `aria-describedby`。不新增样式 token。说明用现有的 `.note`。

**爆炸半径**

只有看板空状态和工具栏分组下拉。已有分组时的列不受影响。列表、画廊的分组下拉保持原样。

**证明**

没有单选或状态时，看板上只有一句说明，分组下拉只有工具栏那一个，而且是禁用或只有「不分组」。有一个状态属性但还没选时，只有工具栏下拉，选中之后列出现，空状态下拉不再存在。1280、560、深色各一张。

## 条 4. 已有嵌套筛选时，工具栏条件显示了却不筛选

**选择**

合并。不选择参与。

参与会改 `rowMatches`，让 `filter` 和 `filters` 同时 AND。那会改变第 6 步的契约，也可能把同一条条件算两遍。保存时并进一棵树，求值函数不用动。

**根因**

`addFilter`（`apps/web/src/view-filters.tsx` 约 640 到 650 行）只提交 `{ filters: [...detail.filters, one] }`。`rowMatches`（`packages/domain/src/databases.ts` 约 1076 到 1083 行）在 `config.filter` 有值时只走 `matchNode`，平铺的 `filters` 不参加。标签仍按 `detail.filters` 渲染（约 736 行）。`advancedPatch`（约 167 到 189 行）在已经有树时不会把 `filters` 清掉。所以后加的标签能看见，刷新也还在，筛选结果不变。

深度规则在 `parseFilterGroup`（约 612 行）。根从深度 1 开始。`MAX_FILTER_DEPTH` 是 3，`MAX_FILTER_NODES` 是 30。深度 3 的组不能再包组，叶子可以。界面上「添加一组」在 `depth >= 3` 时禁用（约 368 行）。没有现成的「已经到第 3 层」alert。失败文案今天走 `setFailed`，显示在弹层里的 `role="alert"`。

**修法**

在 `packages/domain` 里、`rowMatches` 旁边加一个纯函数，例如 `appendViewFilter`。规则如下。

没有树时，继续往平铺 `filters` 追加。旧测试「平铺条件和一层全满足一起保存，刷新后两行条件都还在」和 filters 加 sorts 的 deepEqual 保持原样。

已有树时，新条件与整棵树是 AND，写成一棵树。根已经是 AND，并且深度和节点数还放得下，就在根上追加叶子。根是 OR，就把旧树和这条叶子包成 AND。包完之后深度仍不超过 3、节点仍不超过 30 才保存。放不下就不要保存，弹层保持打开，`setFailed("筛选最多 3 层、30 个条件，这条没有加上")`。不要写出一条不生效的标签。不要把叶子塞进 OR 根，那会改成「满足任一」。

这次保存写成 `{ filter: 新树, filters: [] }`。库里如果已经同时有树和平铺条件，在这一次追加时把平铺叶子折进这棵树，避免丢掉。单层全是叶子的 AND 仍收成 `filters` 加 `filter: null`。这个旧契约不动。

读的时候不自动合并。`parseViewConfig` 和 `readViewConfig` 不改变含义。否则一次 GET 就会改结果，也会碰坏只提交 `filters` 的 deepEqual。

有树时不要把 `detail.filters` 画成标签。根是 AND 时，顶层叶子用现有的 `filterLabel` 做成可改可删的标签。顶层的组画成一颗「一组条件」，点开现有的高级筛选。不要把 OR 里面的叶子摊成一排看起来彼此独立的标签。改、删顶层叶子都改树。删到可以收成平铺 AND 时，写回 `filters` 并把 `filter` 设为 null。高级筛选仍负责 AND 和 OR。

**必须改掉的旧断言**

`test/database-views.test.mjs` 的「看板里改平铺筛选后，刷新仍是看板且嵌套筛选还在」（约 467 行）把 OR 树存好，再用工具栏加上「数量 为空」，然后断言行「甲」（数量 9）仍在，并且 `stored.filter.items[0].operator` 仍是 `gt`。这几条断言锁的是这个 bug。第 6 步说过旧标题和旧断言不动。这一轮只改锁住 bug 的期望，并在报告里写明。

改完后的期望是这些。视图类型仍是 board。`groupPropertyId` 仍在。甲从待办列消失，因为 9 不是空，而且新条件与旧树是 AND。`stored.filters` 是空数组。`stored.filter.op` 是 `and`。`items[0]` 是原来的 OR 组，里面的 `gt` 和内层 `eq` 都还在。`items[1]` 是 `is_empty`。标签「数量 为空」仍能打开，操作仍是 `is_empty`。高级筛选里根是「满足全部」。原来的「满足任一」在被包进去的那一组里，不要再用 `.first()` 去要求根是「满足任一」。

另加一条行为测试。已有嵌套筛选时从工具栏加一条会改变还看得到的行，刷新之后仍是这一结果。不要改写「平铺条件和一层全满足一起保存」那条。

**爆炸半径**

`addFilter`、`saveFilter`、`removeFilter`、标签渲染、`advancedPatch`、领域里的新纯函数。`rowMatches` 不改。服务端解析不改。只提交 filters 的保存路径不改。

**证明**

上面两条浏览器测试。一条是更新后的看板测试，一条是新的「加上去就生效，刷新仍生效」。放不下时的 alert 用一条深度已经到顶的树盖住，确认没有新标签，旧结果不变。

## 条 5. 一列超过 200 张时，拖进去的卡片不显示

**根因**

`DRAW_CAP` 在 `database-views.tsx` 约 20 行，值是 200。`drawn`（约 172 到 176 行）只取前 200 张。`CalendarView` 的月预算（约 529 到 549 行）在预算用完后把当天画成空列表。新放下的行如果排在窗口外面，提交成功了也不画。第 6 步把「再多就用表格那套固定行高窗口」记成以后的事。这一轮不把它做掉。

**修法**

上限留着。状态文案「还有更多，这里先显示 200 张」留着。成功的 `onCommit`（拖放或日期对话框）记下这张行的 id。`drawn` 和日历的当日预算把这张钉进当前画面，可以暂时是 201 张。已经在前 200 张里的不要再画一次。不要拿它换掉第 200 张，那会把别人藏起来。指针拖放和键盘放下走同一条成功回调。换视图或换分组时清掉钉。

**爆炸半径**

看板列、画廊、列表、日历月预算和未定日期都走 `drawn` 或同一预算。表格的 1000 行性能测试不动。不导出 `drawn`。

**证明**

一列放 201 行。把另一列的一张拖进来。这张的标题在这一列里能看见，状态文案仍在。刷新后如果它仍排在 200 名之外，可以回到窗口外。这一条测的是刚放下的那一下。日历在月预算用完时，把一张拖到已经画空的那一天，当天仍能看见这张。

## 条 6. 方向键移到需要滚动才看得见的列或日期时，只滚动不改值

**根因**

`@dnd-kit/core` 的 `KeyboardSensor` 在 `node_modules/@dnd-kit/core/dist/core.esm.js` 约 1251 到 1258 行，纵向的同样逻辑在约 1279 行。目标在滚动口外、另一轴的位移是 0 时，它 `scrollTo` 然后 return，不走后续的移动。卡片用的是文档流里的 transform，没有 DragOverlay。`.db-board` 和 `.db-cal-wrap` 自己滚动，卡片跟着列走，值不变。

`viewKeyboardCoordinates`（`database-views.tsx` 约 203 到 249 行）按落点序号去瞄准下一格，坐标可以落在视口外。`RecordViews` 的 `onDragEnd`（约 687 到 707 行）只在 `event.over` 的值和当前值不同时 `onCommit`。传感器把位移丢掉之后，`over` 仍是原来的列，`current === next`，不提交。

不要改 `node_modules`。如果每次按键都从那份没变的碰撞矩形重算，瞄准会永远停在起点加一，传感器继续只滚动。

**修法**

在视图模块里用一个 ref 记下 `keyboardAim`，值是逻辑落点的序号和 flow，不依赖过期的碰撞矩形。坐标函数里写入。第一次按键的起点是离碰撞点最近的落点。之后的按键以 `keyboardAim` 为起点，所以第二下不会粘在第 0 列。`onDragStart` 和 `onDragEnd` 之后清掉。指针拖动时这个瞄准保持空。

逻辑落点在滚动口外时，坐标函数返回 `currentCoordinates`，位移是 0，避免传感器再走那条只滚动的分支。函数自己对目标落点节点做 `scrollIntoView`，`block` 和 `inline` 都用 `nearest`。`onDragEnd` 优先用 `keyboardAim`，没有时才用 `event.over`。实时区域的句子用瞄准到的标签。没有按方向键就按空格结束时，值不变，保持现在的空操作。

**爆炸半径**

只影响 `RecordViews` 这套键盘传感器。资料树的 `KeyboardSensor`（`materials.tsx`）不要动。看得见的邻列、邻日测试必须仍然通过，因为那时瞄准和 `over` 一致。

**证明**

列或日期多到目标在视口外。空格开始，方向键移到那一列或那一天，再空格结束。单元格的值变了，滚过去能看见卡片，切到表格也能看见新值。现有的「看板里用键盘把卡片拖到另一列」和日历键盘拖动保持通过。不要断言 `onDragEnd` 调用了几次。

## 条 7 和条 9. 垃圾箱要和资料模块同一套 30 天模型

两条一起做。条 7 是删内联数据库时块先没了、行后进垃圾箱。条 9 是内容块不进 30 天垃圾箱。菜单文案已经是「移至垃圾箱」（`block-menu.tsx` 约 833 行调用 `editor.removeBlocks`）。

### 现在的两套行为

页面已经有 `deleted_at` 和 `trashed_root`。`TRASH_RETENTION_MS` 在 `packages/domain/src/index.ts`，30 天。`purgeExpired`（`packages/dal/src/pages.ts` 约 425 行）和 `purgeExpiredPages`（约 1651 行）按这个时钟彻底删。定时触发沿用 worker 里现有的 scheduled。`deleteWhere`（约 391 行）对注定要彻底删的页面直接 `DELETE FROM blocks`。

`blocks` 表在 `worker/migrations/0001_init.sql` 约 60 行，主键是 `(user_id, id)`。`0003_pages_tree.sql` 给块加了父块、排序和版本，没有 `deleted_at`。现有迁移到 `0006_row_create_key.sql`。不要改 0001 到 0006。

`applyBlockDiff`（`packages/dal/src/index.ts` 约 596 行）对删除执行 `DELETE FROM blocks`（约 652 行），再 `searchUpsert` 空文本。`listPageBlocks`（约 555 行）的 SELECT（约 567 行）没有按删除过滤。`LIVE_SEARCH`（约 245 到 260 行）的 block 分支只要求宿主页还活着。`rebuildSearch`（`pages.ts` 约 256 到 260 行）把该页的块都选出来，没有删除条件。

内联库的窗口在 `PageEditor` 的 `persist`（`editor.tsx` 约 1432 到 1519 行）。先 `putBlockDiff`，块已经没了。然后 `trashAllDatabaseRows`（`api.ts` 约 953 到 974 行）逐行 DELETE。`droppedDatabaseIds`（`editor.tsx` 约 911 行）找出文档里消失的 `databaseBlock`。中间两次请求之间，块不在、行还不在垃圾箱。

编辑器撤销是 ProseMirror 历史，只会在本地把句子插回来。软删之后主键仍被占着。撤销再保存时 `baseVersion` 是 null。活着的行遇到 `baseVersion` null 会走现有的 `WHERE NOT EXISTS` 回滚。不把软删行复活的话，刷新之后句子又没了。

`planBlockDiff`（`packages/domain/src/blocks.ts` 约 291 行）不级联子块。测试「缺父块是 400」删父块而留下子块，期望 400，两块都还在。这个保持。

### 迁移

文件名 `worker/migrations/0007_block_trash.sql`。

给 `blocks` 加 `deleted_at INTEGER` 和 `trashed_root TEXT`。现有行保持 NULL，也就是还活着。SQLite 的 ALTER 不能同时 CHECK 两列，`0003` 的注释已经说明。写入时在代码里保证两列同空或同有。

索引照页面的部分索引来做。活块按页查找。垃圾箱根是 `trashed_root = id`。过期行按 `deleted_at`。

同一份迁移给 `pages` 加可空的 `trash_block_id TEXT`。只有服务端在「因为内联库块被删而把行放进垃圾箱」时填写。普通删行、普通删页保持 NULL。客户端请求体不能带 `deleted_at`，也不能带 `trash_block_id`。

行仍然是页面垃圾箱的根，`trashed_root` 等于行自己的 id。现有测试「删除内联数据库块后行在垃圾箱」要求 `trash.body.pages` 里有这些行 id。`trash_block_id` 是额外标记，不取代页面根。

恢复那一块内联库时，只恢复 `trash_block_id` 等于这块 id 的行。不要恢复这个库里所有在垃圾箱的行，否则用户早先单独删掉的行会回来。单独恢复某一行时清掉 `trash_block_id`。彻底删某一行仍然永久。用户只彻底删这块内容时，不要级联彻底删那些行。行继续走自己的 30 天。不采用这一列的话，撤销块之后会留下空库，这和「中间没有窗口、结果一致」相反。所以这一列留下。

`create_key` 的部分索引条件是 `deleted_at IS NULL`。行被软删后键让出来。不要改 `0006`。

### 写入

diff 里的删除改成 UPDATE。设置 `deleted_at`、`trashed_root`，版本加 1。`baseVersion` 冲突仍是 409，整批回滚，和现在一样。同一次 diff 里父子都删时，子块的 `trashed_root` 用最近的、也在这批删除里的祖先 id。一次菜单操作在垃圾箱里是一行。不要级联删除没有出现在 diff 里的后代。

内联库块被软删时，同一次 `db.batch` 里把这个库的全部活页放进页面垃圾箱，包含筛选藏起来的行。查询不要带筛选。宿主页不进垃圾箱。`visibleDatabase` 仍要求宿主页活着。客户端不再调用 `trashAllDatabaseRows` 来制造这次移动。这个函数没有别的调用方时删掉。响应在块和行都提交之后才返回。中间没有已提交的窗口。

软删的块 id 仍占主键。同一用户、同一页、同一 id、`baseVersion` 为 null、而且行已经软删时，这是恢复。清掉 `deleted_at` 和 `trashed_root`，版本加 1，重新写入搜索文本。活着的行遇到 `baseVersion` null 仍然冲突。另一个用户的同 id 仍然插不进去。

`listPageBlocks`、按 position 列块的那条 SELECT（约 534 行）、`rebuildSearch` 的块查询、`LIVE_SEARCH` 的 block 分支，都要排除 `deleted_at IS NOT NULL`。软删时继续把搜索文档清成空文本。恢复时重新索引。清搜索文本不够，因为 `rebuildSearch` 会在恢复页面时把软删块又编进去。

彻底删除沿用现有 scheduled。到期的块根以及 `trashed_root` 指向它的子块，即使宿主页还活着也硬删。页面到期时，`deleteWhere` 继续硬删这些页面上的全部块。不新增 Workers 绑定、队列、Durable Object，也不在模块顶上放请求状态。不把软删丢进 `waitUntil`。D1 的 batch 就是这次事务。`deleteWhere` 上已有这个注释。

### 接口和界面

`GET /api/trash` 在 `worker/src/pages.ts` 约 38 到 40 行，现在返回 `{ pages, nextCursor }`。`pages` 保持不变。增加 `blocks` 数组。每一项大约是 `{ id, pageId, type, title, deletedAt }`。`title` 用 `extractBlockText` 的短纯文本，或类型名，例如「内联数据库」。不要 HTML。

恢复是 `POST /api/trash/blocks/:id/restore`。彻底删除是 `DELETE /api/trash/blocks/:id`。不要复用 `POST /api/trash/:id/restore`。页面 id 和块 id 都是客户端 UUID，撞上时无法判断。单独路径不用猜。只按当前用户查。别人的块或页面返回 404，响应里不带标题。恢复内联库块时不能恢复别人的行。宿主页已在垃圾箱时拒绝恢复这块，不要把块救回一个已删除的页。恢复和彻底删除幂等。错误形状沿用现有的一种。

`apps/web/src/materials.tsx` 的 `TrashPage`（约 1583 行）今天只列页面根。同一列表加上块根。每行有「恢复」和「彻底删除」，都是 ghost，不新增主按钮。旁边用现有的弱色显示所在页面名。页面上那句「超过 30 天会自动彻底删除」继续覆盖块。

### 和现有测试的关系

「删除后再次读取就没有这块」（`test/blocks.test.mjs` 约 384 行）仍要看到列表为空。靠 `deleted_at IS NULL` 过滤，而不是物理删除。

「内容块移至垃圾箱后，撤销能把句子请回来」（`test/editor.test.mjs` 约 960 行）今天只断言宿主页不在 `/api/trash`，并检查本地撤销。保持本地撤销。另加断言。撤销并保存再刷新，句子还在，这块不在垃圾箱。不撤销时，GET 块列表没有它，GET `/api/trash` 的 `blocks` 有它。搜索找不到这句。把时钟拨过 30 天，或走现有的定时清除，它被彻底删掉。另一个用户的时钟清不掉它。

「删除内联数据库块后行在垃圾箱，宿主页还在」（`test/database-table.test.mjs` 约 351 行）和「筛选藏起的行，删掉内联数据库块后也在垃圾箱」（约 391 行）保持。行在 `pages` 里，宿主页活着。另加一条 HTTP 测试。一次 PUT diff 删掉内联库块之后，GET 块列表没有这块，GET `/api/trash` 包含每一行，宿主页不在垃圾箱。不需要客户端再循环删行。

「缺父块是 400」保持。

### 爆炸半径

`applyBlockDiff`、`listPageBlocks`、旧的 position 列表、`LIVE_SEARCH`、`rebuildSearch`、`deleteWhere`、`purgeExpired`、`worker/src/pages.ts` 的垃圾箱路由、`worker/src/blocks.ts`、`editor.tsx` 的 `persist`、`api.ts` 的 `trashAllDatabaseRows`、`TrashPage`、`boundaries.test.mjs` 的路由允许列表。执行前再搜一遍 `.prepare(` 和 `FROM blocks`。SQL 只放在 `packages/dal/src/index.ts`、`packages/dal/src/pages.ts` 和 `worker/src/test-identity.ts`。

### 证明

上面的 HTTP 测试和编辑器测试。垃圾箱页面截一张，能看见一块内容，以及删掉内联库之后的行。深色一张。

## 条 8. 收藏不能撤销

**根因**

撤销栈在 `PageDetail`（`materials.tsx`）。`pushUndo` 约 1020 行。快捷键在约 1262 到 1310 行，只挂在页面详情上，并且忽略 input、textarea、`.bn-editor`、菜单和对话框。改标题、图标、移到垃圾箱、移动、复制会 `pushUndo`。收藏不会。调用点有侧栏 `onFavorite`（约 427 行）、标题菜单（约 1370 行）、子页行（约 1411 行）。`PageProvider` 的 `setFavorite`（约 210 行）只调 `favoritePage`（`api.ts` 约 319 行）然后刷新。块菜单里的收藏（`block-menu.tsx` 约 968 行）也走到 `onFavorite`。`moveBlockTo` 有自己的撤销，不要并进去。

**修法**

把这一套 undo、redo 和 Ctrl 或 Cmd 加 Z、Shift 加 Z、Ctrl 加 Y 抬到 `PageProvider`，让侧栏「收藏」、标题「添加到最爱」或「从最爱移除」、子页行的收藏共用一条时间线，并和改名、图标、垃圾箱、移动排在一起。撤销和重做调用 `favoritePage` 和取消收藏。`applying` 为真时不要再压栈。不要在 `setFavorite` 里面自动 `pushUndo`，否则撤销自己的请求会再压一条。只恢复 `isFavorite` 这个布尔值。用 `beforeId` 重排收藏顺序不在这一轮。`.bn-editor` 里的 Mod-Z 仍早退，留给编辑器。

**和现有顺序的关系**

现有测试是先改图标，Ctrl+Z，Ctrl+Y，再收藏，再改名，再 Ctrl+Z，期望撤销的是改名。收藏先压栈、改名后压栈时，Ctrl+Z 仍先弹出改名。`pushUndo` 会清空 redo。不要在图标的撤销过程里再压一条收藏。

**爆炸半径**

`PageDetail` 的栈和按键、三处收藏调用、侧栏收藏区。编辑器历史不动。收藏排序不动。

**证明**

浏览器测试。点收藏，侧栏「收藏」里出现，接口也是收藏。Ctrl+Z 之后侧栏和接口都不再收藏。Ctrl+Y 加回来。刷新之后仍是撤销后的状态。标题菜单和侧栏如果都还在，两条路径都走一次。改名仍在收藏之后被 Ctrl+Z 撤销。

## 实施顺序

一条分支，按这个顺序提交。每步都能单独看行为。

1. 条 2 和条 3，接着条 1。都是界面。截图可以一起做。
2. 条 8。收藏撤销不依赖后面的 SQL。
3. 条 4。筛选合并和那条必须改的断言。
4. 条 5。钉住刚放下的卡片。
5. 条 6。键盘瞄准。
6. 条 7 和条 9。迁移、同一批写入、垃圾箱界面、去掉客户端逐行循环。SQL 面最大，放最后。

## 验收清单

本轮一项都没跑。执行时全部跑过才能算完成。

- `npm test` 全过。用例数不少于 183。上一轮在 `test/*.mjs` 里数过 `test(` 和 `it(`，得到 183。本轮没有重数，也没有跑。不许 `test.skip`、`test.only`、`it.only`。产品和测试里不新增 `console.log`。旧标题和旧断言保持，除了条 4 写明的那几条。
- `npm run build` 通过。根脚本是 typecheck，加上 web 构建，加上 worker 构建。worker 的 build 是 `wrangler deploy --dry-run --outdir dist --minify`。只做 dry-run。不登录，不真部署，不改 `compatibility_date`。生产包里不能出现 `test-identity`、`x-workbench-test-user`、`usr_test_a`、`usr_test_b`、`x-workbench-test-workspace`、`test-main`、`x-workbench-test-now`。
- `node scripts/check-licenses.mjs` 通过。锁文件没有 GPL，没有 `@blocknote/xl-`。
- `node scripts/check-design-md.mjs` 通过。不新增 token。如果执行时发现某个 token 躲不掉，同一次改动里更新 `DESIGN.md` 和 `shell.css`，并在报告里逐条写偏离。当前计划的偏离清单是空的。
- 截图在 `/workspace/workbench-plan/step6-fix-shots/`。可以在 `scripts/screenshots.mjs` 加一小段，或用现有浏览器夹具。不要改第 4 步的文案复制清单。现有第 6 步截图复制到 `/workspace/workbench-plan/step6-shots`（脚本大约 471 行），那一段保持。

至少这些画面。

- 560px 日历。日期按钮完整，对话框里日期完整，页面没有被撑出横向大滚动。
- 1280 和 560 的看板卡片、画廊卡片。握把在标题旁边。
- 看板空状态只有一个「分组」。
- 已有嵌套筛选时，工具栏加上的条件真的藏起一行。
- 超过 200 张的列里，刚拖进去的卡片看得见。
- 方向键移到视口外的列或日期之后，表格里能看见新值。
- 垃圾箱里有一块内容，以及删掉内联库之后的行。
- 收藏撤销前后。

改过布局的地方补深色和 560。交互以截图交给人看。没有人要视频。

## 安全约束

筛选 id 和垃圾箱 id 用绑定参数。不要把筛选树拼进 SQL。软删的块不能当活内容读到，也不能被搜到。用户 B 不能恢复或彻底删除用户 A 的块或页面，404 里不带标题。恢复内联库块不能带回别人的行。幂等和 `create_key` 保持。日期对话框不新增第二颗 `.primary`。不新增 Workers 绑定。清除仍走现有 scheduled。软删后的同 id 插入要走复活。筛选包层失败时不保存。客户端不能提交 `deleted_at` 或 `trash_block_id`。

## 这一轮明确不做

不做列的虚拟滚动，不改表格 1000 行那条性能测试。不做命名视图，不做子分组，不做第二套筛选求值。不在读取时折叠 `filter` 和 `filters`。不改 dnd-kit 源码。不重排收藏的 `beforeId`。不把编辑器的 Mod-Z 和页面撤销绑成一条。不级联删除 diff 里没写到的子块。用户只彻底删一块时，不级联彻底删它带进垃圾箱的行。上传仍是本地模拟。BlockNote 只用 core，不用 `@blocknote/xl-*`。

## 计划阶段跳过的步骤

`poteto` 的多阶段剧本里，第 1 步没有跳过，因为这是 9 个跨文件的 bug。第 2 步的原型跳过了。shell 不能批，取舍是根据代码和 `DESIGN.md` 定的。第 3 步的子代理跳过了。无头，而且不能跑 shell，检索用的是 read 和 grep。第 6 步的 `check-plan.mjs` 跳过了，同样因为不能跑 shell。bug-fix 剧本里的复现、先写失败测试、验证、开 PR 属于执行，不属于这份计划。interrogate 的审查子代理没有启动。10 条 GitHub 泳道不做。验收门是上面这份中文清单。

## 残留风险

根因还没有在浏览器里看过。560px 裁切是按格子宽度推的。183 是上一轮的用例计数，不是一次通过的测试运行。`2129365` 没有用 git 核对。`pages.trash_block_id` 是这一轮唯一多出来的列。如果执行时把它拿掉，撤销内联库块会留下空库，这个风险要写进报告。筛选树在深度 3 的组上不能再包一层，工具栏会拒绝并留下 alert，旧结果不变。键盘瞄准如果写成每次从碰撞矩形重算，会卡在起点的下一格。这些都要靠上面的行为测试挡住。

## 实际读过的技能

本会话用 `read_file` 通读了下面这些 SKILL.md。续写这一段时没有重读正文。

- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/poteto-mode/SKILL.md`
- `/home/box/.grok/installed-plugins/ponytail-3d1ab158/skills/ponytail/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-fix-root-causes/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-prove-it-works/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-test-behavior-not-implementation/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-model-the-domain/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/blast-radius/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/interrogate/SKILL.md`
- `/home/box/.grok/skills/frontend-design/SKILL.md`
- `/home/box/.grok/skills/accessibility/SKILL.md`
- `/home/box/.grok/skills/api-and-interface-design/SKILL.md`
- `/home/box/.grok/skills/security-review/SKILL.md`
- `/home/box/.grok/skills/differential-review/SKILL.md`
- `/home/box/.grok/skills/sharp-edges/SKILL.md`
- `/home/box/.grok/skills/workers-best-practices/SKILL.md`

同一次还通读了 poteto 的 `playbooks/multi-phase-plan.md` 和 `playbooks/bug-fix.md`。这两份不是 SKILL.md。没有读 unslop、technical-writing、control-ui、how、architect。没有跑 `check-plan.mjs`。
