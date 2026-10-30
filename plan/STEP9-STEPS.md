# 第 9 步

## 怎么读

一段是一条线。9.1 绿了才开 9.2。后面每一段都等前一段已经 `--ff-only` 合进 `step9`，并且验收重跑过。每段结束都要有自己的证据。测试绿只是其中一件。有界面的段还要在浏览器里走通。

执行时从 master 拉 `step9`，worktree 放在 `/workspace/workbench-wt/step9`。七条线是 `step9-fix`、`step9-exchange`、`step9-ui`、`step9-changes`、`step9-zip`、`step9-pdf`、`step9-accept`，各自一个 worktree。只把它们 `--ff-only` 合进 `step9`。不合 master。不推远程。

操作者给出的 master 是 `e1203ce`，并说第 8 步已全部合并，`npm test` 基线 314。`runs/step8-status.md` 末尾写的也是 master 已快进到 `e1203ce`、验收重跑 314/314。本回合不能跑 git，也不能跑测试。这两件事都没有自行核对。

本仓库没有 `control-ui`，也没有 swarm 的十条云主机车道。活体验收沿用现在的 Playwright，入口是 `scripts/browser.mjs` 和 `scripts/local-worker.mjs`。这是照第 8 步的做法。

多阶段剧本的通用骨架没有原样抄进正文。操作者指定照 `STEP8-STEPS.md` 的分段写。技术选择已经在下面定死。产品上要人拍板的只有「要用户拍板的点」那五条。没回答时按每条里的推荐做，不等。

我选了先做 9.1，因为历史窗口和超过 200 块的恢复都挡在已经合并的行为上，而且都不依赖导入格式。导入导出、zip、增量接口和 PDF 都叠在后面。zip 用 9.2 的 Markdown 和 CSV，所以不单独再写一套序列化。

## 给谁用，以及维护的人拿到什么

写页面的人可以把一页收成 Markdown、再从 Markdown 建成新的一页，把一个数据库收成 CSV、再往同一个库追加行，把整个工作区收成一个 zip，把一份页面模板插进已经打开的页面。搜索以后能命中 PDF 里抽出的文字。以后要做离线的人可以按 `since` 拉到自己的页面、块和文件变更。第一次打开的人靠菜单上的白话看懂，不靠图标。

下一位维护者拿到的仍是现在这张 `pages`、同一份块 JSON、同一份 `search_docs`。Markdown 和 CSV 是边界上的纯函数，不是第三套块仓库。模板插入复用第 8 步的块复制和内联库复制。PDF 抽文本在浏览器里用已装的 `pdfjs-dist` 做，服务端只收纯文本，状态记在 `file_text` 一张小表上。PDF 不离开这套系统。

## 已经定下来的选择

这些按下面实现。若要改，直接说要哪一种。

- 无损往返只覆盖这一组块。`paragraph`、`heading`（`props.level` 为 1、2 或 3）、`bulletListItem`、`numberedListItem`、`checkListItem`（`props.checked`）、`quote`、`codeBlock`、`divider`。行内只覆盖纯文本、粗体、斜体、删除线、行内代码、`http` 和 `https` 链接。嵌套一层列表要保住 `parentBlockId`。下划线、文字颜色、背景色、对齐，导出时丢掉，不算无损。
- 其余块类型导出成看得见的纯文本，导入后变成段落，不假装还是原类型。`callout` 和 `toggleListItem` 走引用或列表的纯文本。`table`、`columnList`、`column`、`mathBlock`、`databaseBlock` 都走这个后备。数据库要搬走，走 CSV，不走 Markdown。
- 图片、文件、PDF 块导出成 `[名称](file:文件id)`。同一用户再导入时，文件仍是 ready 就恢复成原来的块类型和同一个 `fileId`，不复制 R2 对象。文件不属于这个用户，或已经没了，就变成带名称的段落。
- `pageMention` 导出成 `[page](page:页面id)`。导入时这个 id 属于当前用户就恢复提及，否则变成纯文本。不因为别人的 id 把整次导入打成 404。
- 页面导出的第一行是 `#` 加页面标题。正文里的一级标题仍是后来的 `#`。导入时只有文件开头的那一行变成标题。
- CSV 第一列固定叫 `标题`，对应行页面的标题。后面的列按属性的 `sort_key` 用属性名。属性真的就叫 `标题` 时，导出列名用 `标题_2`，导入按这个名字找列。
- 导出 CSV 时，文本格以 `=`、`+`、`@`、制表符或回车开头的，前面加一个 `'`。以 `-` 开头、但整个格子不是普通数字的，同样加 `'`。普通数字，包含 `-3` 和 `1.5`，不加引号前缀。导入时，仅当格子以 `'` 开头且下一个字符是 `=`、`+`、`-`、`@`、制表符或回车，才剥掉这一个 `'`。
- 关联、汇总、公式、创建时间、编辑时间、文件属性可以出现在导出的 CSV 里。导入这些列时忽略格子，不新建关联，不改公式。未知列名是 400，一行都不建。
- 导入 CSV 只追加行。不删除已有行。同一把 `Idempotency-Key` 再 POST，还是这批行，行 id 不变。键按行写成已有的 `create_key`，前缀是 `csv:` 加上这把键和行号。不新做一套幂等表。
- Markdown 导入永远新建一页，挂在请求里的 `parentId` 下。`parentId` 为空就挂在资料根上。不替换当前页的正文。
- 模板插入只接受页面模板。数据库模板是 400，页面一个字节都不改。内联库沿用第 8 步的复制。结构和视图都复制，数据行不复制。块 id 全部换新。指向模板页自己的提及改成当前页。
- 插入位置用 `afterBlockId`。斜杠菜单把当前空块的 id 传进去，新块成为它的下一个兄弟，客户端再删掉那个空块。页面菜单不传，新块接到根上的末尾。
- 工作区 zip 不压缩。每个文件用 ZIP 的 STORE 方法，CRC32 在拷贝时算。自己写这几十行，不装压缩库。先用 SQL 算总字节和条数，超限就 400，不开始读 R2。
- zip 上限是 20MiB 未压缩字节，并且最多 200 个条目。这是猜测的上限，用来把 Worker 的内存和 CPU 卡在一次请求里。单文件上限仍是现有的 100MB，所以大文件会让整包超限。
- 超限时整包拒绝，正文是现有的 400 `VALIDATION_ERROR`，message 用 `Export is too large`。不新开错误码。界面另给「只导出文字」，请求体 `{ includeFiles: false }`，这时不读 R2，只打包页面 Markdown、数据库 CSV 和 `导出说明.txt`。
- zip 不包含模板页、垃圾箱里的页、数据库行页面。行在 CSV 里。每个普通页一个 `pages/{页面id}.md`。每个库一个 `databases/{库id}.csv`。文件在 `files/{文件id}/{安全名}`。安全名只留字母、数字、点、连字符和下划线，最长 80，其余换成 `_`。路径里的 id 用现成的行 id 规则，不采用用户原文当目录。
- 不接受 zip 上传。没有解压，也就没有 zip 炸弹和路径穿越的导入侧。
- 增量接口只读还在库里的 `pages`、`blocks`、`files`。不复制正文。客户端拿 id 再走现有的 GET。`deleted` 只反映 `deleted_at`。彻底删掉的行不会出现。这是留口，不是完整的同步日志。
- 属性定义和视图配置没有 `updated_at`。这两处写入时，在同一批里拨一下宿主页的 `updated_at`。增量名单就能看见这个宿主页。格子写入第 8 步已经拨过行页面的 `updated_at`，这里不改那条路径。
- PDF 抽文本不用 MinerU，也不用任何外部服务。用户的 PDF 不出这套系统。这是用户 2026-10-26 22:08 定的硬约束。
- 主方案：浏览器抽文字层。`apps/web` 已装 `pdfjs-dist` 6.4.299（Apache-2.0），`pdf-view.tsx` 已经用它预览。上传完成、文件变成 ready 之后，浏览器在后台读同一份本地文件，逐页 `getTextContent`，拼成纯文本，再 `POST /api/files/{id}/text`。这一步不挡住上传，失败也不影响文件本身。不装新包。
- 旧 PDF 补抽：打开预览时，`GET /api/files/{id}/text` 若是 `none` 或 `pending`，就用预览已经加载的文档抽一次再 POST。不另开下载。
- 扫描件：抽出的文字去掉空白后为空，状态记 `scanned`，界面写「扫描件，暂不能搜索」。不默认做 OCR。浏览器端 `tesseract.js`（Apache-2.0）中文 OCR 列为用户拍板项，中文模型几十 MB、慢，这一步默认不做。
- 后备方案：Worker 定时任务里用 `unpdf`（MIT）在服务端抽。只有主方案在 9.6 的验收里证明不够用时才加，例如浏览器抽中文失败。加的时候要设单文件上限（猜测 10MB），并量 Worker 的 CPU 和内存。默认这一步不装 `unpdf`，不加每分钟 cron。
- 服务端只信字节上限和归属，不信客户端说的内容。正文上限 1_000_000 字节，超了 400。只接受当前用户、ready、`content_type` 是 PDF 的文件，其余 404 或 400。文字截到 10 万个码位，拼在文件名后面写进现有的 `search_docs` 文件行。文件名搜索保持原样。`indexText` 不加截断。同一份文字再 POST，结果相同。这是幂等的覆盖写。
- 视觉遵守 `DESIGN.md` 和 `AGENTS.md`。不新增颜色、字号、圆角。每个视图仍然只有一个实心主按钮。导入、导出、插入模板都是 ghost 或菜单项。`frontend-design` 里另起一套配色的做法不采用。

## 要用户拍板的点

没回答就按推荐做。回答可以在开工前用自己的话改掉。

1. 工作区太大，一个 zip 放不下时怎么办。甲是整包 400，界面说明原因，并给「只导出文字」。乙是自动丢掉大文件，zip 里附一份清单。丙是先写到 R2，人稍后下载。甲的人要么拿到完整的小包，要么明确知道没拿到。乙的人容易把缺文件的包当成备份。丙要多一张任务表和清理，超出这一步已经够用的流式写法。推荐甲。回答前按甲做。
2. CSV 导入到已有数据库时，旧行怎么办。甲是只追加。乙是先清空再导入。甲不丢现有的行。乙会删数据，而且和「恢复前要留底」的习惯相反。推荐甲。回答前按甲做。
3. Markdown 导入写成哪里。甲是永远新建一页。乙是替换当前页的正文。甲不会盖掉正在写的页。乙要另做确认框，和第 8 步的恢复确认撞在一起。插进已有页由「插入模板」负责，不由 Markdown 导入负责。推荐甲。回答前按甲做。
4. 第 8 步那两条遗留要不要放进 9.1。甲是两条都做。乙是只做历史翻页。丙是两条都不做。甲让人能看见 30 天里更早的那份日备份，也能把超过 200 块的页恢复回去。乙留下「页一大就不能恢复」。丙让第 8 步刚加上的保留规则在界面上仍不完整。推荐甲。回答前按甲做。
5. 扫描件（没有文字层的 PDF）要不要做 OCR。甲是不做，标「扫描件，暂不能搜索」。乙是加浏览器端 `tesseract.js`（Apache-2.0）中文 OCR，用户手动点「识别文字」才跑，中文模型几十 MB，第一次要下载、识别慢，模型文件要放进本系统自己托管，不走外部 CDN。甲这一步就能交。乙多一轮，约 3 小时。推荐甲，先看实际有多少扫描件再定。回答前按甲做。

## 两条遗留的建议

两条都放进 9.1。理由如下。

历史窗口。`apps/web/src/api.ts` 的 `listSnapshots` 只请求一次，不带 `cursor`，也不读 `nextCursor`。服务端 `listSnapshots` 用默认的 `MAX_PAGE_SIZE`，也就是 `packages/domain/src/index.ts` 里的 50。`packages/dal/src/pages.ts` 的 `keptSnapshotIds` 留下最新 30 份，再加近 30 个台北日里还没在这 30 份中出现过的那一天。最新 30 份如果都落在同一天，再加上更早的 29 天，名单可以到 59 行。第一页 50 行之后，最老的几份日备份还在库里，对话框看不见。这是读取遗漏，不是数据丢了。修法是对话框跟着 `nextCursor` 再取，按钮写「更早的版本」。不把全局的 50 改大，避免别的列表一起变肥。

超过 200 块不能恢复。`MAX_COPIED_BLOCKS` 现在是 200。`createSnapshot` 在组批处理之前就抛 `Too many blocks`。`restoreSnapshot` 在当前哈希和最新一份不同时，会先调用 `createSnapshot`。所以活页超过 200 块、正文又和最近一份不同时，恢复前的自动备份把恢复整个挡住，活页不动。第 8 步把 200 写成猜测的上限，用来躲开一次批处理写太肥。201 个短段落是普通长文，不该被这道猜测挡住。

9.1 把上限改成 500，仍是猜测。201 块必须能存、能在改过之后恢复，并且恢复前的自动备份真的写上。501 块仍是 400，已有正文不动。写入仍是一次 `db.batch`，因为 D1 的 batch 是一次原子提交。先不拆成多次提交，也就不需要 `ready` 列。若 201 块的这次 batch 在本地 D1 上失败，9.1 停在红灯上，再加 `worker/migrations/0011_snapshot_ready.sql`。新快照先以 `ready = 0` 写入，最后一批才把 `ready` 改成 1。名单和恢复只看 `ready = 1`。崩溃留下的 0 由下一次快照开头删掉。现有行的默认值是 1。这一步不预先把这张迁移写上。

不把这两条留到第 10 步。历史翻页是一个按钮。500 这个上限只改一个常量和一道已经存在的守卫。放进后面的导入轮会把 CSS、迁移和解析器绑在同一次提交里。

## 数据形状

预期不改 0001 到 0010。9.1 在 201 块的单次 batch 能通过时没有迁移。9.2 和 9.4、9.5 没有迁移。

9.3 的下一号是 `worker/migrations/0011_page_inserts.sql`。若 9.1 已经占用了 0011，这一份顺延为 `0012_page_inserts.sql`，后面的 PDF 迁移再加一号。目录里最后一份现在是 `0010_snapshot_retention.sql`。

`page_inserts` 的列是 `user_id`、`page_id`、`create_key`、`block_ids_json`。主键是 `(user_id, create_key)`。没有指向 `pages` 的外键。同一把键再来，读这行，返回原来的块 id。键相同但 `page_id` 不同，是 400。块被彻底删除时可以留下这行，重放时如果块已经不在，返回 409，不插第二份。

9.6 的迁移是 `worker/migrations/0012_file_text.sql`。顺延规则同上。

`file_text` 的列是 `user_id`、`file_id`、`state`、`char_count`、`updated_at`。主键是 `(user_id, file_id)`。`state` 只许 `pending`、`done`、`scanned`。不存抽出的文字本身，文字只在 `search_docs` 里。不存 PDF 字节。

状态只按这张表走。PDF 变成 ready 时插入 `pending`，已有主键就什么都不做。浏览器 POST 非空文字，变成 `done` 并写搜索行。POST 空文字，变成 `scanned`，搜索行只留文件名。再 POST 覆盖写，状态按这次的文字重算。没有租约，也没有重试计数，因为没有后台任务，补抽靠下次打开预览。

搜索行仍是 `(user_id, kind, doc_id)` 上的那一行，`kind` 仍是 `file`。文本变成文件名、换行、再加抽出的文字。不改 `search_docs` 的 CHECK，避免为了一个 kind 重建 FTS。

增量接口不新表。排序键是各表已有的 `updated_at` 加 `id`。`files.updated_at` 在 `0004_files_search.sql` 里已经是可空的整数。比较时把空当成 0。

Markdown 和 CSV 不落库。它们是请求进、页面或行出。

## 接口

错误仍是 `{ error: { code, message } }`。校验失败是 400 `VALIDATION_ERROR`。别人的 id 和不存在的 id 是 404 `NOT_FOUND`，正文不带标题、块文本、CSV 格子或文件名。不新开 422，不新开 413。

`GET /api/pages/{id}/markdown` 返回 `text/markdown; charset=utf-8`，`Content-Disposition` 是附件。文件名从标题来，去掉回车、换行和引号。别人的页是 404。

`POST /api/pages/import` 的 JSON 是 `{ markdown, parentId }`。`parentId` 可以是 null。成功是 201，正文是现有的页面对象。`Idempotency-Key` 沿用建页的那一列。正文超过 1_000_000 字节，或解析出的块超过当时的 `MAX_COPIED_BLOCKS`，是 400，页面数不变。`javascript:` 链接变成纯文本。HTML 标签变成段落里的字符，不变成节点。

`GET /api/databases/{id}/csv` 返回 `text/csv; charset=utf-8`，不加 BOM。往返测试按原始字节比较。Excel 若把中文认错，再单开一轮加 BOM，这一步不加。

`POST /api/databases/{id}/csv` 的正文是 CSV 原文，`Content-Type` 以 `text/csv` 开头。成功是 201，正文是 `{ rowIds }`。超过 1_000_000 字节、超过 1000 行数据、或超过 40 列，是 400，行数不变。必须带 `Idempotency-Key`，缺了是 400。

`POST /api/pages/{id}/insert-template` 的 JSON 是 `{ templateId, afterBlockId }`。`afterBlockId` 可以是 null。成功是 201，正文是 `{ blockIds }`。必须带 `Idempotency-Key`。当前块数加上模板块数超过 `MAX_COPIED_BLOCKS` 是 400，页面不变。别人的模板、别人的页，都是 404。

`GET /api/changes?since=` 的 `since` 是十进制毫秒，必填。缺了、负数、或不是整数，是 400。可选 `cursor` 和 `pageSize`，页大小仍是 1 到 50。返回 `{ changes, nextCursor }`。`changes` 的每一项是 `{ kind, id, updatedAt, deleted }`。`kind` 只许 `page`、`block`、`file`。顺序是 `updated_at` 升序，再按 `kind`，再按 `id`。只含当前用户。不含标题和正文。

`POST /api/account/export` 的 JSON 是 `{ includeFiles }`。`includeFiles` 缺省当成 true。成功是 200，`application/zip`，文件名 `workbench.zip`。超限是 400 `Export is too large`。空工作区仍是 200，里面只有 `导出说明.txt`。这个路径现在在 `worker/src/handler.ts` 的 `PLANNED` 里，POST 固定 404。9.5 把它从 `PLANNED` 拿掉。`test/http.test.mjs` 里「未实现的计划路径返回 404」那条，去掉 `/api/account/export` 这一行。这是 9.5 唯一改写的旧断言。`/api/account/delete` 仍是 404。

`GET /api/files/{id}/text` 返回 `{ state }`。`state` 是 `pending`、`submitted`、`done`、`failed`、`none`。非 PDF 是 `none`。不返回抽出的文字，文字只通过现有搜索看见。不把 `textStatus` 加进现有的文件 meta。`test/files.test.mjs` 把 meta 的键锁成了八个，加字段会打红那条旧断言。

别人对上述路径一律 404。

## 步骤 9.1 两条遗留（分支 step9-fix）

依赖无。从刚拉出的 `step9` 拉出。

我选了在导入之前修，因为后面的历史截图和「长页也能恢复」都不该带着已知的洞。也因为这两处都不需要 Markdown。

改这些地方。

- `packages/dal/src/pages.ts` 的 `MAX_COPIED_BLOCKS` 改成 500。`createSnapshot` 和 `assertCopyLimit` 继续共用这一个数。
- `apps/web/src/api.ts` 的 `listSnapshots` 返回 `{ snapshots, nextCursor }`，能把 `cursor` 传回去。
- `apps/web/src/history.tsx` 在名单下面加按钮「更早的版本」。有 `nextCursor` 才显示。点了把下一页接在后面，不盖掉第一页。失败写「没能读取更早的版本」。

先写会失败的测试。

- `test/snapshots.test.mjs` 改写「超过 200 块不能存快照」那一条。这是这一轮唯一改写的旧断言，因为 200 就是要放开的那道猜测。新的期望是 201 个短段落可以 POST 成功，`saved` 为 true。再改第一个块，然后恢复。块 GET 与那份快照在 `id`、`parentBlockId`、`sortKey`、`type`、`props`、`content` 上一致。名单里多出恢复前的自动备份。另加一条，501 块仍是 400 `Too many blocks`，块 GET 仍是 501，快照名单不加行。
- 同文件加日备份翻页。用现成的 `x-workbench-test-now` 在同一台北日写 30 份不同正文，再在更早的 25 个台北日各写一份。第一页 50 条，`nextCursor` 非空。下一页含最老的那一份 id。别人的页仍是 404。
- `test/snapshots-ui.test.mjs` 用键盘打开历史，点「更早的版本」，最老那一天的时间出现。560 下页面没有横向滚动条，按钮仍能点到。1280 和深色各看一次。不新加实心按钮。

这一轮没有新接口。迁移默认没有。只有 201 块的单次 batch 失败时才加 `0011_snapshot_ready.sql`，规则写在「两条遗留的建议」里。

和 Notion 的对照。Notion 的历史可以继续往下翻。这里用一句白话按钮，因为第一页之后的日备份已经存在。Notion 的长页面可以回到旧版本。这里把猜测的 200 改成同样猜测的 500，并用 201 和 501 两条测试把边界钉住。帮助中心本回合没有重开，对照来自已读的 `MATERIALS-PLAN.md` 和 `step8-shots/SECURITY.md`。

截图先写到 `qa/`，9.7 再拷到 `/workspace/workbench-plan/step9-shots/`。不要改 `scripts/screenshots.mjs` 里已经拷向 `step4-shots`、`step6-shots`、`step7-shots`、`step8-shots` 的那些段。

- `history-more-1280.png`。对话框里能看见「更早的版本」，点开后有更早的日期。
- `history-more-dark.png`。
- `history-more-560.png`。按钮在对话框里，页面不被撑出屏幕。

验收。测试单独通过不算这一段做完。

`npm test` 全过。用例数不少于 314，也不少于这一段开始前的数量。没有 `test.skip`、`test.only`、`it.only`。产品代码和测试不新增 `console.log`。`npm run build` 通过。Worker 的 build 就是 `wrangler deploy --dry-run`。`node scripts/check-licenses.mjs` 通过。锁文件没有 GPL，也没有 `@blocknote/xl-`。`node scripts/check-design-md.mjs` 通过。这一段不装包，不加 token。`worker/dist/prod.js` 不含 `test-identity`、`x-workbench-test-user`、`usr_test_a`、`usr_test_b`、`x-workbench-test-workspace`、`test-main`、`x-workbench-test-now`。

性能。201 个短段落的 POST 快照和随后的恢复都要 200。任一超过 2 秒就失败。2 秒沿用第 8 步的猜测。打开历史并点一次「更早的版本」也要在 2 秒内看到下一页。造数的时间不算进这 2 秒。

这一段不做导入、导出、zip、增量接口、PDF、插入模板。不改保留规则的 30 份和 30 天。不改 `MAX_PAGE_SIZE`。

## 步骤 9.2 导入导出的数据层（分支 step9-exchange）

依赖是 9.1 已 `--ff-only` 合进 `step9`，并且 9.1 的验收重跑过。从更新后的 `step9` 拉出。

我选了先做纯函数和 HTTP，因为 9.3 的按钮和 9.5 的 zip 都要调用同一份 Markdown 和 CSV。解析器放在 `packages/domain`，SQL 仍只留在 `packages/dal`。`test/boundaries.test.mjs` 的允许列表一字不改。

改这些地方。

- 新增 `packages/domain/src/markdown.ts`。`pageToMarkdown` 和 `markdownToBlocks`。
- 新增 `packages/domain/src/csv.ts`。`rowsToCsv` 和 `csvToRows`。手写 RFC 4180，不装解析库。
- `packages/domain/src/index.ts` 导出这两个模块，并给 `UserData` 加上这一轮的方法。导入请求在这里解析。
- `packages/dal/src/pages.ts` 实现按页读块、建页、按库读行、追加行。建页和建行走已有的 `create_key`。
- `worker/src/pages.ts` 和 `worker/src/databases.ts` 接上四个路由。
- `apps/web/src/api.ts` 加上调用函数。这一轮不画按钮。

先写会失败的测试，放在 `test/markdown.test.mjs` 和 `test/csv.test.mjs`。期望值按下面的规格写，不从一次运行里抄。

Markdown。一页里放齐无损的那一组，含粗体、一层嵌套列表、`checked: true`、一段 `https` 链接。GET 再 POST 导入。新页的标题与原标题相同，块的 `type`、`props`、`content`、父子关系一致，块 id 不同。再改原页，新页不变。同一把键再 POST，还是这一页。正文里的 `<script>alert(1)</script>` 和 `<img src=x onerror=alert(1)>` 导入后出现在段落文本里。页面 GET 的块里没有新的元素类型。`javascript:alert(1)` 链接变成纯文本。超过 1_000_000 字节是 400，页面数不变。别人 GET 或拿别人的 `parentId` 导入，是 404，对方的页面名单不变。文件块在文件还在时，导入后的 `fileId` 与原来相同。文件已删时，导入得到的是段落。

CSV。库上有文本、数字、复选框、日期、单选、URL。导出再导入到同一个库。新行的标题和这些格子与文件一致，旧行还在，行数增加。文本格 `=1+1` 导出时带前导 `'`，再导入后格子里的值是 `=1+1`，没有前导 `'`。数字 `-3` 导出时没有前导 `'`。未知列是 400，行数不变。1001 行是 400，行数不变。同一把键再 POST，`rowIds` 相同，行数不增加。公式列出现在导出里，导入时那一列被忽略，公式文本仍在。别人导入是 404，对方的行数不变。

验收句与 9.1 相同。用例数不少于 314，且不少于 9.1 结束时的数量。旧断言这一轮不改。

性能。50 个短段落的 Markdown GET，以及 50 行的 CSV GET，都要在 2 秒内返回 200。不拿没有这两条路由的 master 算倍率。

这一轮没有界面截图。不做按钮、不做 zip、不做 `/changes`、不做 PDF、不做模板插入。

和 Notion 的对照。Notion 能把一页收成 Markdown、把一个库收成 CSV，再导回来。这里同一组块按上面的名单无损。Notion 的 CSV 合并方式本回合没有重开帮助中心。追加是上面拍板的甲。

这一轮不做的事见上。

## 步骤 9.3 导入导出的界面，以及把模板插进已有页面（分支 step9-ui）

依赖是 9.2 的验收已经在 `step9-exchange` 上通过。从更新后的 `step9` 拉出。

我选了把按钮和模板插入放在同一段，因为两处都是人在页面上点的第一下，而且都要沿用现成的菜单。数据层已经在 9.2 绿了，这一段不再改解析规则。

改这些地方。

- `worker/migrations/0011_page_inserts.sql`，顺延规则见「数据形状」。
- `packages/dal/src/pages.ts` 增加 `insertTemplate`。复制走现成的 `copyBlocks` 和 `copyInlineDatabases`。幂等走 `page_inserts`。
- `worker/src/pages.ts` 增加 `POST /api/pages/{id}/insert-template`。
- `apps/web/src/block-menu.tsx` 的 `PageBlockMenu` 增加「导出 Markdown」和「插入模板」。插入模板打开与「从模板新建」同一类的菜单，小标题写「插入模板」。空名单写「还没有模板」。
- `apps/web/src/editor.tsx` 的斜杠菜单增加「模板」，调用同一个 POST。
- `apps/web/src/materials.tsx` 在资料页放一个 ghost「导入 Markdown」。当前页的导出放在页面菜单，不放进资料页的实心「新建页面」旁边。
- `apps/web/src/database-table.tsx` 增加 ghost「导出 CSV」和「导入 CSV」。不增加第二颗实心按钮。
- 导入用文件选择，也提供一块可粘贴的文本。浏览器只把字符串交给 9.2 的 POST。不在浏览器里解析 CSV。
- 失败用 `role="alert"` 写「没能导入」或「没能插入模板」。成功用 `role="status"` 写「已建成新页面」或「已插入模板」。

先写会失败的测试。

- `test/templates.test.mjs` 增加插入。模板有一个段落和一块内联库。插入后当前页多出这些块，块 id 不同，库 id 不同，新库的行列表是空的，模板自己的块还在。同一把键再 POST，块数不增加。数据库模板是 400，块数不变。别人的模板是 404。插入后超过 500 块是 400，页面不变。
- `test/import-ui.test.mjs` 用键盘从页面菜单导出。下载的文本含标题。再从资料页导入这份文本。新页打开后能看见原来的句子。导入 `<script>` 那段后，页面上没有新增 `script` 或 `img`。560、1280、深色都走。`.primary` 仍是原来的一颗。
- `test/csv-ui.test.mjs` 导出再导入。表里多出一行，旧行还在。未知列的文件在对话框里看到「没能导入」，行数不变。
- `test/insert-template-ui.test.mjs` 用键盘从页面菜单插入。句子出现在页面末尾。斜杠输入「模板」也能插入到光标后。连点只插入一份。560 下菜单仍能点到。

验收句与 9.1 相同。用例数不少于 9.2 结束时的数量。

性能沿用 2 秒。导入一页 50 块后，新页的句子在 2 秒内出现。不放宽。

截图。

- `import-md-1280.png`。能看见「导入 Markdown」，以及导入后的句子。
- `import-md-dark.png`。
- `import-md-560.png`。
- `export-md-1280.png`。页面菜单里能看见「导出 Markdown」，实心按钮仍是一颗。
- `csv-1280.png`。能看见「导出 CSV」和「导入 CSV」。
- `csv-dark.png`。
- `csv-560.png`。
- `insert-template-1280.png`。菜单小标题是「插入模板」，页内能看见插进来的句子。
- `insert-template-dark.png`。
- `insert-template-560.png`。

和 Notion 的对照。Notion 的导出在页面菜单里，导入会建成新的页或新的库。这里导出在页面菜单和数据库工具条上，导入 Markdown 在资料页，避免和唯一的实心「新建页面」抢位置。Notion 把模板插在光标处，斜杠也能找到。这里页面菜单插到末尾，斜杠插到光标后，两处共用一个 POST。帮助中心本回合没有重开。

这一段不做工作区 zip，不做 `/changes`，不做 PDF 抽文本，不做「用 Markdown 替换当前页」。

## 步骤 9.4 增量接口（分支 step9-changes）

依赖是 9.3 已合进 `step9`。从更新后的 `step9` 拉出。

我选了单独一段，因为这是只读接口，没有界面。和按钮混在一起时，失败了不容易看出是解析器还是查询。

改这些地方。

- `packages/dal/src/pages.ts` 增加 `listChanges`。三条查询都带 `user_id`。创建属性和保存视图的那一批里，拨一下宿主页的 `updated_at`。
- `packages/domain/src/index.ts` 解析 `since`。
- `worker/src/handler.ts` 增加 `GET /api/changes`。不放进 `PLANNED`。
- `apps/web/src/api.ts` 这一轮不加函数。没有界面调用它。

先写会失败的测试，放在 `test/changes.test.mjs`。

甲在 `since` 之后新建一页、写一块、上传一个 ready 文件。乙在同一时刻也新建一页。甲的 GET 含甲的页 id、块 id、文件 id，不含乙的任何一个 id，也不含甲的标题字符串。把甲的页送进垃圾箱后再 GET，该项 `deleted` 为 true。彻底删除后的下一次增量不再出现这个 id。`since` 缺了是 400。`since` 用一个未来的毫秒，名单是空数组，`nextCursor` 是 null。翻页时同一 id 不重复。给库加一列文本属性之后，宿主页的 id 出现在增量里。别人不会因为知道甲的页 id 而在自己的增量里看见它。

验收句与 9.1 相同。用例数不少于 9.3 结束时的数量。没有界面，没有截图。

性能。`since=0` 的第一页，在已经有 50 页的用户上，2 秒内返回 200。

这一段不做 zip，不做 PDF，不改界面，不做模块记录 `module_records` 的增量。

和 Notion 的对照。这不是 Notion 的界面功能。`MATERIALS-PLAN.md` 把 `GET /changes?since=` 写进 P8，用来给以后的离线留口。这里只返回该用户还在库里的变更。

## 步骤 9.5 工作区 zip（分支 step9-zip）

依赖是 9.4 已合进 `step9`。从更新后的 `step9` 拉出。Markdown 和 CSV 必须已经是 9.2 的那两个函数。

我选了 STORE 流式，因为压缩才是 CPU 的大头，而 20MiB 的拷贝可以边读 R2 边写响应。我没有选分片上传，也没有选先写进 R2 再下载。那两套都要新的对象生命周期。上限先挡住 5GB 的用户配额，不让一次请求去搬它。

改这些地方。

- 新增 `packages/domain/src/zip.ts`。只写 STORE。本地文件头、数据、中央目录。名字用 UTF-8 标志。提供一个能把条目再读回来的函数，测试用它做往返。
- `worker/src/handler.ts` 从 `PLANNED` 去掉 `/api/account/export`，接上 POST。生成条目的函数放在 `packages/dal`，字节流在 worker 里接上 R2。
- `apps/web/src/materials.tsx` 加 ghost「导出工作区」。超限时 `role="alert"` 写「工作区太大，没能打包」，旁边 ghost「只导出文字」。
- `test/http.test.mjs` 的 404 清单去掉导出这一条。

先写会失败的测试，放在 `test/export-zip.test.mjs`。

甲有一页文字、一个两行的库、一个小文本文件。乙有另一页。甲 POST `{ includeFiles: true }`。读回来的条目含甲的 `pages/{id}.md`、`databases/{id}.csv`、`files/{id}/...` 和 `导出说明.txt`。Markdown 条目的正文等于 9.2 的 GET。CSV 同样。文件字节等于上传时的字节。包里没有乙的页 id，没有模板页 id，没有垃圾箱页 id。把文件的 `byte_count` 加到超过 20MiB 的场景用测试里插入的元数据完成，不真的写 20MiB 到 R2。这时 400，message 是 `Export is too large`，响应不是一个不完整的 zip。同一用户再 POST `{ includeFiles: false }` 得到 200，条目里没有 `files/`。文件名含 `../` 和斜杠时，条目名里这些字符变成 `_`。空用户得到只有说明文件的 zip。

浏览器测试放在 `test/export-zip-ui.test.mjs`。键盘点「导出工作区」。超限的那一屏能看见那句说明和「只导出文字」。`.primary` 仍是一颗。560 下这两个控件能点到。

验收句与 9.1 相同。用例数不少于 9.4 结束时的数量。

性能。20 个短页、不含文件的 zip，2 秒内返回 200。含一个 1MiB 文本文件的 zip 也要 2 秒内返回。不测 20MiB 的满包。满包只测拒绝路径。

截图。

- `zip-1280.png`。资料页能看见「导出工作区」，实心按钮仍是「新建页面」。
- `zip-dark.png`。
- `zip-560.png`。
- `zip-too-big-1280.png`。能看见「工作区太大，没能打包」和「只导出文字」。

和 Notion 的对照。Notion 的整库导出是异步邮件里的 zip。这里人点一下就下载，放不下时直接说明，并可以只要文字。不做邮件，也不做后台打包任务。

这一段不做 zip 导入，不做压缩，不做 PDF。

## 步骤 9.6 PDF 抽文本（分支 step9-pdf）

依赖是 9.5 已合进 `step9`。从更新后的 `step9` 拉出。

我选了浏览器端用已装的 `pdfjs-dist` 抽文字层，因为用户定了 PDF 不能出这套系统，而浏览器手里本来就有这份文件，预览也已经在用 pdf.js。服务端不做解析，不新增 cron，不新增 Queue，不装包。

改这些地方。

- `worker/migrations/0012_file_text.sql`，顺延规则见「数据形状」。
- `packages/dal` 增加 `markFileTextPending`、`saveFileText`、`getFileTextState`。`markFileReady` 在 PDF 变成 ready 时插入 `pending`。
- `packages/domain` 解析 POST 正文。字节上限、码位截断、空白判空都在这里，是纯函数。
- `worker/src/files.ts` 增加 `GET /api/files/{id}/text` 和 `POST /api/files/{id}/text`。
- 新增 `apps/web/src/pdf-text.ts`。输入一个 pdf.js 文档，输出纯文本。上传后和预览时共用这一个函数。逐页读，读完一页让出一次主线程，不让编辑卡住。
- `apps/web/src/files.tsx` 或上传所在的组件，在 PDF ready 之后调用它。`pdf-view.tsx` 在 `/text` 是 `none` 或 `pending` 时调用它。
- PDF 的 `state` 是 `pending` 时，用 12px 的 `--muted` 写「这份 PDF 的文字还没进搜索」。`scanned` 时写「扫描件，暂不能搜索」。`done` 之后不显示。搜索命中沿用现有的结果行。

先写会失败的测试，放在 `test/pdf-text.test.mjs`。

上传一个小 PDF。文件 GET 的 meta 键仍是原来的八个。`/text` 一开始是 `pending`。POST 一段含 `矿石全文` 的文字后变成 `done`，搜索 `矿石全文` 能命中这个文件，文件名搜索仍命中。同一份文字再 POST，结果相同，搜索行只有一条。POST 空白文字变成 `scanned`，搜不到旧文字，文件名仍能搜到。超过 1_000_000 字节是 400，状态不变。非 PDF 文件是 400。乙 GET 或 POST 甲的 `/text` 是 404，乙也不能靠搜索看见甲的文字。`worker/dist/prod.js` 和整个仓库里没有 `mineru` 字样，Worker 代码里没有对外的 `fetch`。`0 3 * * *` 的旧测试照旧。

浏览器测试放在 `test/pdf-text-ui.test.mjs`。用仓库里自带的带文字层的小 PDF 夹具上传（夹具由脚本生成，不用课本原文）。不碰服务端，浏览器自己抽完后，Cmd 或 Ctrl 加 K 能搜到夹具里的词并打开那份文件。测试期间拦截所有出站请求，除了本地 Worker 不许有别的主机。再上传一份没有文字层的夹具，能看见「扫描件，暂不能搜索」。删掉 `/text` 状态模拟旧 PDF，打开预览后变成 `done`。1280、560、深色各看。说明文字旁边仍有文件名。

验收句与 9.1 相同。用例数不少于 9.5 结束时的数量。`wrangler.jsonc` 没有配置差。`package-lock.json` 没有变化。

性能。20 页的文字夹具在浏览器里抽完并 POST 成功，要在 5 秒内。5 秒是猜测。抽的过程中在编辑器里打字不丢字。

截图。

- `pdf-pending-1280.png`。能看见「这份 PDF 的文字还没进搜索」。
- `pdf-scanned-1280.png`。能看见「扫描件，暂不能搜索」。
- `pdf-search-1280.png`。搜索结果里能看见抽出的词。
- `pdf-search-dark.png`。
- `pdf-search-560.png`。

和 Notion 的对照。Notion 会把 PDF 里的文字收进搜索，上传当时就能继续做别的事。这里同样不挡住上传。抽出的字进现有的 Cmd 或 Ctrl 加 K。不做 Notion 那种页内高亮。

后备。若浏览器抽中文夹具失败，或 20 页夹具超过 5 秒，停在红灯上，回报后再决定是否加 Worker 端 `unpdf` 定时补抽。这一段默认不加。

这一段不做 Office 抽文本，不做 OCR（等用户拍板），不调用任何外部服务。

## 步骤 9.7 验收（分支 step9-accept）

依赖是 9.6 的验收已经在 `step9-pdf` 上通过。从 `step9-pdf` 拉出。验收里发现的修正只提交在这条分支。

在这条 worktree 上独立重跑 `npm test`、`npm run build`、`node scripts/check-licenses.mjs`、`node scripts/check-design-md.mjs`。再检查 `worker/dist/prod.js` 不含 9.1 列出的那组身份词，也不含 `mineru`。用 `scripts/screenshots.mjs` 新增的第 9 步一节造数并截图。造数走公开接口。不在产品代码里加测试开关。并排图沿用 `compare-table.png` 的做法。左是 `/workspace/workbench-plan/ref/notion-ref.png`，右是该屏的 1280 图，两张图高 800，间距 12，白底。图先落在仓库的 `qa/`，再拷到 `/workspace/workbench-plan/step9-shots/`。不要改已经拷到更早步骤的清单。

截图再补这些并排图。

- `compare-history-more.png`。
- `compare-import-md.png`。
- `compare-csv.png`。
- `compare-insert-template.png`。
- `compare-zip.png`。
- `compare-pdf.png`。

安全自审写进 `/workspace/workbench-plan/step9-shots/SECURITY.md`。对着这一步的实际 diff 写。按四档归类。要改、可考虑、记下、驳回。执行时如果能开一个只读的第二意见，就开。开不了就由验收线自己填，并写明只有一条线看过。至少核对这些项。

- 别人不能 GET 或 POST 别人的 Markdown、CSV、插入模板、增量、zip、PDF 文字状态。404 的正文不带标题、格子、块文本和文件名。
- 增量名单里没有别的用户的 id。
- 导入的 HTML 和 `javascript:` 不会变成可执行节点。CSV 的 `=1+1` 不会在再导入后变成公式执行。本仓库的公式引擎不接收这格。
- zip 条目名没有用户提供的 `..` 或绝对路径。超限时响应不是半个 zip。
- 仓库和 `prod.js` 里没有 `mineru`，Worker 没有对外 `fetch`，浏览器测试里没有发往本地 Worker 以外主机的请求。
- SQL 仍只在 `packages/dal/src/index.ts` 和 `packages/dal/src/pages.ts`。新 id 都是绑定参数。
- 生产包没有测试身份入口。本步没有创建远程资源，也没有不带 `--dry-run` 的 deploy。
- 插入模板和 CSV 导入的幂等键重放不会多出块或行。PDF 文字再 POST 一次，搜索行仍是一条。
- `/text` 的 POST 只收当前用户自己的 ready PDF，字节有上限，文字只进 FTS，搜索结果里按文本显示，不当 HTML 渲染。

然后把 `step9-accept` `--ff-only` 合进 `step9`。不合 master。不推远程。

验收。上面的命令都重新通过。用例数不少于 314，且不少于 9.6 结束时的数量。清单里有的图都在 `step9-shots/`。并排图的左侧能对上参考图。`SECURITY.md` 在。`step9` 的头是这次快进的结果。报告逐条列出相对 `DESIGN.md` 的偏离。预期没有新的偏离。导入导出和插入模板继续用 ghost。PDF 说明用 `--muted` 和 12px。这些都不算偏离。

性能再跑一次 9.2 的 50 块 Markdown、9.5 的 20 页 zip、9.6 的 20 页夹具抽文本。上限仍是 2 秒。结果写进报告。不在验收里改产品代码来追这个数字，除非它真的失败。

## 风险

Worker 里打 zip。我选了单次请求里的 STORE 流式，加上 20MiB 和 200 条的上限。中央目录只留每条的偏移和名字，文件字节从 R2 流到响应。压缩、分片和 R2 暂存都更重。压缩吃 CPU。分片和 R2 暂存要清理半成品，这一步没有那张表。上限是猜测。若 1MiB 的那条性能测试失败，先减条目或减上限，不在同一轮改成 Queue。20MiB 这个数没有在本回合量过 Worker 的 CPU 时间。

PDF 抽文本跑在哪里。用户定了 PDF 不出这套系统，所以不用 MinerU 或任何外部服务。浏览器用已装的 `pdfjs-dist` 抽，服务端只收纯文本。风险是浏览器抽中文要靠 PDF 自带的 ToUnicode 表，有的 PDF 抽出来是乱码；大 PDF 抽的时候占主线程。对策是逐页让出主线程、抽失败留在 `pending` 等下次预览补抽。后备是 Worker 端 `unpdf` 定时补抽，只在验收证明不够用时才加。扫描件没有文字层，标「扫描件，暂不能搜索」，OCR 等用户拍板。

导入的安全边界。Markdown 和 CSV 都先看字节，再看块数或行数，再看列数。超了就 400，并且不建页、不加行。不导入 zip，所以没有 zip 炸弹，也没有压缩包里的路径穿越。zip 导出的名字由 id 和过滤后的文件名组成。HTML 和脚本字符串按文本进块，浏览器测试要证明没有新的 `script` 或 `img`。链接只恢复 `http` 和 `https`。CSV 的公式前缀按「已经定下来的选择」处理，导入路径不调用公式引擎。配额沿用现有的单文件 100MB 和每人 5GB，这一步不新上传字节。所有查询都带当前用户的 `user_id`。别人的 id 是 404，正文用固定的 `Not found`。

另外三条。`files.updated_at` 可能是空。增量接口把空当成 0，旧文件会排在最前。彻底删除之后增量里不再有墓碑，离线客户端可能留着已经没了的 id。这是留口的边界，写进 9.7 的记下。`page_inserts` 在块被删掉之后重放会 409，人需要换一把键再插。这比静默再插一份好。

## 工时和台北 ETA

下面都是猜测。参照的是第 8 步会话的墙钟，不是这一回合测出来的数。假设 2026-10-26 22:00 台北开工。某一段红了，后面的钟点顺延。9.1 若要补 `0011_snapshot_ready.sql`，这一段再加约 1 小时，后面全部顺延。

| 段 | 墙钟 | 台北时间 |
|---|---|---|
| 9.1 两条遗留 | 1.5 小时 | 10-26 22:00 到 23:30 |
| 9.2 Markdown 与 CSV 数据层 | 3 小时 | 10-26 23:30 到 10-27 02:30 |
| 9.3 界面和插入模板 | 3 小时 | 10-27 02:30 到 05:30 |
| 9.4 增量接口 | 1.5 小时 | 10-27 05:30 到 07:00 |
| 9.5 工作区 zip | 2.5 小时 | 10-27 07:00 到 09:30 |
| 9.6 PDF 抽文本 | 3 小时 | 10-27 09:30 到 12:30 |
| 9.7 验收 | 2 小时 | 10-27 12:30 到 14:30 |

整步大约 17 小时，收在 2026-10-27 14:30。不含等待拍板。拍板的默认已经写在每条推荐里，开工不必等。

## 这一整步不做

不做 zip 导入，不做 Notion 导出包导入，不做 HTML 或 PDF 导出，不做 `@blocknote/xl-*`。不做压缩 zip，不做 R2 上的导出任务，不做邮件。不把 Markdown 导入成对当前页的替换。不把 CSV 导入成清空再写入。不导入时新建未知属性。不复制关联和公式。不做模板按钮块。不做 Office 抽文本。不做 PDF 页内高亮。不调用 MinerU 或任何外部解析服务，不默认做 OCR。不把增量接口做成带正文的同步协议，也不覆盖 `module_records`。不提高 500 这个块上限，除非 9.1 的测试证明 201 块的单次 batch 失败，那时只加 `ready` 列，不把上限再往上抬。不把 `MAX_PAGE_SIZE` 从 50 改掉。不改垃圾箱 30 天，不改快照 30 份加 30 个台北日。不改公式的台北「今天」。不装 npm 包。不新增 D1 或 R2 绑定，不新增 Queue，不改 `compatibility_date`，不开启 Workers Logs。不跑 `wrangler login`，不跑不带 `--dry-run` 的 deploy，不把 token 写进仓库。

## 取舍

- 页面仍是 `pages` 加块行。Markdown、CSV、zip 都是边界上的读和写，不是另一套存储。PDF 是 `file_text` 的状态表，而不是在文件行上加一串布尔。这是 `principle-model-the-domain`。增量接口是 `{ kind, id, updatedAt, deleted }` 这一种形状，不按每张表各写一个响应。
- 先定块名单、CSV 列、zip 条目和任务状态，再做按钮。这是 `principle-foundational-thinking`。9.5 不开工，直到 9.2 的往返测试有结果。9.1 单独在前，因为长页恢复和历史翻页不该绑在解析器上。
- 外部字符串在路由和 `packages/domain` 的解析函数里变成块、行或拒绝。`kind` 和 `state` 只有列出的那些值。这是 `principle-type-system-discipline`，也是 `principle-boundary-discipline`。域函数不读请求，不碰环境变量。这一步没有新的 token。
- 同一把键的导入和插入得到同一批 id。PDF 文字再 POST 是覆盖写。快照在单次 batch 能成功时保持一次提交。这是 `principle-make-operations-idempotent`。多次 batch 的 `ready` 列只在 9.1 实测失败时才加，避免先写一套用不上的恢复逻辑。这是 `principle-laziness-protocol`。
- 测试看的是 GET 正文、状态码、搜索命中、zip 里的名字和字节、对话框里的句子。这是 `principle-test-behavior-not-implementation`。不断言某个内部函数被调用了几次。浏览器测试拦截出站请求，看的是有没有发往别的主机，这也是行为。
- 一段一验，失败的测试先落库。这是 `principle-sequence-verifiable-units`。zip 排在序列化之后，是为了让 zip 测试调用同一份 Markdown，而不是再抄一份。
- 菜单用白话，超限的 zip 把话说完，模板插在人找得到的页面菜单里，斜杠只是同一条路的第二处入口。这是 `principle-experience-first`。整包拒绝而不是静默少文件，也是这一条。人要么拿到包，要么看见「工作区太大，没能打包」。
- 文件 meta 不加字段，因为 `test/files.test.mjs` 锁了键的名单。文字状态走单独的 GET。`MAX_PAGE_SIZE` 不动，历史自己跟着 `nextCursor`。每分钟 cron 不跑 30 天清空。这是 `blast-radius` 里这一步安全所依赖的事实。本计划没有跑测试。这些要在对应那一段的第一次 `npm test` 里证明。证明之前算未证实。
- 每一段的活体检查写在该段里。截图最后落在 `step9-shots/`。这是 `principle-prove-it-works`。本计划没有跑这些检查。
- `architect` 要求先摆两个结构不同的方案。zip 的两个方案是流式 STORE 和 R2 暂存。PDF 按用户约束只在本系统内抽，主方案浏览器 pdf.js，后备 Worker 端 unpdf。上面已经选定，没有再开 arena。这一回合不能跑命令，也不能再写一版代码来对照。

## 未核对

没有跑 `npm test`、`git rev-parse`、`wrangler`、`node scripts/check-design-md.mjs` 和 `check-plan.mjs`。`e1203ce` 和 314 是操作者给出的，并与已读的 `runs/step8-status.md` 一致。20MiB、500 块、10 万码位、2 秒、5 秒、17 小时都是猜测。201 块的单次 `db.batch` 能不能在本地 D1 通过，要 9.1 第一次跑才知道。`pdfjs-dist` 6.4.299 抽中文 PDF 的效果没有在本回合试过。Notion 帮助中心本回合没有重开。PDF 部分已按用户 22:08 的约束改写，原 MinerU 版留在 `runs/STEP9-STEPS.mineru-orig.md`。

本回合没跑浏览器，也没跑测试。风险是 201 块的 batch 可能失败，以及 20MiB 的流式 zip 还没在 Worker 里量过 CPU。

## 实际读过的技能

- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/poteto-mode/SKILL.md`
- `/home/box/.grok/installed-plugins/ponytail-3d1ab158/skills/ponytail/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/architect/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/figure-it-out/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-sequence-verifiable-units/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-foundational-thinking/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/blast-radius/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-experience-first/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-make-operations-idempotent/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-boundary-discipline/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-model-the-domain/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-laziness-protocol/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-prove-it-works/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-test-behavior-not-implementation/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/principle-type-system-discipline/SKILL.md`
- `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/unslop/SKILL.md`
- `/home/box/.grok/skills/mineru-pdf-extract/SKILL.md`

另外读过剧本 `/home/box/.grok/installed-plugins/plugins-pstack-d54b5880/pstack/skills/poteto-mode/playbooks/multi-phase-plan.md`。它不是 SKILL.md。也读过 `/home/box/.grok/skills/mineru-pdf-extract/references/mineru-api.md`。仓库的 `AGENTS.md` 和 `DESIGN.md` 已全文读过。
