# 学习工作台 第 5 步分步计划：资料模块 P4 数据库表格视图（2026-10-24 07:25 台北时间写）

范围：只做资料模块 P4 数据库的表格视图。基线是第 4 步合进 master 之后的 master（当前工作区是 `step4-accept` 的 `304fdbf`，含 P1 页面树、P2 块编辑器和 KaTeX 行内公式、P3 文件与搜索）。第 4 步的修复回合大约 09:30 结束。那之后才把第 4 步合进 master，再从 master 拉出 `step5`。三条线各自一个 worktree，按顺序做。5.1 绿了才开 5.2，5.2 绿了才开 5.3。整步目标：10/24 18:00（台北时间）前验收完。会话按 grok-4.7 xhigh 估。近几条线每条 1 到 3 小时，另加验收。这里按这个速度估，不用资料计划里 P4「约 14 小时」的旧数字。

视觉基准：`/workspace/workbench-plan/ref/notion-ref.png`。沿用 `DESIGN.md` 和 `AGENTS.md`。正文白底、侧栏浅灰、淡分隔线、选中用 `--hover`、字用 `--text` / `--muted`、系统无衬线、每个视图只有一个实心主按钮、焦点环 2px `--accent` 偏移 3px。表格行用已有的 `--line`。数字和时间列 `tabular-nums` 右对齐。不新增颜色、字号、圆角 token。状态不另做一套彩色标签，用已有徽标（`--hover` 底、`--muted` 字）加上分组文字。

用户拍板（沿用 2026-10-23，本步不再改）：上传仍是本地模拟。允许的文件类型仍不含 mp3、mp4。垃圾箱仍是 30 天。编辑器仍只用 BlockNote 核心包，不碰 `@blocknote/xl-*`。

本步做：内联数据库和整页数据库。每一行是一个页面。属性类型为文本、数字、单选、多选、状态、日期、复选框、URL、邮箱、电话、文件、创建时间、编辑时间。表格里能增删行、增删列、改单元格、把行打开成页面。一个视图上的筛选只做 AND。排序可以多级。筛选和排序写进该视图，刷新还在。全部走 `forUser`，按用户隔离。

本步不做：看板、列表、画廊、日历（P5），关联、汇总、公式（P6），模板、历史、反向链接（P7），导入导出（P8）。也不做分组、嵌套 OR、冻结列、列拖拽排序、时间线、图表、表单、人员、按钮、地点。

注意：`worker/migrations/` 里已有 `0001_init.sql`、`0002_user_accent.sql`、`0003_pages_tree.sql`、`0004_files_search.sql`。下一号是 **0005**。`databases` 和 `database_views` 在 0001 已有。`pages.database_id` 在 0003 已有，目前没有写入。`test/` 里 `test(` 共 114 处，与本步要求的起点一致。这个数是清点 `test/*.mjs` 得到的，本计划没有跑 `npm test`（本回合不能跑 shell）。

旧断言按下面处理，其余标题和断言一字不改。

- `test/boundaries.test.mjs` 只允许 `packages/dal/src/index.ts`、`packages/dal/src/pages.ts`、`worker/src/test-identity.ts` 出现 `.prepare(`。新的 SQL 只能写进前两个文件。不新开含 `.prepare(` 的文件，允许列表一字不改。
- `test/http.test.mjs`「只读列表只返回当前用户的页面、块、数据库和视图」用 `INSERT INTO databases (user_id, id)` 和 `INSERT INTO database_views ... config_json '{"columns":["a"]}'`。所以 0005 给 `databases` 加的列必须可空，不能让这条旧插入失败。`listDatabases` 的返回里仍要有 `id`。读旧视图时，不认识的 `config_json` 当成没有筛选、没有排序，不能 500。
- `test/ui.test.mjs` 把侧栏 `nav a` 锁成「首页、今天、趋势、薄弱点、资料、设置」，并且这六个页面的正文不能出现数字。数据库不进侧栏导航，不在首页展示行。行数、日期、电话只出现在 `#/library/{pageId}` 里。
- `test/pages.test.mjs` 不比较整个页面 JSON，只比较它点名的字段。不要为了加字段去改这些断言。页面列表对现有数据的结果必须和现在一样。`pages.database_id` 为空的页继续出现。
- `MAX_PAGE_SIZE` 仍是 50。不要放宽，否则 `pageSize` 超过 50 会被拒绝的旧测试会断。

开工前先建集成分支，它不是第四条实现线。从已经含第 4 步的 master 拉 `step5`，worktree 放在 `/workspace/workbench-wt/step5`。之后只把三条线 `--ff-only` 合进 `step5`。不合 master。不推远程。

## 步骤 5.1：数据库的数据和接口（分支 step5-data，worktree /workspace/workbench-wt/step5-data）

依赖：无。从刚拉出的 `step5` 拉出。第 4 步还没进 master 时不开工。

内容：

- 数据形状先定死，写在 `packages/domain`。一个数据库属于一个宿主页面。`placement` 只有 `page`（整页）和 `inline`（内联）。一行就是一个 `pages` 行，`database_id` 指向这个数据库，`parent_id` 永远是宿主页。名称就是这一页的 `title`，不是属性表里的一行，不能当列删掉。创建时间、编辑时间不另存值，读 `pages.created_at` 和 `pages.updated_at`。其余属性的值才进 `page_properties`。缺行表示空。复选框没有空，缺行按 `false`。这是为了让「过期的创建时间」和「又空又假的复选框」写不出来。
- 类型做成一张表，不散落在路由里。`type` 只用这些字符串：`text`、`number`、`select`、`multi_select`、`status`、`date`、`checkbox`、`url`、`email`、`phone`、`file`、`created_time`、`edited_time`。单选、多选、状态的选项放在属性的 `config_json`，选项 id 用 `crypto.randomUUID()`。状态的每个选项还有分组，只允许 `todo`、`doing`、`done`。单选没有分组。筛选操作符也在这张表上，按类型列出。写进视图的操作符不在表里就是 400。文本、URL、邮箱、电话：`equals`、`contains`、`is_empty`、`is_not_empty`。数字：`eq`、`gt`、`lt`、`is_empty`。单选和状态：`is`、`is_not`、`is_empty`。多选：`contains`、`is_empty`。日期、创建时间、编辑时间：`on`、`before`、`after`、`is_empty`（创建时间和编辑时间没有 `is_empty`）。复选框只有 `is`。文件只有 `is_empty`、`is_not_empty`。条件之间只做 AND。排序方向只有 `asc` 和 `desc`，数组顺序就是优先级，最后用行 id 打破平局。空值一律排在最后，不管升序还是降序。
- 值的边界放在 domain。文本 1 到 2000 个码位，去掉控制字符。数字必须是有限数，绝对值不超过 `1e15`，拒绝 `NaN` 和无穷。日期只收 `YYYY-MM-DD`。URL 只收 `http:` 和 `https:`，用 URL 解析，最长 2000，拒绝 `javascript:`、`data:` 和带用户名的地址。邮箱最长 200，恰好一个 `@`，没有空格和换行。电话最长 40，只允许数字、空格、`+`、`-` 和括号。文件值是当前用户的一个 ready 文件 id。单选和状态的值是一个选项 id 或空。多选是去重后的选项 id 数组，最多 100 个。复选框只收布尔。创建时间和编辑时间拒绝写入。每个数据库最多 40 个属性，每个选择属性最多 100 个选项。属性名 1 到 80 个字。`value_json` 最长 8KB。
- 筛选和排序是 domain 里的纯函数，吃已经读出的行，不拼 SQL。SQL 只按 `user_id` 和 `database_id` 用参数绑定把未删除的行和 `page_properties` 读出来。读属性值时用子查询，不用把 1000 个 id 绑进 `IN`。D1 一条语句最多 100 个绑定参数。视图配置在边界解析。解析失败是 400。旧的 `{"columns":["a"]}` 在查询时当成空筛选、空排序。
- 迁移只新增 `worker/migrations/0005_databases.sql`。不改 0001 到 0004。给 `databases` 加可空的 `page_id` 和 `placement`。`placement` 只允许 `page`、`inline` 或 NULL。新建 `database_properties(user_id, id, database_id, type, name, config_json, sort_key)` 和 `page_properties(user_id, page_id, property_id, value_json)`。给未删除的行加索引 `(user_id, database_id, id)`。不给 `pages.database_id` 加外键，避免和页面删除打架。完整性由写入路径保证。
- 新建数据库时，同一个 `db.batch` 里写入 `databases` 行和唯一的 `database_views` 行。`type` 固定 `table`。`config_json` 初始是 `{"filters":[],"sorts":[]}`。P4 一个数据库只有这一个视图，接口不暴露第二个。`placement` 为 `page` 时，宿主页必须是当前用户的未删除页，而且还没有块、也没有别的数据库，否则 400。`placement` 为 `inline` 时，宿主页只要是当前用户的未删除页。别人的页是 404。
- 块类型在现有白名单上追加 `databaseBlock`。`content_json` 仍是 `{"props":{"databaseId"},"content":null}`。保存时这个 id 必须是当前用户的内联数据库，而且 `page_id` 就是这一页，否则 400。整页数据库不能被块引用。已经存过的同一个 id，宿主页还在时允许再保存。
- 页面树的 `listPageTree` 加上 `database_id IS NULL`。现有页面这一列都是空，列表结果不变。行不进侧栏，避免 1000 行把树撑满。直接 `GET /api/pages/{行id}` 仍然 200，编辑器照旧打开。`createPage` 和 `movePage` 的父页如果是数据库行，回 404，沿用「父页必须是自己的未删除页」。`movePage` 移动行本身时回 400，行留在宿主页下面。收藏和垃圾箱沿用现有页面接口。删行就是把这一页送进垃圾箱。恢复后它仍带着原来的 `database_id`。
- 彻底删除继续走 `pages.ts` 里的 `deleteWhere`。在删 `pages` 之前，同一个 batch 里删掉这些页的 `page_properties`，以及 `page_id` 落在这些页上的数据库、它的视图和属性。子查询把子孙行一起覆盖。对象删除的顺序不变。缺对象时仍不算失败。
- HTTP 跟现有错误体 `{ error: { code, message } }`。别人的数据库、行、属性、视图一律 404 `NOT_FOUND`，不用 403。
- `POST /api/databases` 正文 `{ pageId, placement }`。成功 201，返回 `{ id, pageId, placement }`。
- `GET /api/databases/{id}` 返回数据库、属性、这一个视图的筛选和排序。宿主页已在垃圾箱里则 404。
- `PUT /api/databases/{id}/view` 正文 `{ filters, sorts }`。整份替换这一个视图的配置。成功后 `GET` 读到同一份。
- `POST /api/databases/{id}/properties` 正文 `{ name, type, options? }`。`PATCH` 改名或改选项。删掉一个还在使用的选项时，同一 batch 里清掉引用它的单元格。`DELETE` 属性时，同一 batch 里删掉它的全部单元格。创建时间和编辑时间可以加列，不能写入值。
- `POST /api/databases/{id}/rows` 正文 `{ title }`。成功 201，返回这一页。它会占用一次新建，重复提交会得到第二行。这个接口不承诺幂等。`DELETE /api/databases/{id}/rows/{pageId}` 把该行送进垃圾箱。行不属于这个库时 404。
- `PUT /api/databases/{id}/rows/{pageId}/cells` 正文 `{ propertyId, value }`。`value` 为 null 时删掉该单元格。成功时同一语句里推进该行的 `updated_at` 和 `version`。类型不对、文件不是自己的 ready 文件、选项不存在，都是 400，旧值还在。
- `GET /api/databases/{id}/rows` 使用现有游标和 `pageSize` 1 到 50。先读出该库未删除的行，再用视图做筛选和排序，然后按游标切片。返回 `{ rows, nextCursor }`。每一行含 `id`、`title`、`createdAt`、`updatedAt` 和 `cells`。文件单元格带 `fileId` 和 `name`。文件后来被删了，则 `name` 为 null，单元格还在。
- `UserData` 增加 `queryDatabase(databaseId, query)`。上面的 GET 只调用它。`worker/src/test-main.ts` 的测试工作区在带 `databaseId` 查询时也只调用它，用来充当驾驶舱的读者。不带这个参数时，工作区的原有 JSON 形状不扩成全表，避免别的测试把 1000 行读进响应。这个路由仍只在 `test-main.ts`。生产包检查的禁词列表不动。
- 新测试放在 `test/databases.test.mjs`，沿用 `test/pages.test.mjs` 的 `unstable_dev("src/test-main.ts")` 和 `x-workbench-test-user`。断言打在 HTTP 状态、错误体、再次 GET、测试工作区读到的行。不断言内部函数被调用了几次。

验收：`npm test` 通过。用例数不少于 114。既有测试的标题和断言不改。13 种属性每种都写入再读回，重启 worker 后仍相同。非法值被拒，旧值还在。创建时间写入是 400。改一个普通单元格后，编辑时间变了，创建时间没变。两个 AND 条件只留下同时满足的行。两级排序在第一键相同时按第二键排，空值在最后，再以行 id 稳定。`PUT` 视图后重启，`GET` 仍是那份筛选和排序，行的顺序跟着变。驾驶舱这条：`GET /api/x-workbench-test-workspace?databaseId=` 读到的行 id、标题和单元格，与公开的行列表一致，并且吃进同一个视图的筛选。B 用 A 的数据库 id 做读取、建行、改单元格、改视图、删列，都是 404，A 的行还在。B 把 A 的文件 id 写进自己的文件属性是 400。`javascript:` URL 是 400。建 3 行之后，`GET /api/pages` 里没有这些行 id，直接打开行仍是 200。把宿主页彻底删除后，数据库、属性和行都没了。另一个用户的时钟清不掉这一份。`npm run build` 通过。`node scripts/check-licenses.mjs` 通过。生产包仍不含 `test-identity`、`x-workbench-test-user`、`usr_test_a`、`usr_test_b`、`x-workbench-test-workspace`、`test-main`。本步不装新的 npm 包，不改编辑器界面。

预计完成：10/24 12:40。09:30 第 4 步收束并合进 master，约 09:40 开 5.1，按 3 小时计。

## 步骤 5.2：表格、整页和内联数据库（分支 step5-ui，worktree /workspace/workbench-wt/step5-ui）

依赖：5.1 已 `--ff-only` 合进 `step5`，并且 5.1 的验收已经重跑过。从更新后的 `step5` 拉出。

内容：

- 不装新包。虚拟滚动用固定行高和窗口，不用 TanStack Table，也不用 TanStack Virtual。窗口大约 30 行，上下用垫片撑出总高度。滚动靠近已加载末尾时再请求下一游标。DOM 里的数据行保持有上界。行高取 36px，热区用 padding 补到桌面至少 40px、窄屏至少 44px。
- 资料列表上的「新建页面」仍是该视图唯一的 `.primary`。不在这里加「新建数据库」。整页数据库做在页面编辑器里。页面还没有块时，标题下有一个文字按钮「变成数据库」，不是实心主按钮。成功后这一页只显示表格，编辑器让开，已有块不会被删，只是这条路径在有块时不提供按钮，接口也会拒绝。表格视图里唯一的 `.primary` 是「新建」。内联表格出现在普通页面里，它的「新建」用文字按钮，避免一页里两个内联表各占一个实心主按钮。
- 斜杠菜单增加「数据库」。选中后先 `POST` 内联数据库，再插入 `databaseBlock`。上传文件的斜杠项保持原样。继续丢掉 BlockNote 自带的 file、image、audio、video，也继续 `filePanel={false}`。
- 表格复用 `.pages` 的密度。样式只加在 `shell.css`，使用已有 token。表头 12px muted，与列内容同一对齐。名称列是链到 `#/library/{行id}` 的链接。第一列在横向滚动时粘住，好让 560px 还能看见名称。容器自己横向滚动，页面本身不横着溢出。不改 `.library-sheet` 的 920px，不改六个主导航的文字。
- 单元格按类型编辑。文本、数字、URL、邮箱、电话、日期用带 label 的输入。复选框用原生 checkbox，选中态可以用 `--accent`。单选、多选、状态用原生 `dialog`，状态徽标旁边写「未开始」「进行中」或「完成」，不靠颜色区分。文件格从当前用户的资料库里选一个 ready 文件，不另做上传协议。创建时间和编辑时间只读。正在编辑的格子有 2px `--accent` 焦点环、偏移 3px。Esc 取消并回到触发的格子。
- 「筛选」打开一个 `dialog`，里面同时放 AND 条件和多级排序。排序用上移、下移文字按钮，不靠拖拽。保存后调用 `PUT` 视图，再按新配置重读。空状态是一句「还没有行」加上该视图允许的那一个新建动作。加载用「正在读取」。失败用 `role="alert"` 和「重试」链接。删行、删列沿用垃圾箱那种 `dialog`，两个按钮都是 ghost。超过本步显示上限时，用 `role="status"` 写「还有更多，这里先显示 2000 行」。`shortcut: 客户端最多累积 2000 行，再多就要改成只保留窗口附近的游标页。`
- 打开行进入现有编辑器。行页提供文字链接「返回表格」，链回宿主页。删掉内联块时，调用删除该数据库的已有页面删除路径，把行送进垃圾箱。不在产品代码里加快进测试开关。
- 新的浏览器测试放在 `test/database-table.test.mjs`，用现有的 `scripts/browser.mjs` 和 `scripts/local-worker.mjs`。浏览器页面不发送 `x-workbench-test-user`，所以界面测试走默认用户。跨用户仍由 5.1 的 HTTP 测试负责。

验收：`npm test` 通过，用例数不少于 5.1 结束时的数量，5.1 之前的断言仍不改。没有 `test.skip`、`test.only`、`it.only` 或 `console.log`。在整页数据库里加上文本、数字、单选、日期、复选框这几列，写入一格，刷新后还在。筛选和排序保存后刷新，菜单里的条件和行的顺序都还在。新建一行再打开，能看到这一页的编辑器，返回链接能回到表格。斜杠插入内联数据库，刷新后块还在，表里能新建一行。1000 行的测法写在下面，两项都要过。`npm run build` 通过。许可脚本通过，锁文件没有 GPL，也没有 `@blocknote/xl-`。`node scripts/check-design-md.mjs` 通过。本步不新增 token。若实现时发现必须新增，同一提交里改 `DESIGN.md` 和 `shell.css`，并在报告里逐条说明。

1000 行怎么量。测试用公开的建行接口造 1000 行，标题能看出序号。滚动容器一直滚到能看见最后几行。通过条件有两条，都打在浏览器里看得到的东西上。第一，滚动结束后 `[data-db-row]` 的个数不大于 40，同时容器上的 `data-row-count` 是 1000。这证明画出来的不是整表。第二，滚动过程用 `requestAnimationFrame` 取连续时间戳，最多允许单帧间隔 100ms。这个上限抓的是「把 1000 行一次排版卡住」，不是 60fps 证书。trunk 上没有这张表，所以不和 trunk 做比值。报告里写下最大帧间隔、采样帧数，以及当时机器在跑整份 `npm test`。数字的上限主要来自固定行高的窗口。如果 100ms 因为整份测试并行抢 CPU 而失败，先确认失败时 DOM 行数是不是已经超过 40。超过就是虚拟滚动没生效。没超过再把帧间隔的原始数字写进报告，不要改成更松的断言来混过。

预计完成：10/24 15:50。5.1 约 12:40 绿，重跑验收后约 12:50 开 5.2，按 3 小时计。

## 步骤 5.3：验收并合进 step5（分支 step5-accept，worktree /workspace/workbench-wt/step5-accept）

依赖：5.2 的验收已经在 `step5-ui` 上通过。从 `step5-ui` 拉出。验收里发现的修正只提交在这条分支。

内容：在这条 worktree 上独立重跑 `npm test`、`npm run build`、`node scripts/check-licenses.mjs`、`node scripts/check-design-md.mjs`，并检查 worker 生产包不含 `test-identity`、`x-workbench-test-user`、`usr_test_a`、`usr_test_b`、`x-workbench-test-workspace`、`test-main`、`x-workbench-test-now`。用 `scripts/screenshots.mjs` 补下面这些图，再由人看，报告里写每张实际看到的东西。1000 行那张用真实造出来的行，不在产品代码里加测试开关。

- 表格 1280：`table-1280.png`。整页数据库，名称列加上文本、数字、单选、日期、复选框。一个实心「新建」。
- 编辑单元格：`table-edit-1280.png`。一个格子处于编辑态，焦点环看得见。
- 筛选和排序：`table-filter-1280.png`。菜单打开，至少两个 AND 条件和两级排序。浮层是白底浅阴影。
- 1000 行滚过：`table-1000-1280.png`。画面里是靠后的行，不是开头几行。
- 页内内联数据库：`table-inline-1280.png`。同一页上能看见正文和里面的表。
- 深色：`table-dark.png`。`colorScheme: "dark"` 下的表格，字和底跟着 `dark-*`。
- 560px：`table-560.png`。侧栏是覆盖层，表不出屏，名称列还在，按钮仍能点到。
- 并排：`compare-table.png`。左为 `ref/notion-ref.png`，右为 1280 表格，做法同脚本里现有的 `compare-library.png`。

图拷到 `/workspace/workbench-plan/step5-shots/`。报告逐条列出相对 `DESIGN.md` 的偏离。预期没有新的偏离。复选框选中用重点色，算选中态，不算偏离。状态不用额外颜色。若粘住的名称列不得不盖住 1px 分隔线，写明原因。

安全自审写进 `/workspace/workbench-plan/step5-shots/SECURITY.md`，对着本步实际 diff，不写空话。至少核对这些项。B 不能读、不能建、不能改、不能删 A 的数据库和行，响应都是 404，正文不泄露 A 的标题和单元格。筛选值、排序方向、属性 id 都不进 SQL 拼接，查询只绑定 `user_id` 和 `database_id`。`javascript:` 和 `data:` 不能存进 URL 属性，界面也不把它当成链接打开。文件属性不能引用别人的文件，也不能引用未 ready 的文件。创建时间和编辑时间不能由客户端写入。空筛选不会被解析成「匹配全部」。旧的 `{"columns":["a"]}` 不会让查询 500。删列和清选项与单元格删除在同一个 batch。宿主页彻底删除后，数据库和行都不留。行不会出现在侧栏树里，也不会被移动接口抱到别人的页下。生产包没有测试身份入口。本步没有创建远程资源，也没有 deploy。锐边再写三条。没有一个不带 `user_id` 的查询入口。`placement` 为空的旧数据库行不会被当成当前用户的整页库。重复点击「新建」时，按钮会停到 201 回来，避免一次意图变成两行。这个 POST 本身不是幂等的。

然后把 `step5-accept` `--ff-only` 合进 `step5`。不合 master。不推远程。

验收：上面的命令都重新通过，用例数不少于 114，且不少于 5.2 结束时的数量。8 张图都在 `step5-shots/`，并排图的左侧能对上参考图。`SECURITY.md` 在。`step5` 的头是这次快进的结果。

预计完成：10/24 18:00。5.2 约 15:50 绿，约 16:00 开验收，按 2 小时计。

不做：看板、列表、画廊、日历、分组、嵌套 OR、冻结列、列拖拽、关联、汇总、公式、模板、历史、反向链接、导入导出、CSV、时间线、图表、表单。不把数据库行画到首页或六个主导航上。不引入 Queues、Durable Objects、Analytics Engine、新的 D1 绑定或 R2 绑定。不改 `compatibility_date`，不跑 `wrangler login`，不跑不带 `--dry-run` 的 deploy。不装 TanStack、zod 或第二套表格库。

风险：`listPageTree` 多了一个 `database_id IS NULL`。现有页这一列都是空，结果应不变。5.1 的第一轮 `npm test` 就是这个事实的证据。若有断言在比整份页面 JSON，停下来改接口，不要改旧断言。D1 的 `batch` 若写不进新表，建库、删列、彻底删除都要整批失败，不能只留下数据库没有视图。1000 次建行走公开接口，浏览器测试会变长。变长可以接受。不要为此加只在测试里存在的批量创建接口。帧间隔 100ms 可能被整份测试拖过。DOM 行数那条才是虚拟滚动是否生效的判定，帧间隔用来抓住整表排版。客户端 2000 行上限到不了验收用的 1000 行。再大的库会少显示，这是写明的限制。内联块保存和建库是两次请求。第一次成功、第二次失败时会留下没有块指向的库。5.2 在失败提示里说明「数据库已建，页面没保存」，并允许再试一次把块补上。不在 5.1 把块 diff 和建库硬并成一个新事务。

## 取舍

- 基础形状先于界面。行就是页面、属性一张表、视图配置一份 JSON、筛选排序一个纯函数，都在 5.1 定死。5.2 只消费这套 HTTP。这是 foundational thinking 和 sequence verifiable units。每条线结束都要 `npm test` 仍绿，才开下一条。
- 域模型用「行是页面」加上属性类型表，不用每种属性一张表，也不把单元格塞进块 JSON。创建时间和编辑时间只读页面上的时间，避免再存一份对不上的值。复选框没有第三态。这是 model the domain，也是 type system discipline。`database_id` 和 `page_id` 都仍是字符串，但只从 `parseRowId` 进来，查询函数不接收没解析过的外部 JSON。
- 两条候选里弃用了「按属性生成物理列」。列是用户运行时加的，迁移做不到。也弃用了把筛选下推成动态 SQL。操作符一多，拼接就会碰到绑定上限，而且旧测试要求 SQL 只留在两个文件里。纯函数加上按用户和数据库 id 绑定的读取，界面和驾驶舱走同一个 `queryDatabase`。这是 architect 和 api and interface design 的边界。错误体、游标、`pageSize` 和 404 跟页面接口相同。别人的资源不返回 403。
- 驾驶舱不在首页画行。`test/ui.test.mjs` 禁止那六个页面出现数字。驾驶舱的验收是接口测试。测试工作区带 `databaseId` 时调用 dal 的 `queryDatabase`，结果要和公开列表一致，并且带上视图筛选。这是 blast radius 里那条导航测试决定的。
- 测试看状态码、错误文案、再次读取、重启后的视图配置，以及驾驶舱入口读到的行。不看私有函数被调了几次。这是 test behavior not implementation。1000 行看的是页面上的行节点数和滚动时的帧间隔，不是「组件使用了某个虚拟化库」。这是 prove it works。帧间隔只解释成「有没有把 1000 行一次排版」。不把它写成相对 trunk 的加速比，因为 trunk 没有这张表。这是 explain the number。
- 删行、删宿主、30 天清理都走现有的页面删除。属性行和数据库行加在 `deleteWhere` 这一处，不加一条只给定时任务用的旁路。侧栏查询只排除 `database_id` 非空的行，不新做一套树。
- 筛选配置不是令牌，客户端不能选一个「匹配全部」的空操作符。空的 `placement` 不会被解释成整页数据库。查询函数没有一个省略用户 id 的默认实现。这是 sharp edges。安全自审的清单放在 5.3，对着 diff 填，不在计划里假装已经审过代码。这是 security review 要求的高置信度做法。本计划还没有 diff。
- id 用 `crypto.randomUUID()`。不改兼容日期，不加绑定，不部署。单元格 JSON 有 8KB 上限，读取用子查询而不是 1000 个绑定。这是 workers best practices。产品选择停在现有的 Workers 和 D1 上。筛选 1000 行用不到 Queues 或 Durable Objects。这是 cloudflare 和 wrangler 的范围。wrangler 仍是项目里的 3.114.17，迁移由现有的本地 `unstable_dev` 测试应用。
- 界面不另起一套视觉。frontend design 里「做一版新样子」的建议不采用，因为 `DESIGN.md` 已经规定了这个工作台。表格沿用页面表的密度、字号和分隔线。整页数据库才有一个实心「新建」。内联表退回文字按钮，因为宿主页可能已经有主按钮，一页也不能出现两个。无障碍按 accessibility 的最低要求落在原生输入、原生 checkbox、`dialog`、行标题链接、非拖拽的排序按钮、焦点归还和 44px 热区。不装命令面板或表格库。
- 能少写的都不写。不引入 zod，沿用 domain 里手写的边界解析。不引入 TanStack，固定行高的窗口就够 1000 行那条验收。不把属性值编进搜索。不做列的显示隐藏和列拖拽。建行 POST 不加幂等键，用按钮停用挡住双击。这是 ponytail。代价是客户端先累积到 2000 行，以及建库和插入块是两次请求。

未核对：没有跑 `npm test`、`wrangler` 和计划格式脚本。114 这个数和迁移号来自读文件和搜索，不是来自测试运行。`listPageTree` 加上条件后旧测试是否仍绿，要 5.1 第一次跑整份测试才知道。D1 是否对这次 `batch` 强制外键，也要那时才知道。本回合不能跑 shell，所以没有执行 `check-plan.mjs`。

> 2026-10-24 08:35 台北时间补记：第 4 步已于 08:30 合进 master（ecd13a8），比计划早约 1 小时，5.1 于 08:35 开工；各步预计时间顺延提前约 1 小时（5.1 约 11:40、5.2 约 14:50、5.3 约 17:00 台北时间），以实际验收为准。
