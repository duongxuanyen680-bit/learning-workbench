# 学习工作台 第 3 步分步计划：资料模块 P2 块编辑器（2026-10-23 16:40 台北时间写）

范围：只做资料模块 P2 块编辑器。基线是当前 `step3`（P1 页面树已在该分支，master 为 4ce78e6）。三条线各自一个 worktree，按顺序做。3.1 绿了才开 3.2，3.2 绿了才开 3.3。整步目标：10/23 23:30（台北时间）前验收完。

视觉基准：`/workspace/workbench-plan/ref/notion-ref.png`。沿用 `DESIGN.md`。正文白底、侧栏浅灰、淡分隔线、选中用 `--hover`、字用 `--text` / `--muted`、系统无衬线、只有主按钮和链接、焦点环用重点色。编辑器叠在现有页面大标题下面，不另做一套皮肤。

用户拍板：编辑器用 BlockNote 核心包（MPL-2.0），禁用 `@blocknote/xl-*`。上传、搜索、数据库不在本步。

注意：`worker/migrations/` 现有 `0001_init.sql`、`0002_user_accent.sql`、`0003_pages_tree.sql`。下一号是 **0004**。本步不加迁移。`blocks` 已有 `parent_block_id`、`sort_key`、`updated_at`、`version`、`type`、`content_json`，`position` 仍是 NOT NULL 且无默认值。`test/` 里现有 68 个 `node:test` 用例（`test(` 70 处，其中 2 处是正则 `.test`）。这个数是清点文件得到的，本计划没有跑 `npm test`。

## 步骤 3.1：块的读写接口（分支 step3-blocks，worktree /workspace/workbench-wt/step3-blocks）

依赖：无。从当前 `step3` 拉出。

内容：

- 数据形状先定死，写在 `packages/domain`。一块一行。`content_json` 存 `{"props":{...},"content":...}`。子块不塞进 JSON，用 `parent_block_id` 指向父块。顺序用已有的 `sortKeyBetween`，`position` 新写入固定为 `0`，只为满足 NOT NULL。块类型只允许：`paragraph`、`heading`、`bulletListItem`、`numberedListItem`、`checkListItem`、`toggleListItem`、`quote`、`codeBlock`、`table`、`divider`、`callout`、`mathBlock`。单块存储字节上限用现成的 `MAX_RECORD_JSON_BYTES`（32768），按最终 `content_json` 的 UTF-8 字节算。
- `UserData` 增加两件事。`listPageBlocks(pageId, query)` 按 `parent_block_id, sort_key, id` 游标分页，`pageSize` 仍是 1 到 50。`applyBlockDiff(pageId, diff)` 一次 `db.batch` 写完。已有的 `listBlocks` 保持原字段、原 `position` 排序，测试工作区那条「only-a」断言不用改。
- SQL 只写在已经允许 `.prepare(` 的 `packages/dal/src/index.ts`（`listBlocks` 旁边）。不新开含 `.prepare(` 的文件，这样 `test/boundaries.test.mjs` 的允许列表一字不改。
- HTTP 跟页面接口同一套错误体 `{ error: { code, message } }`。`GET /api/pages/:pageId/blocks` 返回 `{ blocks, nextCursor }`。`PUT /api/pages/:pageId/blocks` 的正文是 `{ upserts, deletes }`。upsert 带 `id`、`parentBlockId`、`sortKey`、`type`、`props`、`content`、`baseVersion`（新建为 `null`）。delete 带 `id`、`baseVersion`。成功返回被写过的块，`version` 加 1，时间用 ISO 字符串。路由放在 `worker/src/blocks.ts`，由 `handler.ts` 接上。`/api/pages/:id/blocks` 和现有的 `/api/pages/:id` 不冲突。
- 校验只在这个边界做。页必须是当前用户的未删除页，否则 404。块 id 不属于这一页、或属于另一个用户，都是 404。类型、id、`sortKey`、空 diff、父块缺失、父块成环，按现有习惯返回 400 或 409。`baseVersion` 对不上返回 409，正文不变。同一请求里父块可以和子块一起出现。一次最多 50 个操作。请求体上限 2000000 字节。超过单块 32KB 时，400，`code` 为 `VALIDATION_ERROR`，`message` 为 `Block is larger than 32KB`。
- 不要改 `worker/src/http.ts` 的 `readJson` / `readText`。那道 32KB 闸服务的是模块记录和页面接口。块 diff 用单独的读取函数。先在内存里对好版本和树，不合法就直接返回，不写库。然后再 `db.batch`。批内每条更新带 `AND version = ?`。批的最后用一条只在版本已经变了才会抛错的语句把整批滚回去（本地 D1 没有 `BEGIN`，零行更新本身不会让 batch 失败）。路由把这个滚回变成 409，响应里不出现 `D1_ERROR`。
- 新测试放在 `test/blocks.test.mjs`，沿用 `test/pages.test.mjs` 的 `unstable_dev("src/test-main.ts")` 和 `x-workbench-test-user`。断言打在 HTTP 状态、错误体和再次 GET 的结果上。不断言内部函数被调用了几次。

验收：`npm test` 通过。用例数不少于 68。既有测试的标题和断言不改。A 的三层嵌套（根、子、孙，含标题 level、待办勾选、表格单元格文本）PUT 后再 GET，树和内容一致。单块使 `content_json` 超过 32768 字节时返回上述 400，库里没有这半块。过期 `baseVersion` 返回 409，旧正文还在。同一 diff 里一条合法、一条过期时，合法的那条也不留下。B 对 A 的页 GET、PUT 都是 404。空 diff、第 51 个操作、非法类型是 400。`npm run build` 通过。`node scripts/check-licenses.mjs` 通过。生产包检查仍通过（本步不改 worker 入口）。本步不装 BlockNote。

预计完成：10/23 19:10。

## 步骤 3.2：页面上的编辑器（分支 step3-editor，worktree /workspace/workbench-wt/step3-editor）

依赖：3.1 已 `--ff-only` 合进 `step3`，并且 3.1 的验收已经重跑过。从更新后的 `step3` 拉出。

内容：

- 只装这四个包，版本钉死 `0.56.0`（事实表核对过的次版本，升级另开一步）。`@blocknote/core`、`@blocknote/react`、`@blocknote/ariakit`、`@blocknote/math-block`。装完先跑许可脚本。依赖树里出现 `@blocknote/xl-*`，或这四个包的许可不是 MPL-2.0 / MIT / Apache-2.0，就卸掉，不许改许可脚本来放行。`math-block` 若许可不合格，按文末「用户硬要求」改用 KaTeX 自写，不许退回纯文本。不装 `@blocknote/code-block`、不装 Mantine、不装 shadcn、不把 BlockNote 源码拷进仓库。界面用 Ariakit 这套，因为本仓库样式是 `shell.css` 的 token，没有 Tailwind。不引入 `@blocknote/core/fonts/inter.css`。
- schema 放在 `apps/web/src/editor.tsx`。用上面那份类型白名单。标题只留 1 到 3 级。去掉文件、图片、音频、视频块。`callout` 用 `createReactBlockSpec`，一块浅灰圆角（`--hover`、12px），文案用「提示」，不加新颜色、不加 emoji、不加左侧色条。`divider` 优先用 0.56 默认 schema 里已有的块。没有，就做一个只画 `1px solid var(--line)` 的块。公式用 `math-block` 的块和行内公式，斜杠项并进中文菜单。代码块是纯文本，字体用系统等宽。这是对 `DESIGN.md` 只列无衬线栈的偏离，最终报告要写明原因。
- 字典用 `@blocknote/core/locales` 的简体中文。公式文案若字典里没有，在我们自己的对象里补中文，不改 `node_modules`。Markdown 快捷输入保持库的默认。行内格式只留加粗、斜体、下划线、删除线、行内代码、链接。链接颜色用 `--accent`。不提供文字色和背景色。
- `@` 提及当前用户的页面。候选用 `materials.tsx` 里已经载入的 `loadAllPages()` 结果，在本地过滤。不新做搜索接口。选中后行内存该页 id。别人的页面不会出现，因为列表本身就是 `forUser` 的。
- 块拖拽用 BlockNote 侧栏手柄。另有不依赖拖拽的键盘路径（块菜单里的「上移」「下移」，或库本身已有的等价键盘操作）。手柄热区至少 44px。斜杠菜单和块菜单可 Esc 关闭，焦点回到编辑器，Tab 不会被困住。焦点环用 `DESIGN.md` 的 2px `--accent`、偏移 3px。
- 自动保存挂在 `PageDetail` 里，换掉「正文编辑稍后上线」。大标题输入框、占位「无标题」、面包屑、`takeTitleFocus` 保持原样。编辑器不在打开时抢焦点。打开后先按游标把块取完，取完才挂载编辑器。有一块解析不了，就显示 `role="alert"`，并且不保存。保存只在用户改过内容之后。防抖 800ms。相对上次成功保存的快照做按块 diff，只提交变化的块。删集只包含「这次完整载入过、现在编辑器里没有」的 id。飞着的请求按现有重点色保存那样串成一条链。响应里的新 `version` 写回本地。保存过程中用户又打了字，就用新版本号再送当前正文。
- 失败时编辑器里的字留着。断网或请求失败：`role="alert"`，文案「没能保存正文。这段还在页面上，恢复网络后再试。」超过 32KB：`role="alert"`，文案「这一块超过 32KB，没有写入。内容还在编辑器里。」409：先重新 GET。服务器内容和本地一致，就接上服务器版本并清掉脏标记。不一致，就提示「没能保存。这一页在别处被改过。你输入的还在。」不覆盖本地，也不清空编辑器。成功用一行 `role="status"` 的 muted「已保存」。页面上不加第二个实心主按钮。
- 样式写在 `shell.css`，覆盖在 Ariakit 样式之后。底 `--page`，字 `--text`，次级 `--muted`，选区 `--select`，菜单和浮层用 `--page`、12px 圆角，阴影用现成的 `0 18px 40px rgba(31, 31, 31, 0.05)`，深色用 `rgba(0, 0, 0, 0.18)`。选中的菜单项用 `--hover`。正文 15px / 400 / 行高 1.65。编辑器内三级标题只用 16px 和 15px，字重 600 或 700。不新增字号、颜色、圆角 token。不改 `.library-sheet` 的 920px，也不改标题在窄屏下现有的 30px。`scripts/screenshots.mjs` 里等待「正文编辑稍后上线」的那一句改成等待编辑器，否则截图脚本会挂住。
- 新的浏览器测试放在 `test/editor.test.mjs`，用现有的 `scripts/browser.mjs` 和 `scripts/local-worker.mjs`。断言看页面上的字、`role="alert"`，以及刷新后 GET 回来的块。

验收：`npm test` 通过，用例数不少于 3.1 结束时的数量，3.1 之前的断言仍不改。许可脚本通过，`package-lock.json` 没有 `@blocknote/xl-`。在页面里打一段字，刷新后正文相同。用列表或折叠做出三层嵌套，刷新后层级还在。打出超过 32KB 的一块，出现上面的中文提示，编辑器里的字还在，GET 没有这半块。浏览器离线后继续打字，出现断网提示，编辑器内容还在，恢复前 GET 仍是旧内容。打开有 51 块的页，空等两秒，块数仍是 51。快捷键表（每条都刷新后再看存储）：`# ` 一级标题，`## ` 二级标题，`- ` 无序列表，`1. ` 有序列表，`[] ` 待办，`> ` 引用，代码围栏得到 `codeBlock`，分割线快捷键或斜杠得到 `divider`，Mod-b 加粗仍在，`/` 打开的菜单里能看见中文「段落」，`@` 只能选到自己的页并且刷新后 page id 还在，键盘上移或下移后刷新顺序不变。`/` 的菜单项以 0.56 中文词典的实际标题为准，测试断言那个标题。`npm run build` 通过。生产 worker 包里仍没有 `test-identity` 这串禁词。`node scripts/check-design-md.mjs` 通过。本步若必须新增 token，同一提交里改 `DESIGN.md` 和 `shell.css`。

预计完成：10/23 22:20。

## 步骤 3.3：验收并合进 step3（分支 step3-accept，worktree /workspace/workbench-wt/step3-accept）

依赖：3.2 的验收已经在 `step3-editor` 上通过。从 `step3-editor` 拉出。验收里发现的修正只提交在这条分支。

内容：在这条 worktree 上独立重跑 `npm test`、`npm run build`、`node scripts/check-licenses.mjs`、`node scripts/check-design-md.mjs`，并检查 worker 生产包不含 `test-identity`、`x-workbench-test-user`、`usr_test_a`。用 `scripts/screenshots.mjs` 出图，再由人看这 5 张，报告里写每张实际看到的东西。

- 编辑器 1280：`materials-editor-1280.png`。大标题在，正文在，没有「正文编辑稍后上线」。
- 斜杠菜单：`materials-slash-1280.png`。菜单打开，中文项可见，浮层是白底浅阴影。
- 深色：`materials-editor-dark.png`。`colorScheme: "dark"`，字和底跟着 `dark-*` token。
- 560px：`materials-editor-560.png`。侧栏是覆盖层，编辑器和斜杠菜单不出屏，手柄还能点到。
- 并排：`compare-editor.png`。左为 `ref/notion-ref.png`，右为 1280 编辑器页，做法同脚本里现有的 `compare-library.png`。

图拷到 `/workspace/workbench-plan/step3-shots/`。报告逐条列出相对 `DESIGN.md` 的偏离。预期只有代码块的系统等宽字体。若没有别的偏离，就写没有。然后把 `step3-accept` `--ff-only` 合进 `step3`。不合 master。

验收：上面的命令都重新通过。5 张图都在 `step3-shots/`，并排图的左侧能对上参考图。`step3` 的头是这次快进的结果。

预计完成：10/23 23:30。

不做：文件上传和图片/文件/音视频块、全文搜索、数据库和属性、`/changes`、协同编辑、块的软删除、超过 500 块的懒加载、代码高亮、多栏、导出、评论。这些留在 P3 及以后。

风险：BlockNote 0.56 的默认块名若和白名单不一致，只改 domain 里那一处名单，并让 3.2 的往返测试跟着实际块名。两个标签同时写时，后到的整批应 409。3.1 的测试覆盖的是过期 `baseVersion`，不是真并行。`math-block` 的许可要等安装后才知道，不合格就退回纯文本公式。截图脚本现在死等「正文编辑稍后上线」，3.2 不改这一行的话，3.3 的出图会挂。

## 用户硬要求（10/23 18:46 加）：行内公式必须像 Notion 一样渲染
考研公式多，这条是 3.2 的必过项，取消「公式退回纯文本」的兜底。
- 行内公式：正文里能插入行内公式（斜杠菜单 + 快捷输入，如 `$$...$$` 或选中文字转公式），编辑时显示 LaTeX 源码、离开即渲染，点击可再编辑；公式块同样渲染。
- 若 `@blocknote/math-block` 许可不合格或不支持行内，改用 KaTeX（MIT）自写行内公式和公式块（createReactInlineContentSpec / createReactBlockSpec），允许装 katex。
- 验收：常见考研公式（分式、根号、积分、求和、上下标、矩阵、希腊字母、极限）逐个渲染截图；行内公式与文字同行对齐；刷新后公式往返无损；非法 LaTeX 显示错误提示不崩；深色模式可读。
- 可编辑（10/23 18:50 用户加，硬要求）：已渲染的行内公式和公式块，点击或键盘选中后回车即可改 LaTeX 源码；改完回车或点外面立即重新渲染并自动保存；可删除、可撤销/重做；光标能用方向键越过行内公式。验收要有「插入→渲染→再编辑→刷新后为新内容」的 Playwright 测试和截图。
