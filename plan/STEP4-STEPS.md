# 学习工作台 第 4 步分步计划：资料模块 P3 文件上传与搜索（2026-10-24 00:35 台北时间写）

范围：只做资料模块 P3 文件上传与搜索。基线是当前 `step4`（P1 页面树和 P2 块编辑器已在该分支，master 为 a342984）。三条线各自一个 worktree，按顺序做。4.1 绿了才开 4.2，4.2 绿了才开 4.3。整步目标：10/24 13:00（台北时间）前验收完。

视觉基准：`/workspace/workbench-plan/ref/notion-ref.png`。沿用 `DESIGN.md` 和 `AGENTS.md`。正文白底、侧栏浅灰、淡分隔线、选中用 `--hover`、字用 `--text` / `--muted`、系统无衬线、每个视图只有一个实心主按钮、焦点环 2px `--accent` 偏移 3px。文件表复用现有 `.pages` 和 `.library-sheet`（920px 不动）。不新增颜色、字号、圆角 token。进度条的槽用 `--hover`、填充用 `--text`，不用重点色。

用户拍板（沿用 2026-10-23，本步不再改）：上传只做本地模拟，单文件 100MB，每人 5GB。允许 PDF、图片（png / jpeg / webp / gif）、Office（docx / pptx / xlsx）、Markdown / txt。不含 mp3、mp4。Office 只下载不预览。垃圾箱满 30 天彻底删除时，文件行和对象一起删。不做数据库（P4），不做 PDF 全文抽取，不做音视频块。

R2：只加 wrangler 本地 binding，让现有的 `unstable_dev` / miniflare 在本机模拟。不跑 `wrangler r2 bucket create`，不跑 `wrangler login`，不跑不带 `--dry-run` 的 deploy，不写 `account_id`，不设 `remote` 或 `preview_bucket_name`，不注册、不花钱。`compatibility_date` 保持 `2025-07-18`，wrangler 保持 `3.114.17`。

注意：`worker/migrations/` 现有 `0001_init.sql`、`0002_user_accent.sql`、`0003_pages_tree.sql`。下一号是 **0004**。`files` 表在 0001 已有，0003 已加可空的 `name`、`page_id`、`created_at`。`worker/wrangler.jsonc` 现在只有 `DB` 和 `ASSETS`，没有 R2。`test/` 里 `^\s*test\(` 共 98 处。这个数是清点文件得到的，本计划没有跑 `npm test`（本回合不能跑 shell）。

旧断言里有三处会挡住直白做法，本步按下面处理，其余断言一字不改。

- `test/blocks.test.mjs` 把 `type: "image"` 锁成 400 `Invalid block type`。新块类型因此叫 `imageBlock`、`fileBlock`、`pdfBlock`，不占用 `image`。
- `test/ui.test.mjs` 把侧栏 `nav a` 的文字锁成「首页、今天、趋势、薄弱点、资料、设置」，并且这六个页面的正文不能出现数字，除首页外不能有 canvas。资料库不做侧栏链接，做成和「垃圾箱」一样的侧栏底部按钮。文件大小、进度、PDF canvas 只出现在 `#/files` 和页面编辑器里。
- `test/http.test.mjs`「未实现的计划路径返回 404」含 `["/api/files", "POST"]`。实现创建接口后，只删掉这一项。同列表里的 `["/api/files/file-1", "GET"]` 保留，因为没有这个 id 时仍然是 404 `NOT_FOUND`。

## 步骤 4.1：文件与搜索的数据和接口（分支 step4-files，worktree /workspace/workbench-wt/step4-files）

依赖：无。从当前 `step4` 拉出。

内容：

- 数据形状先定死，写在 `packages/domain`。一个文件一行，状态只有 `pending` 和 `ready`。`pending` 占额度，15 分钟内没传完就在下次占用额度时清掉。`ready` 才能下载、进资料库、被块引用、进搜索。对象键只由服务端生成，形如 `{userId}/{fileId}`，响应当中不出现这个键。文件 id 用 `crypto.randomUUID()`，符合现有 `ROW_ID_PATTERN`。
- 常量放在 domain。单文件 `104857600` 字节（100MB）。每人 `5368709120` 字节（5GB）。`byteCount` 必须是 1 到 100MB 的整数。文件名 1 到 200 个字，去掉控制字符，不把名字当路径。
- 类型和魔数做成一张表，不散落在路由里。声明类型和前 32 字节必须同时符合下面某一行，否则 400，对象不留。PDF 是 `%PDF`。png、jpeg、gif、webp 用各自的文件头。docx / pptx / xlsx 只认 ZIP 头 `PK\x03\x04` 加上对应的 Office MIME，不解压。txt / markdown 要求正文是没有 NUL 的 UTF-8，并且不能撞上上面任一文件头，也不能是 `ID3`、MP3 帧同步或 `ftyp`。mp3、mp4、svg、html 一律拒绝。服务端保存嗅探后的类型，不保存客户端自称的类型。
- 块类型在现有白名单上追加 `imageBlock`、`fileBlock`、`pdfBlock`。`content_json` 仍是 `{"props":{"fileId","name","contentType"},"content":null}`，受 32KB 限制。`imageBlock` 只能引用 ready 的图片，`pdfBlock` 只能引用 ready 的 PDF，`fileBlock` 可以引用任一 ready 文件。新建引用必须指向当前用户的 ready 文件，否则 400。已经存过的同一个 `fileId` 允许再保存，这样文件删了之后，这一页的其他修改不会被整批拒绝。
- 搜索的事实来源是普通表 `search_docs(user_id, kind, doc_id, page_id, text)`，`kind` 只有 `page`、`block`、`file`。同一事务里写一份 FTS5 虚表，`tokenize = 'trigram'`。查询 3 个字及以上走 FTS，1 到 2 个字走 `LIKE`。`LIKE` 的模式先转义 `%`、`_`、`\`，长度限制在 16 个码位以内，避开 D1「LIKE 模式最多 50 字节」。MATCH 的参数绑定，查询里的引号先加倍，不拼接 SQL。垃圾箱里的页、块和挂在这些页上的文件不进索引。恢复时按当前标题、块纯文本和文件名重建。纯文本抽取放在 domain，只取内容里的 `text` 字符串和表格单元格，不把 `fileId` 编进索引。
- 迁移只新增 `worker/migrations/0004_files_search.sql`。给 `files` 加 `expires_at`、`updated_at`。建 `search_docs`、FTS 虚表，以及按 `user_id, status` 汇总额度用的索引。不改 0001 到 0003。若本地 D1 拒绝 `trigram`，这一条迁移改成 `unicode61`，并在写入时为汉字追加二字切词。验收用例仍要求「特征值」能命中。不为此放宽许可脚本。
- SQL 只写在已经允许 `.prepare(` 的 `packages/dal/src/index.ts` 和 `packages/dal/src/pages.ts`。不新开含 `.prepare(` 的文件，`test/boundaries.test.mjs` 的允许列表一字不改。
- 对象读写不进 dal。domain 定义一个小接口，只有 `put`、`get`、`delete`。worker 用 `env.FILES` 实现它。`forUser` 和 `purgeExpiredPages` 增加这个必填参数，不提供「删了等于没删」的默认实现。`worker/src/prod.ts` 和 `worker/src/test-main.ts` 两处调用都传 `env.FILES`。先删数据库行，再删对象。对象已经不存在时，删除算成功，否则现有的定时清理测试会断（它插入了文件行，但没有真正的对象）。
- `wrangler.jsonc` 增加本地 binding `FILES`，桶名 `workbench-files`。然后跑项目自己的 `wrangler types` 更新 `worker/worker-configuration.d.ts`。若 `types` 要登录，就只在这个生成文件里加上 `FILES: R2Bucket`，并在报告里写明。`npm run build` 仍是现有的 `wrangler deploy --dry-run`。dry-run 若试图连 Cloudflare，停下来写进报告，不要配账号。
- HTTP 跟现有错误体 `{ error: { code, message } }`。从 `handler.ts` 的 `PLANNED` 里去掉 `/api/files` 和 `/api/files/:id` 这两条，否则路由进不去。
- `POST /api/files` 的正文是 `{ name, contentType, byteCount, pageId }`。`pageId` 可以不传。传了就必须是当前用户的未删除页，否则 404。成功 201，返回 `{ id, uploadPath, method: "PUT" }`。`uploadPath` 只是路径 `/api/files/{id}/content?exp=&sig=`，不带主机名。签名是固定的 HMAC-SHA-256，覆盖用户、文件 id、声明大小、过期时间。算法不从请求里读。比较用常量时间。本地密钥写在代码里并注明 `shortcut: 只给本地模拟用，真要部署前换成 Worker secret`。本步不部署，所以不把密钥放进 wrangler 的 var。
- `PUT /api/files/{id}/content` 核对身份、签名和 `pending`。请求体用流式计数写入 R2，禁止走 `readJson` / `readText`（那道闸是 32KB）。写完读回前 32 字节做魔数。对不上、实际字节和声明不一致、或超过声明大小，就删对象并保持未 ready，返回 400。通过后改为 `ready`，写入搜索。已经 ready 且大小相同的再次 PUT 返回 200，不重写。过期返回 409，额度释放。
- `GET /api/files` 游标分页，`pageSize` 仍是 1 到 50，只返回当前用户的 ready 文件，不含对象键。`GET /api/files/{id}` 是元数据。没有，或是别人的，都是 404 `NOT_FOUND`。`GET /api/files/{id}/content` 返回字节。图片和 PDF 用 `inline`，Office、Markdown、txt 用 `attachment`。`Content-Type` 用嗅探结果，加上 `X-Content-Type-Options: nosniff` 和 `Cache-Control: private, no-store`。文件名用 RFC 5987，去掉回车、换行和引号。`DELETE /api/files/{id}` 删行、删索引、删对象，块留在页上。
- `GET /api/search?q=` 只查当前用户。空查询和超过 80 个码位是 400。最多 20 条，`{ results: [{ kind, id, pageId, title, snippet }] }`。页和块的 `pageId` 指向未删除页。文件可以没有页。
- 额度用一条条件插入原子判断。`SUM(byte_count)` 计入 ready，也计入未过期的 pending。超限 400，`message` 为 `Storage quota exceeded`，不留下半行。超大声明是 `File is larger than 100MB`。类型不对是 `File type is not allowed`。魔数不对是 `File contents do not match its type`。
- 彻底删除和 30 天清理继续走 `pages.ts` 里现有的 `deleteWhere`。先查出将删文件的对象键，删行之后再删对象。页面进垃圾箱时从搜索拿掉，恢复时建回。测试工作区 `GET /api/x-workbench-test-workspace` 增加当前用户的文件 id，以及对象是否还在。这个路由只在 `test-main.ts`。生产包检查的禁词列表不动。
- 新测试放在 `test/files.test.mjs`，沿用 `test/pages.test.mjs` 的 `unstable_dev("src/test-main.ts")` 和 `x-workbench-test-user`。断言打在 HTTP 状态、错误体、再次 GET、搜索结果和测试工作区看到的对象是否还在。不断言内部函数被调用了几次。

验收：`npm test` 通过。用例数不少于 98。除上面那一项 POST 路径外，既有测试的标题和断言不改。本地模拟上传一个真实 PNG 和一个最小 PDF，再 GET 到相同字节，删除后 GET 为 404，测试工作区看到对象已不在。声明 `104857601` 字节被拒，库里没有这一行。声明很小但正文更长被拒，对象不留。用 SQL 把 ready 的 `byte_count` 垫到 5GB 后，再申请 1 字节被拒。两条并行申请合计超过剩余额度时，只有一条 201。png 的字节配上 `application/pdf`、PDF 的字节配上 `image/png`、`ID3` 配上 `audio/mpeg` 或 `text/plain`、`ftyp` 配上 `video/mp4`，都是 400，且 GET 内容为 404。B 用 A 的文件 id 做元数据、内容、删除和完成上传，都是 404，A 的文件还在。页标题、段落正文、表格单元格、ready 文件名里的「特征值」都能被搜索命中。两个字的中文关键词也能命中。B 搜不到 A 的标题、正文和文件名。pending 和已进垃圾箱的页搜不到，恢复后又能搜到。挂在页上的文件，30 天清理或彻底删除之后，行没了，对象也没了。另一个用户的时钟清不掉这一份。`npm run build` 通过。`node scripts/check-licenses.mjs` 通过。生产包仍不含 `test-identity`、`x-workbench-test-user`、`usr_test_a`。本步不装新的 npm 包，不改编辑器界面。

预计完成：10/24 05:20。

## 步骤 4.2：资料库、编辑器块和搜索面板（分支 step4-ui，worktree /workspace/workbench-wt/step4-ui）

依赖：4.1 已 `--ff-only` 合进 `step4`，并且 4.1 的验收已经重跑过。从更新后的 `step4` 拉出。

内容：

- 只装 `pdfjs-dist`，版本先按事实表钉 `6.4.299`。装完先跑许可脚本。许可不是 Apache-2.0，或依赖树里出现 GPL、`@blocknote/xl-*`，就卸掉，不许改许可脚本来放行。worker 从该包的本地文件加载，不引用 CDN。创建文档时关闭 eval。只渲染我们自己的字节，不把文件 URL 交给库去跨域拉取。
- 侧栏底部、垃圾箱按钮旁边，加按钮「资料库」，`#/files`。它不是 `nav a`。页面大标题是「资料库」。空状态是一句「还没有文件」加上唯一的实心主按钮「上传」。表复用 `.pages`。列是名称、类型、大小、上次编辑时间。大小和时间右对齐并 `tabular-nums`。行内「下载」是链接，「删除」是文字按钮。删除沿用垃圾箱那种 `dialog`，两个按钮都是 ghost，不再做第二个实心主按钮。五种状态按 `DESIGN.md` 做齐。加载用「正在读取」。失败用 `role="alert"` 和「重试」链接。
- 上传同时支持主按钮选出的文件、把文件拖进资料库或编辑器、在这两处粘贴文件。拖拽不是唯一路径。一次选多个时排队上传。进度用 `role="progressbar"`，`aria-valuemin` 0、`aria-valuemax` 100，用 `transform: scaleX` 表示比例，包在 `prefers-reduced-motion` 里。文本说明用中文。超过 100MB：「这个文件超过 100MB，没有上传。」额度满：「空间已经用满 5GB，没有上传。」类型不对：「不支持这种文件。PDF、图片、Office、Markdown 和 txt 可以上传。」魔数不对：「文件内容和类型对不上，没有上传。」网络失败：「没能上传。文件还在你这边，可以再试。」文字粘贴仍交给编辑器，不要截走。
- 编辑器在 `apps/web/src/editor.tsx` 用 `createReactBlockSpec` 增加三块，斜杠项为「图片」「文件」「PDF」。继续丢掉 BlockNote 自带的 file、image、audio、video，也继续 `filePanel={false}`，避免它把自己的上传端点接进来。上传完成后再插入块。图片是 `<img>`，`alt` 用文件名，地址是同源内容路径。PDF 用 pdf.js 画出第一页，提供「上一页」「下一页」文字按钮和当前页码。Office、Markdown、txt 只显示文件名和下载链接，不嵌预览。文件已删除时，块内 `role="alert"` 写「文件已删除」，编辑器仍能保存这一页的其他修改。
- 样式只加在 `shell.css`，使用已有 token。焦点环沿用 2px `--accent`、偏移 3px。点击热区桌面至少 40px，窄屏至少 44px。不改 `.library-sheet` 的 920px，不改六个主导航的文字。
- `Cmd/Ctrl+K` 在外壳打开搜索。用原生 `dialog`，标题「搜索」，输入有关联的 label。Esc 关闭，焦点回到触发前的位置。上下键移动，回车打开。输入法组合期间回车不选中结果。空输入时不请求，提示「输入关键字」。无结果显示「没有匹配」。失败显示 `role="alert"`。页和块的结果链到 `#/library/{pageId}`。文件的结果链到 `#/files/{id}`，资料库高亮该行。结果里能看见标题或文件名。防抖 200ms。
- 新的浏览器测试放在 `test/library-files.test.mjs`，用现有的 `scripts/browser.mjs` 和 `scripts/local-worker.mjs`。浏览器页面不发送 `x-workbench-test-user`，所以界面测试走默认用户。跨用户仍由 4.1 的 HTTP 测试负责。

验收：`npm test` 通过，用例数不少于 4.1 结束时的数量，4.1 之前的断言仍不改。许可脚本通过，锁文件没有 GPL，也没有 `@blocknote/xl-`。在资料库上传一张 PNG，进度条出现过，表里有这一行，刷新后还在。删除并确认后，这一行没了，内容地址 404。把 PNG 和一份最小 PDF 拖进编辑器，刷新后两块还在。图片看得见，PDF 第一页画在 canvas 上。把一个 docx 头的文件放进编辑器，只有下载链接，没有 canvas，也没有 iframe。粘贴一个 txt 能进资料库。mp3 字节在界面上被拒绝，表里没有。编辑器里打出「特征值」，`Ctrl+K` 或 `Meta+K` 能打开面板并看到这一页。文件名「特征值.txt」也能在面板里看到。Esc 关闭后面板不再挡着键盘。`npm run build` 通过。生产包检查仍通过。`node scripts/check-design-md.mjs` 通过。本步不新增 token。若实现时发现必须新增，同一提交里改 `DESIGN.md` 和 `shell.css`，并在报告里逐条说明。

预计完成：10/24 10:10。

## 步骤 4.3：验收并合进 step4（分支 step4-accept，worktree /workspace/workbench-wt/step4-accept）

依赖：4.2 的验收已经在 `step4-ui` 上通过。从 `step4-ui` 拉出。验收里发现的修正只提交在这条分支。

内容：在这条 worktree 上独立重跑 `npm test`、`npm run build`、`node scripts/check-licenses.mjs`、`node scripts/check-design-md.mjs`，并检查 worker 生产包不含 `test-identity`、`x-workbench-test-user`、`usr_test_a`、`usr_test_b`、`x-workbench-test-workspace`、`test-main`。用 `scripts/screenshots.mjs` 补下面这些图，再由人看，报告里写每张实际看到的东西。进度那张在脚本里把 PUT 拖慢，让进度条停在画面上。不在产品代码里加测试开关。

- 资料库 1280：`files-1280.png`。标题「资料库」，表里至少有一个文件，一个实心「上传」。
- 上传进度：`files-upload-progress.png`。进度条可见，并带有百分比或 `progressbar` 的值。
- 编辑器里的图片和 PDF：`editor-files-1280.png`。同一页上图片和 PDF 第一页都看得见，Office 块没有预览框。
- 搜索：`search-palette-1280.png`。面板打开，中文命中可见，浮层是白底浅阴影。
- 深色：`files-dark.png`。`colorScheme: "dark"` 下的资料库，字和底跟着 `dark-*`。
- 560px：`files-560.png`。侧栏是覆盖层，表和「上传」不出屏，按钮仍能点到。
- 并排：`compare-files.png`。左为 `ref/notion-ref.png`，右为 1280 资料库，做法同脚本里现有的 `compare-library.png`。

图拷到 `/workspace/workbench-plan/step4-shots/`。报告逐条列出相对 `DESIGN.md` 的偏离。预期没有新的偏离。进度条若不用重点色，就不算偏离。若 pdf.js 的 canvas 被迫带了库自带的边距，写明原因。

安全自审写进 `/workspace/workbench-plan/step4-shots/SECURITY.md`，对着本步实际 diff，不写空话。至少核对这些项。别人的文件 id 不能读、不能写、不能删，响应都是 404，正文不包含对象键。对象键不接受客户端输入。魔数和声明类型不一致时没有 ready 行，也没有残留对象。mp3 和 mp4 被拒。svg 和 html 不会按可执行类型内联。`Content-Disposition` 不能被文件名换行拆开。搜索词进不了 SQL 拼接。签名不读取请求里的算法字段，比较是常量时间。上传地址不带外人的主机名。pdf.js 不开启 eval。彻底删除和 30 天清理都会删对象，缺对象时不把整次清理打失败。生产包没有测试身份入口。本步没有创建远程桶，也没有 deploy。锐边再写三条。没有一个默认的空存储实现。`byteCount` 为 0 或负数不会绕过额度。过期上传不能被补传成别人的文件。

然后把 `step4-accept` `--ff-only` 合进 `step4`。不合 master。不推远程。

验收：上面的命令都重新通过，用例数不少于 98，且不少于 4.2 结束时的数量。7 张图都在 `step4-shots/`，并排图的左侧能对上参考图。`SECURITY.md` 在。`step4` 的头是这次快进的结果。

预计完成：10/24 13:00。

不做：真实 Cloudflare 账号和真实 R2，部署，数据库和属性（P4），音视频块，Office 预览，解压校验 OOXML，PDF 全文进搜索，PDF 批注，评论，协同，`/changes`，向量搜索，新的导航锚点，第二套上传组件库。

风险：`wrangler deploy --dry-run` 在加上 R2 binding 后可能去连网。4.1 先验证这一点。连网就停，不配账号。FTS5 `trigram` 在这份 wrangler 3.114.17 上，计划文档说本地曾通过，本计划没有复跑。迁移失败就走上面的二字切词退路，并用「特征值」测试兜住。D1 的 `batch` 若写不了虚表，业务行和索引行要在失败时一起撤销，不能只留下一半。miniflare 的 R2 对缺失键的 `delete` 必须成功，这是旧的 30 天清理测试还绿的前提。pdf.js 若打不进 Vite 或许可不对，卸包停止，不改用 GPL 查看器。截图时小文件会瞬间传完，所以拖慢必须做在截图脚本里。`readJson` 的 32KB 上限若被误用在文件正文上，100MB 上传会在入口失败。

## 取舍

- 基础形状先于界面。文件状态、额度、魔数表、搜索行和三种块，都在 4.1 定死。4.2 只消费这套 HTTP。这是 foundational thinking 和 sequence verifiable units。每条线结束都要 `npm test` 仍绿，才开下一条。
- 域模型用一个状态和一张魔数表，不用「已上传 / 已检查 / 可预览」好几组布尔。块种类用三个新名字，是因为旧测试把 `image` 锁死了。这是 model the domain，也是 blast radius 查到的那一行。
- 存储接口只有 `put`、`get`、`delete`。本地实现是 R2 binding。不另写一套磁盘模拟，除非 binding 让 dry-run 去连网。字节不进 D1，SQL 不进 worker 路由。这是 architect 和 api and interface design 的边界。错误体、游标和 404 跟页面接口相同。别人的资源不返回 403，避免告诉对方这个 id 存在。
- 测试看状态码、错误文案、再次读取、搜索命中和对象还在不在。不看私有函数被调了几次。这是 test behavior not implementation。对象是否删除，用测试工作区读 R2 的头来证明，不看 SQL 删行就当作文件没了。这是 prove it works。
- 旧的 `deleteWhere` 已经删文件行，但不删对象。30 天清理和彻底删除都走这里。对象删除加在这一处，不加一条定时任务专有的旁路。这是 differential review 对 `packages/dal/src/pages.ts` 那次删除的结论。
- 签名不做成可选算法的令牌。客户端不选哈希。没有存储实现时编译失败，而不是静默丢文件。0 字节不能占坑。这是 sharp edges。安全自审的清单放在 4.3，对着 diff 填，不在计划里假装已经审过代码。这是 security review 要求的高置信度做法。本计划还没有 diff。
- 大文件按流写入，不先 `arrayBuffer()`。id 用 `crypto.randomUUID()`。不改兼容日期，避免把 P1 和 P2 的运行时一起换掉。本地密钥标明不能部署。这是 workers best practices。产品选择停在现有的 Workers、D1 和本地 R2，不引入 Queues、Vectorize 或 Images。这是 cloudflare 和 wrangler 的范围。
- 界面不另起一套视觉。frontend design 里「做一版新样子」的建议不采用，因为 `DESIGN.md` 已经规定了这个工作台。资料库沿用页面表的密度、字号和唯一主按钮。无障碍按 accessibility 的最低要求落在原生按钮、`dialog`、`progressbar`、图片 `alt`、非拖拽上传路径、焦点归还和 44px 热区。不装命令面板库。
- 能少写的都不写。不实现真正的 S3 预签名，本地用同一条 PUT 进度路径代替。Office 不预览，所以不解析压缩包。搜索不抽 PDF 正文。资料库不进六个主导航。这是 ponytail。代价是本地上传仍经过 worker 进程。真上 R2 时再换存储实现，客户端的进度条不用改调用形状。

未核对：没有跑 `npm test`、`wrangler` 和计划格式脚本。98 这个数和迁移号来自读文件和搜索，不是来自测试运行。FTS `trigram` 是否仍能在本机建表，要 4.1 第一次套迁移时才知道。
