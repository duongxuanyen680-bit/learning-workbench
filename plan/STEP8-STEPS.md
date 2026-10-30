## 怎么读

一段是一条线。8.1 绿了才开 8.2。8.2 绿了才开 8.3。8.3 里没被问题挡住的部分绿了才开 8.4。每段结束都要有自己的证据。测试绿只是其中一件。界面还要在浏览器里走通。

执行时从 master 拉 `step8`，worktree 放在 `/workspace/workbench-wt/step8`。四条线是 `step8-fix`、`step8-data`、`step8-ui`、`step8-accept`，各自一个 worktree。只把它们 `--ff-only` 合进 `step8`。不合 master。不推远程。

操作者给出的 master 是 `9d43fed`，并说第 7 步已全部合并，`npm test` 基线 266。本回合不能跑 git，也不能跑测试。这两件事都没有自行核对。

本仓库没有 `control-ui`，也没有 swarm 的十条云主机车道。活体验收沿用现在的 Playwright，入口是 `scripts/browser.mjs` 和 `scripts/local-worker.mjs`。这是照第 7 步的做法。操作者要的就是 8.1、8.2、8.3、8.4。

我选了单独的 8.1，因为两条遗留都不需要新表。宽表是滚动容器被内容撑开。公式里的「今天」是 `now()` 取了 UTC 日期。先修完，后面的 560 截图才量得准。放进 8.2 会把 CSS 和迁移绑在同一次提交里。放进 8.3 会让窄屏问题留到界面轮。

## 给谁用，以及维护的人拿到什么

写页面的人可以按模板建页面或数据库行，在被 `@` 提到的页面底部看来源，并把当前正文存成一版、预览、再恢复回来。第一次打开的人靠按钮上的白话和空状态看懂。

下一位维护者拿到的是同一张 `pages`、同一份块 JSON、同一份 `calendarDay`。模板是带 `is_template` 的隐藏页，不是第二套块仓库。反向链接是一张边表，垃圾箱只影响读取。快照是按页封顶的块副本。公式文本仍然不进 SQL。

## 已经定下来的选择

这些按下面实现。若要改，直接说要哪一种。

- 「今天」用固定时区 `Asia/Taipei`，也就是 UTC+8，没有夏令时。来源是代码里的常量，不是用户设置，也不是请求头。设置页现在只有重点色（`users.accent`，`0002_user_accent.sql`）。请求头会让预览和读行各说各的时区。预览和读行都调用 `packages/domain/src/formula.ts` 里的 `calendarDay`。测试继续用现成的 `x-workbench-test-now` 钉服务器时刻。浏览器里用 `page.addInitScript` 把 `Date.now` 钉在同一个毫秒，不依赖 Playwright 的 clock API，安装的版本本回合没核对。
- 证据是现码，不是猜测。`formula.ts` 的 `now` 用 `toISOString().slice(0, 10)`，这是 UTC 日。读行在 `packages/dal/src/pages.ts` 的 `computedTable` 把 `now()` 传进 `projectComputedCells`。预览在 `apps/web/src/database-table.tsx` 的 `formulaResultText` 把 `Date.now()` 传进同一个 `evaluateFormula`。两边算法已经相同。和台北墙钟差一天，是因为 UTC 日，不是因为预览另写了一套本地日历。对话框那句「预览用的是这台电脑的今天」把这件事说错了。修函数，并改掉这句。
- 快照每页最多 30 份，自动和手动共用这一份名单。第 31 份写入时删掉最旧的那份和它的块行。30 份按 10 分钟一份，大约盖住 5 小时的不同内容。这是存储上限，不是量过的产品研究。Notion 按套餐保留多久，`MATERIALS-PLAN.md` 标了未核实，本回合没有重开帮助中心。
- 内容没变就不再插一份。服务器自己算哈希。手动再点一次，名单不变，界面写「没有新的改动」。
- 自动快照由打开着的编辑器每 10 分钟发一次 POST。服务器发现哈希变了才落库。编辑器卸掉就停。不改 `wrangler.jsonc` 里已有的每天 03:00 cron，不加新的 cron。关着的页面不会自己长历史。
- 恢复先保证正文逐块一致。标题、图标、属性格子不进快照。这是验收句写明的范围。标题要不要一起回去，见下面的问题，回答前不加这一列。
- 恢复前，若当前正文和最新一份快照的哈希不同，先自动存一份当前正文，再套用选中的那份。这样可以再恢复回来。这份自动存档同样占 30 个名额。
- 反向链接只认块正文里的 `pageMention`。关联列不算。同一来源页只出现一次。自己提到自己不出现。来源页或来源块在垃圾箱里就不出现。恢复后同一标题回来。彻底删除后边删掉，请求仍是 200。
- 模板是 `is_template = 1` 的页面。页面模板不进侧栏、收藏和搜索。数据库模板不进行列表。套用是复制，之后两边各改各的。文件块沿用原来的 `fileId`，不复制 R2 对象。属性格子从模板行抄到新行。请求里的标题覆盖模板标题。
- 视觉遵守 `DESIGN.md` 和 `AGENTS.md`。不新增颜色、字号、圆角。每个视图仍然只有一个实心主按钮。`frontend-design` 里另起一套配色的做法不采用。这份简报已经规定了工作台的样子。

## 待用户回答的问题

下面几条规格没写。没有默认。回答前按每条下面的「回答前」执行。

1. 模板从哪里来。甲是「新建」旁边能做一份空白模板，再打开它编辑。乙是页面菜单里「存成模板」，把当前页复制成模板，原页不动。甲的人从空模板写起。乙的人从已经写好的页得到一份副本。两种都放得进同一张隐藏页。回答前，8.2 只做空白模板的创建和套用。8.3 不放「新模板」或「存成模板」按钮。
2. 新建按钮怎么选出模板。甲是单击仍建空白，旁边一个无填充按钮打开模板名单。乙是单击就打开菜单，第一项是空白，下面才是模板。甲不改变现在的单击。乙每次新建都多一步，才是按钮本身在选。回答前，8.3 不改「新建页面」和「新建」的单击。
3. 模板正文里若有内联数据库。甲是整次套用拒绝。乙是丢掉这块，其余照常复制，并告诉人丢掉了。丙是把库、列、视图和行都复制成一份新的。丙会把这一步做大。甲和乙都不会让两个页面共用一个库。回答前，模板里只要有 `databaseBlock`，套用就是 400，不新建页面。这是停住，不是从甲乙丙里选了一个。
4. 恢复时标题和图标动不动。甲是只恢复正文，标题和图标保持打开时的样子。乙是标题、图标和正文一起回到那一版。验收只要求逐块一致，所以 8.2 按甲做正文。回答前不加标题列。若选乙，再加列，不必换表。
5. 反向链接要不要带一句原文。甲是只用来源页的标题，点进去。乙是标题下再加那一块的纯文本。甲用现成标题。乙要处理没有文字的块。回答前面板只显示标题。

## 数据形状

下一号迁移是 `worker/migrations/0009_templates_links_snapshots.sql`。目录里最后一份是 `0008_relation_formula.sql`。不改 0001 到 0008。8.1 没有迁移。

`pages` 只加一列。`is_template INTEGER NOT NULL DEFAULT 0 CHECK (is_template IN (0, 1))`。SQLite 可以加带默认值的列。不重建 `pages`。

边表 `page_links`。列是 `user_id`、`source_page_id`、`source_block_id`、`target_page_id`。主键是 `(user_id, source_block_id, target_page_id)`。索引是 `(user_id, target_page_id, source_page_id)`。没有指向 `pages` 的外键，删除顺序由写路径负责，和现在的批量删除一样。

快照头 `page_snapshots`。列是 `user_id`、`id`、`page_id`、`created_at`、`source`、`content_hash`。`source` 只许 `auto` 和 `manual`。索引是 `(user_id, page_id, created_at, id)`。

快照块 `page_snapshot_blocks`。列是 `user_id`、`snapshot_id`、`block_id`、`parent_block_id`、`sort_key`、`type`、`content_json`。主键是 `(user_id, snapshot_id, block_id)`。一块一行，因为一整页 JSON 会超过 D1 单行 2MB。块本身仍是最多 32KB。`content_json` 就是现表 `blocks.content_json` 的那一份字节。

哈希是活着的块按 `parent_block_id`、`sort_key`、`id` 排好后的稳定 JSON，再做 SHA-256，存十六进制。用运行时的 `crypto.subtle`，不装哈希包。块 id 算进哈希，所以只改顺序也算改过。

`content_hash` 相同则返回已有的那一份，`saved` 为 false，不插入，也不修剪。修剪在插入的同一次 `db.batch` 里做完。删掉超出 30 的最旧头行，并删掉它们的块行。

一页超过 200 个未删除块时，快照和套用模板都是 400，正文是现有的 `VALIDATION_ERROR`，message 用 `Too many blocks`。已有内容不动。200 是猜测的上限，用来躲开一次批处理写太肥。真有更大的页，再把这个数往上提，并在报告里写实测。

模板复制给块换新 id。指向别的页的 `pageMention` 保持原 id。指向模板页自己的，改成新页的 id。属性格子原样抄 `value_json`。公式和汇总没有格子。

`loadRows` 的两处 `deleted_at IS NULL` 再加上 `is_template = 0`。侧栏 `listPageTree`、收藏、搜索的 `LIVE_SEARCH` 也加上。这样模板不会出现在表、侧栏和 Cmd+K 里。

## 公式的一天

`calendarDay(ms)` 用 `ms + 8 * 60 * 60 * 1000`，再取 UTC 的 `YYYY-MM-DD`。只换 `formula.ts` 里 `now` 那一行。`dateAdd`、`dateBetween`、`formatDate` 仍按传入的日期字符串算，不改。

`Date.UTC(2026, 0, 15, 3, 4, 5)` 在台北是 1 月 15 日 11:04。现有断言 `"2026-01-15"` 仍然成立，那条测试不要改期望值。新的边界是 `Date.UTC(2026, 0, 15, 16, 30, 0)`，UTC 还是 1 月 15 日，台北已是 1 月 16 日 00:30。读行必须是 `"2026-01-16"`。

创建时间和编辑时间的日期切片、日历视图上的「今天」高亮，这一步不动。日历高亮仍用浏览器本地的 `getFullYear`。人在台北时，它和公式的「今天」重合。浏览器不在东八区时，两者仍会差一天。

## 接口

错误仍是 `{ error: { code, message } }`。校验失败是 400 `VALIDATION_ERROR`。别人的 id 和不存在的 id 是 404 `NOT_FOUND`，正文不带标题、公式、块文本。不新开 422。

`POST /api/pages` 在现有 `title`、`icon`、`parentId` 上增加可选的 `templateId`。不传时和现在一样。`POST /api/databases/{id}/rows` 在现有 `{ title }` 上增加可选的 `templateId`。`parseRowTitle` 的旧调用改走新的解析函数，只读 `title` 的旧请求体仍然合法。`Idempotency-Key` 命中已有行时，直接返回那一行，不再复制块。

`POST /api/templates` 的请求体是 `{ kind, title, databaseId }`。`kind` 是 `page` 或 `database`。页面模板的 `databaseId` 必须是 null。数据库模板必须带这个用户的、宿主页还活着的库 id。成功是 201，正文是 `{ id, title, kind, databaseId, pageId }`。`pageId` 是隐藏页，主人可以用现有的块接口编辑它。别人用这个 id 做 GET 是 404。

`GET /api/templates` 用查询参数 `kind=page`，或 `databaseId`。返回 `{ templates: [{ id, title, kind, databaseId }], nextCursor }`。沿用 50 条的页大小。只返回这个用户的模板。

`GET /api/pages/{id}/backlinks` 返回 `{ backlinks: [{ pageId, title }], nextCursor }`。来源页按 `updated_at` 新的在前。目标页必须是这个用户的、未删除的页，否则 404。垃圾箱里的标题不会出现。

`PUT /api/pages/{id}/blocks` 的响应仍是 `{ blocks }`。不往这份响应里加字段。旧测试读的是 `blocks`。保存成功后，同一批里按块换掉 `page_links`。纯函数 `mentionPageIds` 放在 `packages/domain/src/blocks.ts`，走遍内容 JSON 里 `type` 为 `pageMention` 的节点，表格里的也算。

`GET /api/pages/{id}/snapshots` 返回 `{ snapshots: [{ id, createdAt, source }], nextCursor }`。新的在前。最多 30 条，一页就够。

`POST /api/pages/{id}/snapshots` 的请求体是 `{ source }`。`source` 只许 `auto` 或 `manual`。成功是 200，正文是 `{ id, createdAt, source, saved }`。`saved` 为 false 时 `id` 是已有的那一份。

`GET /api/pages/{id}/snapshots/{snapshotId}` 返回 `{ id, createdAt, source, blocks, nextCursor }`。`blocks` 的形状和现有的块列表相同。预览走这份，不写活页。

`POST /api/pages/{id}/snapshots/{snapshotId}/restore` 成功是 200，正文是 `{ restored: true }`。随后的块 GET 与快照逐块比较 `id`、`parentBlockId`、`sortKey`、`type`、`props`、`content`。不比较 `version`。快照里的 `databaseBlock` 和活页对不上时是 409，活页一个字节都不改。对得上的数据库块保持不动，不重建库，也不删库。其余多出来的活块在这次恢复里直接删掉，不进 30 天垃圾箱，避免每一次恢复都堆满垃圾箱。它们的搜索行和 `page_links` 一起删。

别人对上述路径一律 404。

## 步骤 8.1 两条遗留（分支 step8-fix）

依赖无。从刚拉出的 `step8` 拉出。

改这些地方。

- `packages/domain/src/formula.ts` 增加 `calendarDay`，`now` 那一支改用它。
- `apps/web/src/database-table.tsx` 的 `formulaResultText` 继续把 `Date.now()` 传进 `evaluateFormula`。说明文字改成「今天按台北时间」。`db-scroll` 在横向溢出时显示一句 12px 的 `--muted` 说明「左右滑动查看其余列」，并用 `aria-describedby` 指到这句。这个区域已经能用键盘聚焦。补上左右方向键，每次滚动约 80px。
- `apps/web/src/shell.css` 的 `.db-scroll` 保持横向滚动，并写上 `min-width: 0`。`body` 使用 `overflow-x: clip`，让页面本身不成为横向滚动条。
- `apps/web/src/editor.css` 的 `.page-editor`、`.bn-editor` 写上 `min-width: 0` 和 `max-width: 100%`。内联数据库所在的块也要能缩进滚动容器。不改列宽函数 `columnWidth`。

根因按现码推断，本回合没有在浏览器里量过。`database-table.tsx` 把 `tableMin` 写成表格的 `minWidth`。名称列 160，其余列大多 160。`.db-scroll` 虽然是 `overflow: auto`，BlockNote 的块默认会跟着最小内容变宽，于是要么整页被撑出屏幕，要么被外面的裁切吃掉，人看不见能滑。8.1 先写会失败的浏览器断言。若断言说明滚动容器其实已经在滑、只是没有提示，就只加提示和 `body` 的 clip，不再改祖先宽度。

先写会失败的测试。

- `test/formula.test.mjs` 增加边界时刻。头仍是 `x-workbench-test-now`。期望值手算，不从一次运行里抄。`16:30Z` 的 `now()` 是 `2026-01-16`。旧的 `03:04:05Z` 仍是 `2026-01-15`。
- `test/database-formula.test.mjs` 里那句「预览用的是这台电脑的今天」改成新句子。这是这一步唯一改写的旧断言，因为那句就是要修的错话。再用 `addInitScript` 把页面的 `Date.now` 钉在 `16:30Z`，预览文字是 `2026-01-16`。同一时刻用头去 GET 这一格，也是 `2026-01-16`。
- 新的 `test/table-scroll.test.mjs`。视口宽 560。建一个至少四列的表，使 `tableMin` 大于内容区。断言 `documentElement.scrollWidth` 不大于 `clientWidth`。断言 `.db-scroll` 的 `scrollWidth` 大于 `clientWidth`。断言那句提示可见。焦点在表格区域时按方向键或直接改 `scrollLeft` 后，最后一列表头能进入视野。1280 且列少到放得下时，那句提示不出现。深色下提示仍是 `--muted`。

这一轮没有新接口，也没有迁移。

和 Notion 的对照。Notion 的宽表在窄窗口里在表格内部横向滑动，页面不跟着变宽。本轮做成同样的滚动，并加一句文字，因为系统滚动条会藏起来。Notion 的「今天」按人的时区。这里固定台北，依据是操作者这句「用户在台北 UTC+8」。帮助中心本回合没有重开，对照来自已读的 `MATERIALS-PLAN.md`。

截图写到 `qa/`，8.4 再拷到 `/workspace/workbench-plan/step8-shots/`。不要改 `scripts/screenshots.mjs` 里已经拷向 `step6-shots` 和 `step7-shots` 的那两段。

- `scroll-560.png`。能看见提示，最后一列要横滑才出现，页面没有横向滚动条。
- `scroll-1280.png`。列放得下时没有这句提示。
- `scroll-dark.png`。
- `formula-today-1280.png`。对话框里预览是台北那一天，说明文字是新的那句。
- `formula-today-dark.png`。
- `formula-today-560.png`。对话框里的控件仍能点到。

验收。测试单独通过不算这一段做完。

`npm test` 全过。用例数不少于 266，也不少于这一段开始前的数量。没有 `test.skip`、`test.only`、`it.only`。产品代码和测试不新增 `console.log`。`npm run build` 通过。Worker 的 build 就是 `wrangler deploy --dry-run`。`node scripts/check-licenses.mjs` 通过。锁文件没有 GPL，也没有 `@blocknote/xl-`。`node scripts/check-design-md.mjs` 通过。这一段不装包，不加 token。`worker/dist/prod.js` 不含 `test-identity`、`x-workbench-test-user`、`usr_test_a`、`usr_test_b`、`x-workbench-test-workspace`、`test-main`、`x-workbench-test-now`。

性能。边界只是一次日期换算，不单独报一个倍率。560 的页面打开后表格能滚，这个交互就是这一段的活体检查。

这一段不做模板、反向链接、快照、日历高亮、用户时区设置。

## 步骤 8.2 数据层（分支 step8-data）

依赖是 8.1 已 `--ff-only` 合进 `step8`，并且 8.1 的验收重跑过。从更新后的 `step8` 拉出。

改这些地方。

- `worker/migrations/0009_templates_links_snapshots.sql` 写上面的列和三张表。
- `packages/domain/src/blocks.ts` 增加 `mentionPageIds`。
- `packages/domain/src/index.ts` 解析模板创建、可选的 `templateId`、快照请求。`PageCreate` 增加可选的 `templateId`。导出新的行创建解析，旧的只含标题的请求体仍然通过。
- `packages/dal/src/pages.ts` 的 `listPageTree`、收藏查询、`loadRows`、`createPage`、`createDatabaseRow`、`applyBlockDiff` 的调用方、`purge` 用的 `deleteWhere`。模板页从这些列表里滤掉。`deleteWhere` 同时删掉这些页的 `page_links`、`page_snapshots`、`page_snapshot_blocks`。块被彻底删除时删掉它的边。进垃圾箱和恢复不改边，只靠读取时的 `deleted_at`。
- `packages/dal/src/index.ts` 的 `applyBlockDiff` 在同一批里按块替换 `page_links`。`LIVE_SEARCH` 排除模板页。新函数接到 `forUser`。SQL 仍只出现在 `packages/dal/src/index.ts` 和 `packages/dal/src/pages.ts`。`test/boundaries.test.mjs` 的允许列表一字不改。
- `worker/src/pages.ts` 增加模板、反向链接和快照路由。
- `worker/src/databases.ts` 的建行改用新的解析函数。
- `apps/web/src/api.ts` 认得可选字段，避免界面轮才发现响应读不出来。这一轮不画新按钮。

先写会失败的测试，放在 `test/templates.test.mjs`、`test/backlinks.test.mjs`、`test/snapshots.test.mjs`。沿用 `unstable_dev` 和 `x-workbench-test-user`。不断言内部函数被调用了几次。期望值按规格写，不从一次运行里抄。

模板。空白页面模板创建后，侧栏 GET 和搜索都没有它。空白数据库模板创建后，行 GET 仍是空列表。套用页面模板后，新页的块在类型、父子、顺序和内容上与模板一致，块 id 不同。再改模板，新页不变。套用数据库模板后，行列表出现新行，属性格子与模板相同，模板行仍不在列表里。同一把 `Idempotency-Key` 再 POST 一次，还是这一行，块不会再复制一份。模板里放一个 `databaseBlock`，套用是 400，页面数不变。别人用这个模板 id 套用、GET、编辑块，都是 404，正文没有标题。超过 200 块是 400，新页不出现。

反向链接。甲页正文写入指向乙的 `pageMention` 后，乙的 GET 出现甲的 `pageId` 和标题。删掉这块提及后再 GET，名单是空数组。同一页提两次，名单里甲只出现一次。甲提到自己，不出现。甲进垃圾箱后，乙的 GET 不再有甲。恢复后甲回来，标题还在。彻底删除后不再出现，乙的 GET 仍是 200。只把那一块送进块垃圾箱，名单里没有甲。恢复那一块后甲回来。别人 GET 乙的反向链接是 404，正文没有甲的标题。关联列里的页 id 不会变成反向链接。

快照。连续两次 POST 同一正文，`saved` 第二次是 false，`id` 相同，名单仍是一条。改一个块后再 POST，`saved` 是 true，名单两条，新的在前。第 31 次不同内容之后，名单仍是 30，最旧的那份 GET 是 404。恢复后，块 GET 与快照在 `id`、`parentBlockId`、`sortKey`、`type`、`props`、`content` 上一致。恢复前若当前正文不同于最新快照，名单里会先多一份自动存档，除非已经满 30 因而挤掉最旧的。快照含有的 `databaseBlock` 在活页上已经没了，恢复是 409，随后的块 GET 与恢复前一致。别人 POST、GET、恢复都是 404。正文里写 `DROP` 或 `constructor` 的块，快照 GET 仍是 200，响应没有 `stack`，也没有 `D1_ERROR`。

验收。测试单独通过不算这一段做完。

`npm test` 全过。用例数不少于 266，且不少于 8.1 结束时的数量。旧断言除了 8.1 已经改过的那句说明，不再改。没有跳过和 `only`，没有新的 `console.log`。`npm run build`、许可脚本、`node scripts/check-design-md.mjs`、`prod.js` 的那组身份词检查，都与 8.1 相同。

性能。先对一页 50 个块 POST 快照，再 GET 预览。两边都要 200。任一超过 2 秒就失败。2 秒是猜测的上限。第一次跑把时间写进测试输出。不拿没有快照的 master 和这一边算一个倍率。

这一轮没有界面截图。不做模板按钮、反向链接面板、历史对话框。不做第 1 问里的「存成模板」。不把标题写进快照。

## 步骤 8.3 界面（分支 step8-ui）

依赖是 8.2 的验收已经在 `step8-data` 上通过。从更新后的 `step8` 拉出。第 1 问和第 2 问若还没有回答，模板按钮整段跳过，并在报告里写明挡住了。反向链接和历史照常做。

人打开页面，能在底部看到「反向链接」。没有来源时写「还没有页面提到这里」。有来源时，每一行是页面标题，点了打开那一页。保存提及之后，已经打开的目标页不用整页刷新就会换名单。进垃圾箱、恢复、彻底删除也一样。

人能点标题旁的无填充按钮「历史」。对话框里列出时间和「自动」或「手动」。时间用台北的 `YYYY-MM-DD HH:mm`，`tabular-nums`。空名单写「还没有历史版本」。按钮「保存版本」在没变化时把说明写成「没有新的改动」。「预览」在对话框里把那一版画成只读文字，不替换正在编辑的正文。「恢复这一版」用现成的 `Modal`，先问「恢复会用这一版替换现在的正文」。确认和取消都是 ghost。整页唯一的实心按钮仍是原来的「新建」。

编辑器挂上后每 10 分钟 POST `{ source: "auto" }`。请求在飞时，下一次到点就跳过。卸掉编辑器就清掉计时器。保存成功、以及侧栏里的垃圾箱操作成功之后，发一个窗口事件。打开着的反向链接面板听到就重新 GET。事件只用来刷新，名单仍以 GET 为准。

模板按钮在两问都有回答之后再做。整页仍然只有一个实心「新建」。模板名单用无填充按钮或菜单，热区桌面至少 40px，560 下至少 44px。空名单写「还没有模板」。选中一个模板后，新页或新行打开就能看见抄来的正文。第 3 问回答前，不提供含数据库的模板。若套用仍返回 400，对话框用 `role="alert"` 说明没建成，不留下半页。

焦点环仍是 2px `--accent`、偏移 3px。不用颜色单独表示能滑动或出错。图标继续 `aria-hidden`。不新增 token。若实现时发现必须新增，同一提交里改 `DESIGN.md` 和 `shell.css`，并在报告里逐条说明。

沿用 `apps/web/src/materials.tsx` 的页面壳和 `apps/web/src/editor.tsx` 的保存。反向链接面板放在编辑器正文下面。历史对话框沿用 `database-table.tsx` 里的 `Modal`。不新做一套浮层。

先写会失败的浏览器测试，放在 `test/backlinks-ui.test.mjs` 和 `test/snapshots-ui.test.mjs`。用键盘完成，不只有鼠标路径。

验收。测试单独通过不算这一段做完。

`npm test` 全过，用例数不少于 266，且不少于 8.2 结束时的数量。在甲页用键盘写入对乙的提及，打开乙，面板出现甲的标题。删掉提及后，乙不用整页刷新，面板变为「还没有页面提到这里」。把甲送进垃圾箱，面板不再有甲。恢复后甲的标题回来。彻底删除后不再出现。点「保存版本」，名单出现「手动」。预览里能看见当时的句子，编辑器里的句子还在。确认恢复后，编辑器里的句子与那一版一致，刷新后仍在。再点「保存版本」且正文没变，出现「没有新的改动」，名单条数不变。用 `addInitScript` 把时间往前拨 10 分钟，正文已改过，则多一份「自动」。正文没改过，则条数不变。1280、560、深色都走一遍。560 下页面没有横向滚动条，历史对话框里的按钮仍能点到。打开这些页面时 `.primary` 不多出一颗。`npm run build`、许可脚本、设计脚本、`prod.js` 身份词，都与 8.1 相同。

性能沿用 8.2 的 2 秒。这一段不放宽。

截图。

- `backlinks-1280.png`。面板里能看见来源标题。
- `backlinks-dark.png`。
- `backlinks-560.png`。面板在页内，页面不被撑出屏幕。
- `snapshot-1280.png`。历史对话框开着，能看见时间和预览。
- `snapshot-dark.png`。
- `snapshot-560.png`。
- 模板按钮若这一轮做了，再加 `template-1280.png`、`template-dark.png`、`template-560.png`。菜单里能看见模板名，实心按钮仍是一颗。没做就不要空图。

和 Notion 的对照。Notion 把反向链接放在页面底部，按来源页归并。这里同样放在底部，只显示标题，原文等第 5 问。Notion 的历史从页面角落打开，可以预览再恢复。这里用「历史」二字，避免只放一个看不懂的图标。Notion 的新建按钮可以选数据库模板和页面模板。按钮的摆法本轮等第 1、2 问。帮助中心本回合没有重开。

这一段不做模板按钮里的数据库深拷贝、快照标题恢复、引用原文、栏宽拖拽、第二套配色。

## 步骤 8.4 验收（分支 step8-accept）

依赖是 8.3 的验收已经在 `step8-ui` 上通过。从 `step8-ui` 拉出。验收里发现的修正只提交在这条分支。

在这条 worktree 上独立重跑 `npm test`、`npm run build`、`node scripts/check-licenses.mjs`、`node scripts/check-design-md.mjs`。再检查 `worker/dist/prod.js` 不含 8.1 列出的那组身份词。用 `scripts/screenshots.mjs` 新增的第 8 步一节造数并截图。造数走公开接口。不在产品代码里加测试开关。并排图沿用 `compare-table.png` 的做法。左是 `/workspace/workbench-plan/ref/notion-ref.png`，右是该屏的 1280 图，两张图高 800，间距 12，白底。图先落在仓库的 `qa/`，再拷到 `/workspace/workbench-plan/step8-shots/`。不要改已经拷到 `step4-shots`、`step6-shots`、`step7-shots` 的清单。

截图再补这些并排图。

- `compare-scroll.png`。
- `compare-formula-today.png`。
- `compare-backlinks.png`。
- `compare-snapshot.png`。
- 若 8.3 做了模板按钮，再加 `compare-template.png`。

安全自审写进 `/workspace/workbench-plan/step8-shots/SECURITY.md`。对着这一步的实际 diff 写。按四档归类。要改、可考虑、记下、驳回。执行时如果能开一个只读的第二意见，就开。开不了就由验收线自己填，并写明只有一条线看过。至少核对这些项。

- 别人 GET 或 POST 模板、反向链接、快照、恢复，都是 404，正文不带标题和块文本。
- 提及的页 id、模板 id、快照 id 都只当绑定参数，不进 SQL 拼接。
- 不存在 `eval`、`Function`、`new Function`。
- 垃圾箱里的标题不会出现在仍可见的反向链接里。恢复后标题回来。彻底删除后边和快照一起消失。
- 恢复对不上的数据库块时，活页保持恢复前的块 GET。
- 套用别人的模板不会复制出页面。含 `databaseBlock` 的模板在第 3 问回答前不会建成半页。
- 快照和模板复制不会把别的用户的块写进来。
- 文件块恢复后仍不使用格子里的原始字符串当 `src`。
- 生产包没有测试身份入口。本步没有创建远程资源，也没有不带 `--dry-run` 的 deploy。
- `page_links` 的替换和快照的修剪都在同一次 `db.batch` 里完成。同一份内容 POST 两次，名单不加行。

锐边再写四条。满 30 份时最旧的一份会静默消失。恢复会删掉快照里没有的非数据库块，确认对话框是唯一的提醒。时区常量是台北，人若换城市，公式的「今天」不会跟着走。模板里的文件块和原页共用一个文件，删文件会两边一起没。

然后把 `step8-accept` `--ff-only` 合进 `step8`。不合 master。不推远程。

验收。上面的命令都重新通过。用例数不少于 266，且不少于 8.3 结束时的数量。清单里有的图都在 `step8-shots/`。并排图的左侧能对上参考图。`SECURITY.md` 在。`step8` 的头是这次快进的结果。报告逐条列出相对 `DESIGN.md` 的偏离。预期没有新的偏离。历史和模板菜单继续用 ghost。提示用 `--muted` 和 12px。这些都不算偏离。

性能再跑一次 8.2 的 50 块快照。上限仍是 2 秒。结果写进报告。不在验收里改产品代码来追这个数字，除非它真的失败。失败才回到 8.2 修。

## 这一整步不做

不做 Notion 的模板按钮块、重复模板、以及把模板放进侧栏树。不做引用原文，除非第 5 问选了乙。不做快照里的标题、图标、属性格子，除非第 4 问选了乙。不做内联数据库的深拷贝，除非第 3 问选了丙。不做关联列的反向链接。不做用户时区设置，不做时区请求头。不改日历视图的本地「今天」，不改创建时间的 UTC 切片。不把快照做成 Worker cron。不提高 30 和 200 这两个上限，除非实测失败。不装任何 npm 包，包括公式库、哈希库、zod，以及 `@blocknote/xl-*`。不引入 Queues、Durable Objects、Analytics Engine、新的 D1 或 R2 绑定。不改 `compatibility_date`。不开启 Workers Logs。不跑 `wrangler login`，不跑不带 `--dry-run` 的 deploy。

## 取舍

- 模板是隐藏页，反向链接是边表，快照是按块的一份副本。这是 `principle-model-the-domain`。没有把模板正文再存成一份平行 JSON，也没有在每次打开页面时扫全表找 `@`。
- 先定列、哈希和 `calendarDay`，再做对话框。这是 `principle-foundational-thinking`。8.3 不开工，直到 8.2 的套用、垃圾箱和逐块恢复都有结果。8.1 单独在前，因为后面的窄屏图依赖它。
- 外部 JSON 在路由入口解析。`kind` 和 `source` 只有两个合法值。页面模板带了库 id，或数据库模板没带库 id，都是 400。这是 `principle-type-system-discipline`。
- 同一份内容保存两次得到同一份快照。边表按块整批替换，做两次和做一次一样。建行的 `Idempotency-Key` 命中后不再复制。这是 `principle-make-operations-idempotent`。
- 测试看的是 GET 名单、400、409、垃圾箱前后的标题、恢复后的块。这是 `principle-test-behavior-not-implementation`。不断言 SQL 文本，也不断言某个内部函数被调用了几次。
- 宽表修在滚动容器和它的祖先，不在每一列上再夹一层宽度。公式的一天修在 `now` 的那一次取日，不在对话框里再算一遍。垃圾箱不删边，恢复才能把同一条带回来。这是 `principle-fix-root-causes`。
- 每一段都有浏览器或接口的活体检查，截图落在 `step8-shots/`。这是 `principle-prove-it-works`。本计划没有跑这些检查。
- 旧的块 PUT 响应不加字段。`boundaries.test.mjs` 的 SQL 允许列表不扩大。`loadRows`、侧栏、搜索三处必须同时滤掉模板，否则模板会从漏掉的那一处露出来。这是 `blast-radius` 里这一步安全所依赖的事实。本计划没有跑测试。这些要在 8.2 第一次 `npm test` 里证明。证明之前算未证实。
- 界面不另起视觉。`accessibility` 落在原生按钮、`dialog`、标签、`aria-describedby`、左右键、40 和 44 的热区，以及滚动提示不单靠颜色。
- 别人的 id 一律 404。提及和快照只走绑定参数。这是 `security-review` 和 `sharp-edges`。满 30 份会丢最旧的一份。恢复会删块。时区是常量。文件 id 在套用时共用。这些都写进 8.4 的锐边。
- `workers-best-practices` 要求这一步不要加绑定、不要改兼容日期、不要在模块顶层记用户数据。快照在请求里写完，不用 `waitUntil`。已有的每天一次 cron 保持原样。现有 Worker 没开日志。这一步不去开。
- `api-and-interface-design` 落在沿用现有错误形状、列表带 `nextCursor`、新字段可选、以及建行的幂等键真正生效。
- `differential-review` 和 `interrogate` 用在 8.4，对着 diff 写 `SECURITY.md`。本计划没有 diff，所以四档现在是空的。不在这里假装审过。
- 多阶段剧本里的原型、子代理和 `check-plan.mjs` 这一回合不做。原因是不能跑命令，也不能改文件。产品上没写死的五问留在上面，没有用实验替操作者选。

## 未核对

没有跑 `npm test`、`git rev-parse`、`wrangler`、`node scripts/check-design-md.mjs` 和 `check-plan.mjs`。266 和 `9d43fed` 是操作者给出的。宽表在 560 下究竟是整页被撑开，还是已经被裁切，要 8.1 的浏览器测试才知道。2 秒和 200 块是猜测的上限。台北没有夏令时，所以用固定的 8 小时。若以后要跟着用户走，再换掉这个常量。Playwright 是否带 clock API 没核对，所以时间钉在 `addInitScript`。D1 一次批处理能否写下 200 块，要 8.2 第一次跑才知道。

本回合没跑浏览器，也没跑测试。风险是 560 的滚动根因还是推断，以及第 1 问到第 5 问不回答，模板按钮就不会出现。

## 实际读过的技能

- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/poteto-mode/SKILL.md`
- `/home/box/.grok/installed-plugins/ponytail-3d1ab158/skills/ponytail/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-fix-root-causes/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-prove-it-works/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-test-behavior-not-implementation/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-model-the-domain/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-foundational-thinking/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-type-system-discipline/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/blast-radius/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-make-operations-idempotent/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/interrogate/SKILL.md`
- `/home/box/.grok/skills/frontend-design/SKILL.md`
- `/home/box/.grok/skills/accessibility/SKILL.md`
- `/home/box/.grok/skills/api-and-interface-design/SKILL.md`
- `/home/box/.grok/skills/security-review/SKILL.md`
- `/home/box/.grok/skills/differential-review/SKILL.md`
- `/home/box/.grok/skills/sharp-edges/SKILL.md`
- `/home/box/.grok/skills/workers-best-practices/SKILL.md`

另外读过剧本 `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/poteto-mode/playbooks/multi-phase-plan.md`。它不是 SKILL.md。通用骨架没有原样抄进正文，因为操作者指定了与第 7 步相同的分段写法。

## 用户拍板（2026-10-26 13:38 台北，经与 Muse 在 Slack 讨论）
1. 模板来源：两种都支持，可以把现有页面「存成模板」，也可以新建空白模板。
2. 新建按钮：单击仍然新建空白页；旁边加小箭头选模板，箭头的点击区域要放大。
3. 模板含内联数据库：套用时把整个库复制一份，只带结构和视图，不带数据行；不加「带示例数据」开关。
4. 恢复历史版本：标题和图标一起恢复；确认框里先预览恢复后的标题和图标。
5. 反向链接面板：显示来源页标题，下面截 1 到 2 行引用处的原文。
A. 恢复前先自动存一份快照（计划里已有）。
B. 「把模板插入已有页面」不在第 8 步做，排进第 9 步；8.3 只做新建页面时套用。
C. 快照保留规则：每 10 分钟检查一次，内容变了才存，每页留最近 30 份，支持手动存；另外每天至少留一份，保存 30 天（按台北日期算）。8.2 已经在收尾，如果 8.2 没有包含这一条，就在 8.3 开工前加一小轮 8.2b（数据层加保留规则和清理，配先失败的测试），合格后再开 8.3。
