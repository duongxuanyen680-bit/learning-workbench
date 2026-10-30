第 7 步按多段计划来做。我先把规定的技能全文和仓库里的计划、设计、现有数据层读完，再写计划。技能已读完。接下来对照第 6 步计划和现有属性、迁移、公式相关代码，把第 7 步落在已有结构上。第 6 步计划里的迁移停在 0006。我去对现在的表、属性类型、删除路径和测试数量。第 7 步是资料模块的双向关联、汇总、公式子集和分栏。计划按现有属性表、单元格 JSON 和 BlockNote 核心的布局块来接，不新做一套存储，也不引入新包。

## 怎么读

一段是一条线。7.1 绿了才开 7.2。7.2 绿了才开 7.3。每段结束都要有自己的证据。测试绿只是其中一件。界面还要在浏览器里走通，性能按下面的上限核对。

执行时从 master 拉 `step7`，worktree 放在 `/workspace/workbench-wt/step7`。三条线是 `step7-data`、`step7-ui`、`step7-accept`，各自一个 worktree。只把它们 `--ff-only` 合进 `step7`。不合 master。不推远程。

操作者给出的 master 是 `f9d8023`，并说第 6 步和遗留修复已经合入。本回合不能跑 git，这个提交没有自行核对。

本仓库没有 `control-ui`，也没有 swarm 的十条云主机车道。活体验收沿用现在的 Playwright，入口是 `scripts/browser.mjs` 和 `scripts/local-worker.mjs`。这是照第 6 步的做法，不是把通用的多 PR 骨架原样套上来。操作者要的就是 7.1、7.2、7.3 这三段。

## 给谁用，以及维护的人拿到什么

写表的人可以在两个库之间互相关联，看计数、求和、平均、最小、最大和百分比，写一小段公式，并把正文分成两栏或三栏。第一次打开的人靠对话框里的白话和实时预览看懂，不靠读实现。

下一位维护者拿到的是同一张属性表、同一份 `config_json`、同一个纯函数求值器。界面和 Worker 都调它。公式文本不进 SQL。循环在保存时拒绝。就算库里已经有环，读行也返回错误格子，而不是把请求打崩。

## 已经定下来的选择

这些是产品行为，按下面实现。若要改，直接说要哪一种。

- 关联是多值，一格最多 100 个页。不做单值关联。
- 「在对方也显示」默认勾上。同一张库自己关联自己时，只建一个属性，反向指针指向自己。跨库才在对方库再建一列。
- 关掉双向时，对方那一列留下来，变成单向，已有的格子还在。删掉其中一列时，另一列的指针清掉，格子保留。
- 进垃圾箱和恢复不改 `value_json`。读的时候只露出未删除的目标行。彻底删除后，悬空 id 同样不露出来。取消关联才是一次写入，同一批里两边一起改。
- 公式是下面这一张闭集。不是 Notion Formula 2.0 全集。
- 分栏用已经装好的 `@blocknote/core` 0.56.0（MPL-2.0）里的 `layoutOnly` 和 `slotRef`。不装 `@blocknote/xl-multi-column`。栏数只有 2 或 3，等宽，窄屏改成上下排。没有拖拽调宽。

视觉继续遵守 `DESIGN.md` 和 `AGENTS.md`。不新增颜色、字号、圆角。每个视图仍然只有一个实心主按钮。错误用文字和 `role="alert"`，不用新的红色。`frontend-design` 里另起一套配色的做法不采用，因为这份简报已经规定了工作台的样子。

## 数据形状

属性类型在现有 13 种上增加 `relation`、`rollup`、`formula`。`database_properties.type` 的 CHECK 写死在 `worker/migrations/0005_databases.sql`。SQLite 不能改 CHECK。下一号迁移是 `worker/migrations/0008_relation_formula.sql`。目录里最后一份是 `0007_block_trash.sql`，所以是 0008。不改 0001 到 0007。

0008 先建新的 `database_properties`，CHECK 带上这三种。再把 `page_properties` 按同样的列抄到新表，外键指向新属性表。先丢掉子表，再丢掉旧属性表，然后改名，并建回原来的主键和 `database_properties_order` 索引。不新增边表。关联的值就是 `page_properties.value_json` 里的页 id 数组。汇总和公式没有格子，配置放在 `config_json`。

若这份 D1 拒绝 DROP，停在 7.1。不要把新类型塞进 `config_json`、列上仍写 `text`。那会让非法状态能存进去。

`config_json` 仍然带着 `options`。选择类以外都是空数组，这样旧的读取还认这一个键。另外只加一个对应块。

- 关联是 `{ "options": [], "relation": { "targetDatabaseId", "twoWay", "reversePropertyId" } }`。单向时 `reversePropertyId` 为 null。
- 汇总是 `{ "options": [], "rollup": { "relationPropertyId", "targetPropertyId", "fn" } }`。`fn` 只有 `count`、`sum`、`average`、`min`、`max`、`percent`。`count` 的 `targetPropertyId` 必须是 null。
- 公式是 `{ "options": [], "formula": { "source" } }`。`source` 里 `prop()` 存的是属性 id，不是名字。

对外的属性对象在现有 `id`、`name`、`type`、`options` 上增加三个可空字段 `relation`、`rollup`、`formula`。类型对不上的那个字段是 null。不把 `DatabaseProperty` 拆成大联合类型。现在各处都在构造 `{ type, options }`，「十三种属性」那条测试只看选项和格子。入口的 `parsePropertyCreate` 拒绝同一次带上两种配置。这是 `principle-type-system-discipline` 让步到边界解析，避免改写每一个调用点。

格子的公开形状：

- 关联是 `{ pageId, title }[]`。没有关联时是 `[]`，不是 null。
- 公式和汇总的正常结果是数字、字符串、布尔或 null。
- 算不出来是 `{ "error": "type" | "divide" | "cycle" | "missing" | "syntax" }`。读行仍是 200。语法错误在保存时就是 400，正常路径不会把 `syntax` 存进去。损坏的存量才在格子里返回 `syntax`。

`packages/domain/src/formula.ts` 是新文件。它放函数表、递归下降解析器、依赖图和汇总计算。`packages/dal/src/pages.ts` 只负责查出关联到的行，再把纯数据交给这个函数。SQL 仍只出现在 `packages/dal/src/index.ts` 和 `packages/dal/src/pages.ts`。`test/boundaries.test.mjs` 的允许列表一字不改。

依赖图的节点是公式属性和汇总属性。公式指向本库 `prop()` 里那些本身也是公式或汇总的属性。汇总指向它的目标属性，只要目标也是公式或汇总。普通文本、数字、日期是叶子，不进环。保存前给这张图涂色。有环就是 400，正文是现有的 `VALIDATION_ERROR`，message 用 `Cycle`，上一份配置还在。求值时同一张图先把环上的节点标成 `cycle`，不再递归。这是 `principle-model-the-domain`。环是图，不是在递归外面套一层 try。

图最多走 8 跳，并且只加载这些关联碰到的库。超过就当成环，400。这样一次配置写不会把整个账号的库都读进来。

## 公式语言

数字、双引号字符串、`true`、`false`。字符串只认 `\\` 和 `\"`。没有赋值、下标、成员访问、注释、三元运算符。条件只用 `if`。求值是纯函数，时钟由调用方传入。服务端用现在这套 `now()`，所以 `x-workbench-test-now` 能钉死 `now()`。不使用 `eval`、`Function` 或 `new Function`。

`prop("名字")` 在保存时解析。本库名字唯一就换成 id。找不到，或同名多于一个，都是 400，旧公式还在。读的时候再把 id 画成当前名字，给编辑框看。改名不会把公式改坏。属性删了以后，格子是 `missing`。`prop()` 只看本库。

上限是 1000 个码点、64 个语法节点、函数嵌套 8 层、单个字符串 500 个码点。超过都是 400。

日期函数接受 `YYYY-MM-DD`，也接受开头 10 位是这个形状的 ISO 字符串。因此 `prop()` 一个创建时间，拿到的仍是格子里的原字符串，日期函数自己取那一天。月份进位时，1 月 31 日加一个月落到 2 月的最后一天。2026 年是 2 月 28 日，2024 年是 2 月 29 日。

`round` 与 JavaScript 的 `Math.round` 相同。

空值传播。例外写在表里。类型不对返回 `type`。除以 0 返回 `divide`。这两种都不抛出。

### 函数

| 函数 | 参数 | 空值 | 类型不对 |
|---|---|---|---|
| `abs` | 1 个数字 | 空 | 不是数字 |
| `round` | 1 个数字 | 空 | 不是数字 |
| `min` | 至少 2 个数字 | 任一为空则空 | 有非数字 |
| `max` | 至少 2 个数字 | 任一为空则空 | 有非数字 |
| `mod` | 2 个数字 | 任一为空则空 | 非数字。除数是 0 则 `divide` |
| `if` | 条件、然后、否则 | 条件为空走否则。没走到的分支不求值，所以 `if(true, 1, 1/0)` 是 1 | 条件必须是布尔或空。数字不能当条件 |
| `and` | 至少 2 个布尔 | 遇到 `false` 就是 `false`。否则只要有空就是空。全真才是 `true` | 非布尔 |
| `or` | 至少 2 个布尔 | 遇到 `true` 就是 `true`。否则只要有空就是空。全假才是 `false` | 非布尔 |
| `not` | 1 个布尔 | 空 | 非布尔 |
| `empty` | 1 个值 | 返回 `true` | 从不。`empty(0)` 和 `empty(false)` 都是 `false`。`empty("")` 是 `true` |
| `concat` | 至少 1 个 | 空当成 `""`。数字和布尔画成 `1`、`true` 这种字 | 参数里若已是错误值，整个结果就是那个错误，不把它变成字 |
| `length` | 1 段文字 | 0 | 不是文字 |
| `slice` | 文字、开始、结束 | 文字为空则空 | 下标不是数字，或是负数。结束不含在内。按码点。超出的部分夹到末尾 |
| `contains` | 文字、子串 | 任一为空则 `false` | 不是文字 |
| `replace` | 原文、查找、替换 | 原文为空则空 | 不是文字。查找是空串则 `type`。只换第一处。查找是普通文字，不是正则 |
| `lower` | 1 段文字 | 空 | 不是文字 |
| `upper` | 1 段文字 | 空 | 不是文字 |
| `now` | 无 | 从不空 | 多写参数在解析时就是 400。结果是注入时钟的 UTC 日期 `YYYY-MM-DD` |
| `dateAdd` | 日期、数字、单位 | 日期或数字为空则空 | 单位只认 `day`、`month`、`year` |
| `dateBetween` | 日期、日期、单位 | 任一日期为空则空 | 单位不认则 `type`。结果是第二个减第一个的整数，可以是负数 |
| `formatDate` | 1 个日期 | 空 | 不是日期。输出 `YYYY-MM-DD` |
| `year` | 1 个日期 | 空 | 不是日期。结果是数字 |
| `month` | 1 个日期 | 空 | 不是日期。1 到 12 |
| `day` | 1 个日期 | 空 | 不是日期。1 到 31 |
| `prop` | 1 个名字 | 格子空则空。复选框 `false` 和数字 0 都不是空 | 见下方 |

`prop()` 的结果按原属性来。文本、网址、邮箱、电话是文字。数字是数字。复选框是布尔。日期是 `YYYY-MM-DD`。创建时间和编辑时间是格子里的原 ISO 字符串。单选和状态是选项名。多选用顿号把选项名接起来。文件是文件名，文件没了就是空。关联是未删除目标的标题，顿号相接。公式和汇总就是它们的值。对方已经是错误时，这里也是同一个错误。

单测要覆盖上表每一个函数，外加每个运算符各一次。运算符不是函数，但也要有断言。`+`、`-`、`*`、`/` 只接受数字，空值传播，除以 0 是 `divide`。文字相加是 `type`，要接文字用 `concat`。`==` 和 `!=` 要求两边类型相同。空等于空，是 `true`。空等于 0，是 `false`。类型不同是 `type`，不是 `false`。`>`、`>=`、`<`、`<=` 只比较数字和数字、文字和文字、日期和日期。有一边为空则结果是 `false`。`&&`、`||`、`!` 与 `and`、`or`、`not` 相同，`&&` 和 `||` 是二元。一元负号只接受数字，空仍是空。

### 汇总

| 计算 | 结果 | 没有关联行 | 值 |
|---|---|---|---|
| `count` | 未删除的关联页个数 | 0 | 不看目标属性 |
| `sum` | 数字之和 | 0 | 跳过空值。目标在保存时必须是数字，否则 400 |
| `average` | 平均值 | null | 跳过空值。全空也是 null，不是 0 |
| `min` | 最小数字，或最早的日期 | null | 由目标属性决定是数字还是日期，不能混 |
| `max` | 最大数字，或最晚的日期 | null | 同上 |
| `percent` | 0 到 100 的整数，四舍五入 | null | 目标是复选框时，用勾上的个数除以关联页数。其它类型用非空个数除以关联页数。没有关联行是 null，不是 0 |

汇总结果里如果读到公式错误，这一格就是那个错误。筛选沿用现有操作符。关联只有 `is_empty` 和 `is_not_empty`。公式和汇总可以 `is_empty`、`is_not_empty`，两边都是数字时可以 `eq`、`gt`、`lt`，两边都是文字时可以 `equals`、`contains`。对不上的比较就是不匹配，不是 500。排序把错误和空值放在最后。分组、封面、日期属性仍然只能是单选或状态、文件、日期。指到公式上是 400。

## 接口

现有路由不变。错误仍是 `{ error: { code, message } }`。校验失败是 400 `VALIDATION_ERROR`。别人的库、别人的行、不存在的目标库是 404 `NOT_FOUND`，正文不带标题。不新开 422。

`POST /api/databases/{id}/properties` 在现有 `name`、`type`、`options` 上增加可选的 `relation`、`rollup`、`formula`。旧的 13 种请求体一个字段都不用加。响应多出的三个字段对旧测试是多余的，旧测试没有对整份属性做 `deepEqual`。

`PATCH` 仍能改名字。只改名字时，必须原样保留公式、汇总、关联配置。现在的 `configJson` 只会写出选项。若直接复用，改个名字就会把公式擦掉。这是 `principle-fix-root-causes` 要改的第一处。类型不能改。关联可以改 `twoWay`。汇总可以改目标和 `fn`。公式可以改 `source`。

`PUT` 格子对公式和汇总是 400，因为 `writable` 为 false，和创建时间一样。关联的值是页 id 数组或 null。null 清空。重复 id 去掉，顺序保留。超过 100 是 400，两边都不改。id 必须是目标库里、这个用户的、未删除的行。

双向写入在同一个 `db.batch` 里更新两边。同一份列表再提交一次，结果不变。对方那一格不在这次响应里。测试用第二次 GET 看对方。响应形状仍是现在这一行，避免旧的单元格断言破掉。

新的 `GET /api/databases` 返回 `{ databases: [{ id, pageId, title }], nextCursor }`。只含宿主页还活着的库。沿用 50 条的页大小。这是给关联目标下拉用的。不改驾驶舱已经在用的 `listDatabases`。那个函数只返回 `{ id }`，SQL 也不同。现有「未实现的计划路径」没有这条 GET。

`encodeCell` 在落到文件分支之前处理关联。否则关联数组会被当成文件 id。`propertyRows` 用 `isPropertyType` 认类型，不要再手写一份 13 种清单，否则新类型会被静默丢掉。不认识的未来类型仍然跳过，读库不 500。

关联到的行按 id 查询，每批最多 80 个绑定参数。D1 一条语句的上限是 100。先收集这一库已加载行上的全部关联 id，再算汇总和公式，然后才筛选和分页。这和现在 `loadRows` 先读全表再在内存里筛选是同一条路。不在这一步改成分页下推。

## 步骤 7.1 数据层（分支 step7-data）

依赖无。从刚拉出的 `step7` 拉出。

改这些地方。

- `worker/migrations/0008_relation_formula.sql` 重建上面两张表。
- `packages/domain/src/formula.ts` 放解析、函数表、`evaluateFormula`、依赖图、汇总计算。
- `packages/domain/src/databases.ts` 扩展类型、`PROPERTY_RULES`、`parsePropertyCreate`、`parsePropertyPatch`、`encodeCell`、筛选和排序。`propertyWritable` 对公式和汇总返回 false。
- `packages/domain/src/index.ts` 导出新函数和新类型，并在 `UserData` 上增加可见库列表。
- `packages/dal/src/pages.ts` 的 `propertyRows`、`createDatabaseProperty`、`updateDatabaseProperty`、`deleteDatabaseProperty`、`setDatabaseCell`、`queryDatabase` 走新配置和两边一起写。可见库列表用新函数，不改 `listDatabases`。
- `packages/dal/src/index.ts` 把新函数接到 `forUser`。
- `worker/src/databases.ts` 增加精确的 `GET /api/databases`。属性创建仍走 `parsePropertyCreate`。
- `apps/web/src/api.ts` 的 `parseProperty` 和 `parseCellValue` 认得新字段、关联数组和错误对象。
- `apps/web/src/database-table.tsx` 的 `TYPE_LABEL` 补三行中文，否则 `Record<PropertyType, string>` 过不了类型检查。新建下拉仍只有原来的 13 种。`cellText` 能画出标题、数字和错误码对应的短句。公式和汇总格子不可编辑。
- `apps/web/src/database-views.tsx` 的 `fileOf` 遇到错误对象不要当成文件。看板、列表、画廊、日历若画出这种格子，走同一份 `cellText`。

`packages/domain/src/blocks.ts` 这一段不动。分栏类型和编辑器一起在 7.2 加，避免库先接受一种编辑器还不认识的块。

新测试加在 `test/formula.test.mjs` 和 `test/databases.test.mjs`。沿用 `unstable_dev` 和 `x-workbench-test-user`。不断言内部函数被调用了几次。不改旧标题和旧断言。公式期望值按上表手算，不从一次运行里抄结果。

公式文件要断言每一个函数的正常值、空值和类型错误。另加这些行为。`if(true, 1, 1/0)` 的格子是 1。`now()` 在测试时钟下是那一天的 UTC 日期。保存语法错误是 400，旧公式还在，下一次 GET 是 200，正文没有 `stack`，也没有 `D1_ERROR`。公式正文含 `DROP` 或 `constructor` 时，保存后的 GET 仍是 200，行还在。两个公式互相 `prop()`，把环连上的那一次 PATCH 是 400，message 是 `Cycle`，两份旧公式都还在。两个库的汇总经关联互相指向，连上环的那一次也是 400，下一次 GET 是 200。200 行、每行公式是 `prop("数字")+1`，GET 是 200，第一行和最后一行的值是对的。

关联文件要断言这些行为。双向勾上后，两边 GET 都能看到对方的 `pageId` 和标题。从一边去掉对方，两边 GET 都变成 `[]`。同一份列表再 PUT 一次，仍然只有这一条。单向时对方库的属性条数不变。把一边送进垃圾箱，另一边 GET 不再出现它。恢复后再次出现，标题还在。彻底删除后不再出现，请求仍是 200。别人用这个库的 id 去 GET、POST 属性、PUT 格子，都是 404，正文没有这边的标题。把别人的页 id 写进关联是 400，原来的格子还在。同一张库的双向关联只多一个属性。对方库已经有 40 个属性时，双向创建是 400，两边都不新增。`count`、`sum`、`average`、`min`、`max`、`percent` 各有一条对得上的手算结果。没有关联行时，`percent` 和 `average` 是 null，`sum` 和 `count` 是 0。

验收。测试单独通过不算这一段做完。还要看到下面的活体结果和性能上限。

`npm test` 全过。用例数不少于 197，也不少于这一段开始前的数量。搜索 `test(` 时结果在 200 条处被截断，所以现在已经多于 200。没有 `test.skip`、`test.only`、`it.only`。产品代码和测试不新增 `console.log`。`scripts/check-design-md.mjs` 自己的那一行日志不算。`npm run build` 通过。Worker 的 build 就是 `wrangler deploy --dry-run`。`node scripts/check-licenses.mjs` 通过。锁文件没有 GPL，也没有 `@blocknote/xl-`。`node scripts/check-design-md.mjs` 通过。这一段不装包，不加 token。

性能。先测一个只有数字列的库，GET 200 行。再测带 `prop("数字")+1` 的 200 行。两边都要返回 200。公式这一边超过 2 秒就失败。2 秒是猜测的上限，不是量过的数。第一次跑把两个时间写进测试输出。若纯数字那一边已经超过 1 秒，同一提交里把上限改成纯数字耗时再加 1 秒，并在报告里写实测数字。不拿没有公式的 master 和有公式的这一边算一个倍率当成绩。

这一段不做界面上的选择器、公式编辑框和分栏。不做预览用的新 POST。不改视图的 PUT 形状。只带 `filters` 和 `sorts` 的响应仍然只有这两项。

## 步骤 7.2 界面（分支 step7-ui）

依赖是 7.1 已 `--ff-only` 合进 `step7`，并且 7.1 的验收重跑过。从更新后的 `step7` 拉出。

人在「新列」里选类型，就能填完这一列需要的东西。关联要选目标库，并看到「在对方也显示」。汇总要选一个本库的关联列、对方的一个属性，以及计算方式。公式要能点函数、看到一句说明、马上看见这一行的结果。写错时对话框说明错在哪，不把坏公式存进去。分栏从斜杠菜单插入，两栏里都能打字，刷新还在。

沿用 `apps/web/src/database-table.tsx` 里的 `ColumnDialog` 和 `Modal`。不新建向导，不加第二个实心按钮。对话框里的「添加」「保存」「取消」继续用 ghost。整页唯一的 `.primary` 仍是「新建」。

关联。类型叫「关联」。目标库是一个 `<select>`，选项来自 `GET /api/databases`。包括当前库，这样可以自己关联自己。超过 50 个库时，下拉下面写「还有更多，这里先显示 50 个」。这是已知限度。复选框用现成的格子复选框样式，标签是「在对方也显示」，默认勾上。说明一句「勾上后，对方那一行也会连回来。」格子是按钮，显示对方标题，空的时候显示「选择要关联的行」。点开是 `dialog`，里面是目标行的复选框，数据用现成的行列表。保存发出 id 数组。热区至少 40px，窄屏至少 44px。不用手填页 id。

汇总。类型叫「汇总」。三个下拉分别是关联列、目标属性和计算方式。计算方式的文字是「计数」「求和」「平均」「最小」「最大」「百分比」。计数时不选目标属性。格子只读，数字用 `tabular-nums`。空的平均和百分比留白，不显示 0。

公式。列菜单对这三种类型增加「编辑」，仍用现成的 `AnchorMenu`。编辑框是带标签「公式」的 textarea。旁边按算术、逻辑、文本、日期分组，每组一行 12px 的 `--muted` 说明。函数是按钮，点一下把 `abs()` 这类文本插进光标处。本库属性也是按钮，插入 `prop("当前名字")`。预览用 `aria-live="polite"`，标签是「结果」。预览调用和 Worker 相同的 `evaluateFormula`，取当前已加载的第一行。没有行时按空行预览，结果位置写「空」。错误映射是固定的短句。「类型不对」「不能除以 0」「循环引用」「找不到这个属性」「公式写错了」。保存失败时 `role="alert"`，输入 `aria-invalid="true"`，库里的旧公式不变。预览的 `now()` 用浏览器时钟，存下去的值用服务器时钟。对话框里写明「预览用的是这台电脑的今天」。不为此加新接口。

分栏。在 `packages/domain/src/blocks.ts` 的 `BLOCK_TYPES` 增加 `columnList` 和 `column`。`planBlockDiff` 检查每一份分栏有 2 或 3 个 `column` 子块，`column` 不能出现在根上，栏里不能再放分栏。不对就 400，已保存的块不动。`apps/web/src/editor.tsx` 用 `createReactBlockSpec` 做这两个布局块。`columnList` 的 `layoutOnly` 为 true，子块只允许 `column`，最少 2 个。`column` 的 `placeable` 是 `namedOnly`。外框用 flex，间距 16，560px 以下改为纵向。斜杠菜单增加「分栏」，插入两栏，每栏一段空段落。按钮是「加一栏」和「去掉这一栏」。已经三栏时「加一栏」禁用。只剩两栏时不显示去掉。键入和按钮都要 `stopPropagation`，避免编辑器把按键吃掉。`block-menu.tsx` 对这两种块不提供颜色和转换，跟 `databaseBlock` 一样。等宽，没有拖拽调宽。这是已知限度。

焦点环仍是 2px `--accent`、偏移 3px。不用颜色单独表示错误。图标继续 `aria-hidden`。不新增 token。若实现时发现必须新增，同一提交里改 `DESIGN.md` 和 `shell.css`，并在报告里逐条说明。

浏览器测试放在新的 `test/database-formula.test.mjs`，另有分栏用例放在 `test/editor.test.mjs` 或同一个新文件。用键盘完成，不只有鼠标路径。

验收。测试单独通过不算这一段做完。

`npm test` 全过，用例数不少于 197，且不少于 7.1 结束时的数量。旧断言不改。没有跳过和 `only`，没有新的 `console.log`。键盘能建一条双向关联，两边的表格都能看见对方标题。取消一边后，两边都空。关掉「在对方也显示」再创建，对方库不出现新列。汇总选「求和」后，格子是手算的和，刷新还在。公式里点一个函数，预览出现数字。写下 `1/0`，出现「不能除以 0」，保存按钮留下的仍是上一份公式。刷新后格子和预览一致。斜杠插入分栏，两栏各打一段字，刷新后两段都在，GET 的块有对应的 `parentBlockId`。加到第三栏后「加一栏」不可用。1280 下两栏左右并排。560 下两栏的盒子上下排列，按钮仍能点到。打开这些对话框的页面上，`.primary` 不多出一颗。`npm run build`、许可脚本、`node scripts/check-design-md.mjs` 都通过。

性能沿用 7.1 的那一条。这一段不放宽 2 秒上限。分栏不另测一套数字。打开一页带分栏的文档，编辑器能打字，这个交互本身就是这一段的活体检查。

这一段不做栏宽拖拽、四栏、栏内再分栏、公式的单独预览接口、人员或按钮属性。

## 步骤 7.3 验收（分支 step7-accept）

依赖是 7.2 的验收已经在 `step7-ui` 上通过。从 `step7-ui` 拉出。验收里发现的修正只提交在这条分支。

在这条 worktree 上独立重跑 `npm test`、`npm run build`、`node scripts/check-licenses.mjs`、`node scripts/check-design-md.mjs`。再检查 worker 生产包不含 `test-identity`、`x-workbench-test-user`、`usr_test_a`、`usr_test_b`、`x-workbench-test-workspace`、`test-main`、`x-workbench-test-now`。用 `scripts/screenshots.mjs` 造数并截图。造数走公开接口。不在产品代码里加测试开关。并排图沿用 `compare-table.png` 的做法。左是 `/workspace/workbench-plan/ref/notion-ref.png`，右是该屏的 1280 图，两张图高 800，间距 12，白底。图先落在仓库的 `qa/`，再拷到 `/workspace/workbench-plan/step7-shots/`。不要改脚本末尾已经拷到 `step4-shots` 的那一份清单，也不要改写 `step6-shots` 的拷贝清单。

截图：

- `relation-1280.png`。能看见关联列里的对方标题，以及汇总列里的数字。整页只有一个实心「新建」。
- `relation-dark.png`。字和底跟着 `dark-*`。
- `relation-560.png`。侧栏是覆盖层，表格不把页面撑出屏幕，关联按钮仍能点到。
- `compare-relation.png`。左参考图，右 1280。
- `formula-1280.png`。公式对话框开着，能看见函数列表、一句说明、预览。
- `formula-dark.png`。
- `formula-560.png`。对话框里的控件仍能点到。
- `compare-formula.png`。
- `columns-1280.png`。两栏或三栏并排，栏里有字。
- `columns-dark.png`。
- `columns-560.png`。栏改成上下排。
- `compare-columns.png`。

安全自审写进 `/workspace/workbench-plan/step7-shots/SECURITY.md`。对着这一步的实际 diff 写，不写空话，也不把这份计划当成已经审过。按四档归类。要改、可考虑、记下、驳回。执行时如果能开一个只读的第二意见，就开。开不了就由验收线自己填，并写明只有一条线看过。至少核对这些项。

- 别人对这边的库做 GET、POST 属性、PUT 关联，包括双向和公式正文，都是 404，正文不泄露标题、公式和行。
- 关联 id、公式文本、汇总函数名都不进 SQL 拼接。公式里写 `DROP` 或 `constructor`，读行仍是 200。
- 不存在 `eval`、`Function`、`new Function`。
- 除以 0、类型错误、循环引用都不会让下一次请求失败，响应里没有 `stack`。
- 垃圾箱里的标题不会出现在另一边仍可见的关联格子里。恢复后标题回来。
- 目标库必须属于这个用户。40 个属性已满时，双向创建不会只写成一边。
- 关掉双向或删除一边，不会把另一边的格子清掉。
- 分栏块的 props 里没有网址。封面和文件块仍不使用格子里的原始字符串当 `src`。
- 生产包没有测试身份入口。本步没有创建远程资源，也没有不带 `--dry-run` 的 deploy。

锐边再写四条。忘记这不是单值关联的人，会在一格里放进多行，上限 100。预览的「今天」和服务器的「今天」可能不是同一天。直接查库能看见垃圾箱页面的 id，GET 看不见。两个请求同时改同一条双向关联时，后写入的那份列表获胜，和现在的单元格一样。

然后把 `step7-accept` `--ff-only` 合进 `step7`。不合 master。不推远程。

验收。上面的命令都重新通过。用例数不少于 197，且不少于 7.2 结束时的数量。12 张图都在 `step7-shots/`。并排图的左侧能对上参考图。`SECURITY.md` 在。`step7` 的头是这次快进的结果。报告逐条列出相对 `DESIGN.md` 的偏离。预期没有新的偏离。对话框继续用 ghost。关联标题用现成徽标。错误用 `--text` 或 `--muted` 加上文字。这些都不算偏离。

性能再跑一次 7.1 的 200 行比较。上限仍是当时写下的那个秒数。结果写进报告。不在验收里改产品代码来追这个数字，除非它真的失败。失败才回到对应的那一段修。

## 这一整步不做

不做 Notion Formula 2.0 的其余函数，包括 `let`、`filter`、`map`、正则和按条件格式化。不做单值关联，不做中位数、范围、去重和「显示原文」。不把百分比拆成三个函数。不做四栏、嵌套分栏和拖拽调宽。不做第二套命名视图、子分组、时间线、图表、模板、历史、反向链接、导入导出。不把 `pages.cover` 做成上传。不改 `MAX_PAGE_SIZE`。不把数据库行画进侧栏。不装任何 npm 包，包括公式库、zod，以及 `@blocknote/xl-*`。不引入 Queues、Durable Objects、Analytics Engine、新的 D1 或 R2 绑定。不改 `compatibility_date`。不开启 Workers Logs。现在的 `wrangler.jsonc` 没有 `observability`。不跑 `wrangler login`，不跑不带 `--dry-run` 的 deploy。

## 取舍

- 环用一张依赖图，函数用一张表。这是 `principle-model-the-domain`。没有把公式塞进 `eval`，也没有在 `databases.ts` 里再加一长串 `if`。`databases.ts` 已经超过一千行，解析器单独一个文件，避免继续堆进同一处。
- 先定类型、迁移和求值，再做对话框。这是 `principle-foundational-thinking`。7.2 不开工，直到 7.1 的测试和那次 200 行读取都有结果。
- 外部 JSON 在路由入口解析。公式的结果是值或错误码，不是抛出的异常。这是 `principle-type-system-discipline`。属性对象仍是一个带三个可空字段的形状，因为拆成联合类型会改到每一个构造点，而入口已经拒绝了互相矛盾的配置。
- 测试看的是 GET 格子、400、垃圾箱前后两边的标题、刷新后的字。这是 `principle-test-behavior-not-implementation`。不断言 SQL 文本，也不断言某个内部函数被调用了几次。
- 读关联时滤掉已删除的页，而不是在进垃圾箱时把 id 删掉再另存一份。这是 `principle-fix-root-causes`。恢复要能把同一条关联带回来。另存一份会和格子里的数组各说各话。真正要两边一起改的，只有用户取消关联的那一次写入。
- 改名会擦掉公式，是因为 `updateDatabaseProperty` 最后调用只写选项的 `configJson`。修在这一处，不在界面上禁止改名。`encodeCell` 末尾把剩下的值当成文件。新类型必须写在那一行之前。`propertyRows` 里手写的类型清单会把新列丢掉。改成用 `isPropertyType`。
- 旧的「十三种属性」对格子做了整份 `deepEqual`。新字段只出现在新类型上，不能往那 13 个格子里塞东西。视图 PUT 在只带筛选和排序时，响应体不能多字段。`boundaries.test.mjs` 的 SQL 允许列表不能扩大。这是 `blast-radius` 里这一步安全所依赖的事实。本计划没有跑测试。这些要在 7.1 第一次 `npm test` 里证明。证明之前算未证实。
- 界面不另起视觉。`frontend-design` 的新配色不采用。`DESIGN.md` 已经规定了token，技能自己也说简报优先。`accessibility` 落在原生 `select`、复选框、textarea、按钮、`dialog`、标签、`aria-invalid`、`aria-live`、40 和 44 的热区，以及错误不单靠颜色。
- 公式不进 SQL，关联只能选到自己的库。这是 `security-review` 和 `sharp-edges`。默认勾上双向，是因为不勾才会悄悄变成单向。百分比在没有关联行时留空，是因为显示 0 会让人以为已经算过。除以 0 是错误格子，不是 `Infinity`。
- `workers-best-practices` 要求这一步不要加绑定、不要改兼容日期、不要在模块顶层记用户数据。关联 id 分批查询，是因为一条语句的绑定参数上限是 100。求值留在请求里面做完，不用 `waitUntil`。现有 Worker 没开日志。这一步不去开，避免把配置改动混进功能。
- `differential-review` 和 `interrogate` 用在 7.3，对着 diff 写 `SECURITY.md`。本计划没有 diff，所以四档现在是空的。不在这里假装审过。
- 多阶段剧本里的原型、子代理和 `check-plan.mjs` 这一回合不做。原因是不能跑命令，也不能改文件。行为已经由操作者和上面的表定死，没有留给实验的分叉。

## 未核对

没有跑 `npm test`、`git rev-parse`、`wrangler`、`node scripts/check-design-md.mjs` 和 `check-plan.mjs`。用例数只知道搜索在 200 条处截断，因此多于 200，精确条数没点清。`f9d8023` 是操作者给出的。0008 能不能在这份 D1 上丢掉并重建这两张表，要 7.1 第一次跑迁移测试才知道。2 秒是猜测的上限。双向关联在两个并发 PUT 下谁后写谁获胜，这一步不另做合并。BlockNote 0.56 的 `layoutOnly` 能画出分栏，依据是已安装包里的类型声明 `node_modules/@blocknote/core/types/src/schema/blocks/types.d.ts` 和 `node_modules/@blocknote/react/types/src/schema/ReactBlockSpec.d.ts`。真正插入并刷新，要 7.2 的浏览器测试才算数。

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
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/interrogate/SKILL.md`
- `/home/box/.grok/skills/frontend-design/SKILL.md`
- `/home/box/.grok/skills/accessibility/SKILL.md`
- `/home/box/.grok/skills/api-and-interface-design/SKILL.md`
- `/home/box/.grok/skills/security-review/SKILL.md`
- `/home/box/.grok/skills/differential-review/SKILL.md`
- `/home/box/.grok/skills/sharp-edges/SKILL.md`
- `/home/box/.grok/skills/workers-best-practices/SKILL.md`

另外读过剧本 `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/poteto-mode/playbooks/multi-phase-plan.md`。它不是 SKILL.md。通用骨架没有原样抄进正文，因为操作者指定了与第 6 步相同的三段结构。
