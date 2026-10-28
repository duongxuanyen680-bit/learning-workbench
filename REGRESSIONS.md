# 回归清单

每条记测试名、台北时间、根因、修法。时间取日志文件的修改时间，失败发生在该次运行结束之前。

## 9.3

测试名：`test/library-files.test.mjs`「斜杠上传留着同一段里已有的文字」。

时间：2026-10-27 05:29:22 台北。日志 `runs/accept-9.3-test.log` 写完。状态记录约 05:54 台北。

现象：整段 16154 毫秒。`waitSaved` 报 `saved keep.png,留住原文`。位置当时在 `step9-ui/test/library-files.test.mjs:392`。

根因：正文就绪时把还没保存的字收进已确认快照，保存通知不再出现。9.6 同一处「等已保存」再超时之后，9.7 用失败测试钉住这条，并在 `58936e6` 停掉这步收纳。`72a43ac` 再收窄成只保存抢在快照前的正文，不把编辑器补上的默认属性写回去。

修法：`58936e6`、`72a43ac`。当时单独复跑通过，不能当成根因。

## 9.5

日志 `runs/accept-9.5-test.log` 于 2026-10-27 09:37:02 台北写完。状态记录约 09:45。这次全量 386/389。

测试名：`test/database-formula.test.mjs`「公式点函数后预览出数字，写错时不盖掉旧公式，刷新后格子和预览一致」。

第一次：2026-10-27 09:37:02 台北。整段 31265 毫秒。`getByRole('dialog', { name: '新列' })` 等关闭超过 30000 毫秒，对话框仍开着，预览已经等到过。位置 `step9-changes/test/database-formula.test.mjs:424`。这次中间有一次预览轮询，芯片放回光标的定时器来得及先跑完，所以不是下面这一次的抢焦点。

第二次：2026-10-27 20:36:16 台北。`/tmp/step10-runs/npm-test-r1.log` 写完。404 项里 403 过。整段 31456 毫秒。`编辑加倍` 对话框里等不到 `alert`「循环引用」，`innerText` 超过 30000 毫秒。位置 `test/database-formula.test.mjs:438`。下一条 2939 毫秒通过。

根因：属性芯片的 `insert` 用 `setTimeout(0)` 把焦点拉回公式框。测试在同一轮里点芯片后立刻把焦点放到保存。定时器后到，回车打进公式框，保存没有执行，错误提示不会出现。随后单独把「同一轮点芯片再聚焦保存」写进这条测试，31862 毫秒同样等不到「循环引用」。

修法：焦点已经离开那枚芯片时，不再把光标拉回去。9.5 那次对话框一直开着，仍没有第二条相同的卡点，不另改。

测试名：`test/ui.test.mjs:108`「开关可以用 Tab 聚焦，并用空格切换」。

现象：整段 418760 毫秒。`page.goto` 打开 `#/settings` 等 `load`，报超时 30000 毫秒。下一条马上失败。

测试名：`test/ui.test.mjs:135`「开关请求失败时保持原状态并出现提示」。

现象：整段 28 毫秒。`sampleTitle` 里 `fetch failed`。Worker 已经不响应。

根因：本地 Worker 在文档 `load` 期间不再应答。9.6 查到测试进程里 Wrangler 文件监听会中途重载 Worker，请求因此失败。

修法：`feba194` 把测试里的 `WORKBENCH_DEV_WATCH` 默认关掉。418 秒比一次重载更长，不能证明这次卡死只有这一个原因。后续全量没有再出现这两条。

## 9.6

测试名：`test/library-files.test.mjs:306`「Ctrl+K 能搜到正文和文件名，Esc 之后键盘还能打字」。

时间：2026-10-27 12:14:15 台北。日志 `runs/accept-9.6-test.log` 写完。状态记录约 12:24。

现象：整段 16948 毫秒。`waitSaved` 报 `saved 特征值`。位置 `step9-pdf/test/library-files.test.mjs:306`。单独复跑该文件三次都过。

根因和修法与 9.3 相同。`58936e6`、`72a43ac`。

## 9.7

测试名：`test/editor.test.mjs:960`「内容块移至垃圾箱后，撤销能把句子请回来」。

时间：2026-10-27 14:29:50 台北。`/tmp/npm-test-9.7-green.log` 写完。这次 399 项里 397 过。

现象：整段 129933 毫秒。`打开菜单` 按钮已经可见、可点、稳定，点击动作仍超过 30000 毫秒。下一条「内容块撤销后刷新，句子还在」947 毫秒通过。

根因：没有。按钮已经在页面上，失败发生在点击动作本身。下一次全量 `/tmp/npm-test-9.7-b.log` 这条通过，验收 `runs/accept-9.7-test.log` 399/399。

修法：未修，原因是没有第二次复现，加等待盖不住一个已经稳定的按钮。

测试名：`test/templates-ui.test.mjs:427`「空白模板响应丢失后再点仍是同一个模板」。

时间：同上，14:29:50 台北。

现象：整段 30349 毫秒。第一次点击后等 `alert`「没能新建模板」超过 30000 毫秒。路由先 `fetch` 再回 500。下一条 592 毫秒通过。

根因：没有。错误提示没有出现。下一次全量和验收全量都通过。

修法：未修，原因是没有第二次复现。

## 10.1 基线

测试名：`test/database-views.test.mjs:411`「单列超过 200 张时，刚拖进去的卡片还在这一列」。

时间：2026-10-27 20:00:22 台北。日志 `runs/step10.1-baseline.log` 写完。开工说明里的时间约 20:05。提交 `72a43ac`。399 项，398 过，1 败。

现象：整段 64961 毫秒。`page.goto` 打开 `#/library/<id>` 等 `load` 超过 60000 毫秒。栈在 `openLibrary` 第 141 行。200 张卡片的拖拽断言没有执行。下一条「方向键把卡片送到屏幕外的列和日期时，值会跟着变」959 毫秒通过，Worker 没有退出。

根因：当时只看到文档 `load` 没完成。10.2a 后来抓到同一种超时里，挂住的是初始样式表，而且请求在进用户 Worker 之前就停了。10.1 这次没有请求级日志，不能改写成已经证明是同一张样式表。`worker/wrangler.jsonc` 里 `assets.run_worker_first` 为 true。这次失败停在进页，不是看板列的数据。

修法：未修，原因是断言没跑到，不能靠加长 `page.goto` 的等待当成修好。10.1 的全量若再失败一次，就停在这条上查。

## 10.2a

测试名：`test/database-views.test.mjs:634`「月历预算用尽后，拖到后面某一天的卡片仍然显示」。

第一次：2026-10-28 00:18:30 台北。日志 `/tmp/step10.2a/full-2.log` 写完。441 项里 439 过，2 败。整段 64865 毫秒。`page.goto` 打开 `http://127.0.0.1:36991/#/library/<id>` 等 `load` 超过 60000 毫秒。栈在 `openLibrary` 第 141 行，调用在第 657 行。200 行在这之前已经用接口写完。同文件下一条没有跑到这次日志的紧邻成功项；这次失败后套件继续。

第二次：2026-10-28 01:05:19 台北。日志 `/tmp/step10.2a/full-d.log`。全量跑到这条后被停掉，所以没有整次汇总。整段 116277 毫秒。`page.goto` 打开 `http://127.0.0.1:43285/#/library/<id>` 等 `load` 超过 60000 毫秒。栈相同。同文件下一条「三层筛选保存后，刷新对话框和行都还在」1167 毫秒通过。

单独复跑：同一条连续两次都过，6843 毫秒和 8250 毫秒。日历断言执行完了。

第三次：插桩全量，日志 `/tmp/step10.2a/full-instr.log`，退出码 1。441 项，439 过，2 败。这条 `duration_ms` 64848。端口 `127.0.0.1:42563`。浏览器只挂着一张请求，`/tmp/step10.2a/browser-req.log` 写的是 `PENDING 59968ms stylesheet http://127.0.0.1:42563/assets/index-BxHWBVk5.css`。失败时间戳 1793126394468。

用户 Worker 的 `fetch` 入口时间：`GET /` 在 1793126334468 到 1793126334470 返回 200。脚本 `GET /assets/index-t3HbAG5S.js` 在 1793126334481 到 1793126334482 返回 200。这 1 毫秒是函数返回，不是浏览器收完 body。之后大约 60 秒没有别的用户 Worker 请求。浏览器超时 35 毫秒之后，1793126394503 到 1793126394505，样式表才进入用户 Worker 并返回 200。Wrangler 入口日志是 `GET /assets/index-BxHWBVk5.css 200 OK (60028ms)`。这个数是 `node_modules/miniflare/dist/src/workers/core/entry.worker.js` 里 `maybeLogRequest` 的 `Date.now() - startTime`，从入口 `fetch` 开始，到 `await service.fetch` 返回为止。用户脚本只占最后 2 毫秒。

根因：还没有钉死。能确定的是，`load` 等的是初始样式表 `/assets/index-BxHWBVk5.css`。HTML 和脚本在用户 Worker 里当时已经返回。样式表请求在 Wrangler 入口和用户脚本之间停了约 60 秒，客户端一放弃才被送进用户脚本。两次历史失败的端口不同，不是同一个 Worker 进程，日志里没有崩溃。`WORKBENCH_DEV_WATCH` 默认是 0。复习路由不在 `GET /` 上。下面这些都试过，不能每次复现这 60 秒。拿着脚本 body 不读再要样式表，样式表 107 毫秒返回，六个同时拿着也不挡。同一条 HTTP/1.1 连接在脚本响应头之后再写样式表，入口记 3 毫秒。直接对 Worker 做 8 次打开，以及 20 次串行加 8 次并行，都在 400 毫秒内等到 `load`。页面里同时 `fetch` 脚本和样式表，10 次都在 15 到 19 毫秒。初始 CSS 没有字体地址。没有 service worker。Node 拿到的样式表有 `content-length: 33177`、没有 `content-encoding`。Chrome 拿到的文档是 `content-encoding: gzip`、没有 `content-length`。入口 `ensureAcceptableEncoding` 会给 `text/css` 标上 gzip 或 br。这只说明两条客户端看到的头不一样，重叠请求并没有因此挂住。

修法：未修。没有每次都失败的复现，所以没有加长 `page.goto`，没有改 `waitUntil`，没有加重试，没有改产品代码。

第二轮（2026-10-28 07:39 台北，HEAD `56aa6d2`）把同一次插桩日志里的三截时间拆开，单跑和挂住请求都没有再造出这三截。

`worker/wrangler.jsonc` 的 `assets.run_worker_first` 是 true。旁边的注释写明默认 `html_handling` 会把 `/` 映到 `index.html`，`not_found_handling: "none"` 会让这条路径在没有 Worker 时直接 404。设成 true 是为了页面和 `/api` 走同一个源。静态文件先进用户脚本，再 `assets.fetch`。这次没有改这个值。

513610 毫秒的 `PUT /api/files/.../content` 是 `test/changes.test.mjs`「甲的增量含自己的页、块和文件，不含乙的 id 和标题」里的请求 4。用户脚本 1793125697531 进、1793126211141 出，然后 200。整段测试 514209 毫秒。下一条 `POST /api/pages` 在 80 毫秒后开始。这段时间里没有第二条 HTTP 请求。上传正文是「笔记」这 6 个字节。`putContent` 在成功路径上把 body 读完才返回，提前返回的路径会 `cancel`。应用代码里没有跨请求的锁，`worker/`、`packages/`、`apps/` 里也没有 `waitUntil`。这条测试单独跑两次，407 毫秒和 361 毫秒，都过。

215963 毫秒的 `GET /api/databases/.../rows` 是请求 84，在 `test/formula.test.mjs`「empty 把空和空串当空，0 和 false 不当空」。前一条「not 的正常值、空值和类型错误」96 毫秒已经结束。84 从 1793126538429 到 1793126754392，然后 200。整段测试 216406 毫秒。前后邻居都是几毫秒，没有重叠请求。这条库在测试里只有一行。`queryDatabase` 读完就 `Response.json`。单独跑两次，242 毫秒和 189 毫秒，都过。

这两条都不是月历那次样式表卡住时还开着的请求。样式表入口大约 1793126334477 开始，比 PUT 结束晚 123336 毫秒，而且是另一个测试文件的 Worker。GET rows 比样式表进用户脚本（1793126394503）又晚 143926 毫秒。

四个没写完正文的 `POST /api/files` 挂着时，`ss` 能看到 Worker 端口上的 ESTAB。这时 `GET /assets/index-BxHWBVk5.css` 两次分别是 32 毫秒和 10 毫秒，`GET /api/me` 是 10 毫秒。没读完的请求体没有堵住样式表分派，所以没有做 `run_worker_first: false` 的对比，也没有把这个改动留在树上。

根因仍没有钉死，而且不能再写成「一个没结束的请求占住共享锁」。样式表那 60028 毫秒仍在入口 `service.fetch` 里、用户脚本还没跑、用户隔离是空的。PUT 和 GET 的分钟级时间在各自那一次用户处理函数里面，函数返回后下一条请求是毫秒级。应用路径本身没有这么长的计算。哪一个 await 没返回，这次没有稳定复现，也就没有剖面可以指到 D1、R2 或运行时。下一步要在真的又慢的那一次上，给 `fileSlot`、`storeUpload`、`markFileReady` 和 `queryDatabase` 分开计时，并且对那条样式表连接做 workerd 入口追踪。没有红的测试之前，不把静态资源改成直出。

10.1 那条 `openLibrary` 超时，以及下面的 `snapshots-ui.test.mjs:192`，表面都是 `page.goto` 等 `load`。这次插桩全量里历史对话框那条通过。那两次没有浏览器挂起列表，也没有入口 60028 毫秒这种记录。不能写成已经证明是同一张样式表，也不能写成已经证明是另一件事。

同一次全量里各失败一次、之后没有再出现的，先记下，不另改：

测试名：`test/database-formula.test.mjs:334`「公式点函数后预览出数字，写错时不盖掉旧公式，刷新后格子和预览一致」。2026-10-28 00:18:30 台北，`/tmp/step10.2a/full-2.log`。整段 31200 毫秒。`getByRole('dialog', { name: '新列' }).getByLabel('列类型')` 的 `focus` 超过 30000 毫秒。下一次全量 `/tmp/step10.2a/full-a.log` 441/441，没有再出现。插桩全量又失败一次，整段 31241 毫秒。栈在 `chooseSelect` 第 116 行，调用在第 418 行，是第二个「新列」对话框，不是这个测试开头那一次。上一条用户请求是 9 毫秒返回的 `GET .../rows`（1793126237397），下一条要到 1793126267486 才出现，中间 30089 毫秒 Worker 没有请求。这不是上面那条 216 秒的 GET。2026-10-28 07:39 台北单独跑过，2499 毫秒。没有失败，所以没有超时当刻的 trace、截图和 DOM。没有加等待。修法未修。

测试名：`test/database-table.test.mjs:200`「筛选和排序保存后，刷新菜单条件和行顺序还在」。2026-10-28 00:48:55 台北。日志 `/tmp/step10.2a/full-b.log` 写完。整段 475688 毫秒。排序按钮已经找到，`click` 等稳定超过 30000 毫秒。下一条 964 毫秒通过。没有第二次。

测试名：`test/snapshots-ui.test.mjs:192`「历史对话框能预览和恢复标题、图标、正文，没变化时不新增版本」。2026-10-28 01:05:19 台北，`/tmp/step10.2a/full-d.log`。整段 419150 毫秒。`page.goto` 等 `load` 超过 30000 毫秒。接口写入在打开页之前已经返回 200。只有这一次。

第三轮（2026-10-28 08:35 台北，HEAD `d94af77`）。没有稳定复现的失败，没有改产品代码，没有加锁，没有跑三遍全量，也没有为了交差去构建。

多出来的时间不是每一条都慢三倍。`full-2` 里通过的慢条是 `databases`「十三种属性写入后重启仍读回」416.2 秒、`snapshots`「不同内容同时保存时，刚写入的两份都能读到」401.1 秒，再加上月历 64.9 秒和公式聚焦 31.2 秒。`full-a` 里通过的慢条是 `files`「额度按 ready 和未过期的 pending 一起算，并行申请只有一条能成功」341.9 秒。同一条在 `npm-test-1` 里是 10.1 秒。`formula` 套件在快慢两次里都大约 19 秒。

02:27:02 那个 `startLocalWorker` 的日志 `/home/box/.config/.wrangler/logs/wrangler-2026-10-27_18-27-02_959.log` 在 `2026-10-27T18:27:07.884Z` 写了 `DevEnv teardown complete`，比插桩全量 02:27:40 早大约 33 秒。没有和插桩全量重叠。

四个插桩停顿窗里，Wrangler 都只在进程开头 `reloadStart` 一次，请求结束之后才 `Shutting down`。没有中途重载，也没有文件监听。`PUT` 513.6 秒和 `GET rows` 216.0 秒各自落在同一次 Worker 存活里。

短时重叠是故意的，只跑了大约 30 秒，用的是本 worktree 的两个 `startLocalWorker`，加上两个核和 700MB，不是两套 `npm test`。116 次 curl 里最大 215 毫秒，中位 32 毫秒。这段里内存 full 从 312347510 增到 312412896，大约 65 毫秒。IO full 从 431986416 增到 432029689，大约 43 毫秒。没有造出几十秒的停顿，所以没有加锁文件。这两个 Worker 和吃内存的进程在脚本 `finally` 里已经停掉。

本轮单独全量从 08:19:34 到 08:35:57 台北，日志 `/tmp/step10.2a/round3/npm-test.log`。441 通过，0 失败，0 跳过。测试运行器 `duration_ms` 741422。采样在 `/tmp/step10.2a/round3/`。两次客机一起停，压力计数对不上这段长度。

第一次 08:24:06 到 08:27:12，空 186 秒。`vmstat 1`、看门 curl、Wrangler 日志时间戳一起跳。看门打在当时返回 200 的端口上，`/api/me` 记成 timeout，耗时 185727 毫秒。内存 full 停在 312496786。IO full 从 433001591 到 433834044，大约 0.83 秒。可用内存大约 10GB。落在 `workspace zip export` 套件，套件 196393 毫秒，子测试「超过 200 条就拒绝，刚好 200 条可以导出」只有 2822 毫秒。日志 `wrangler-2026-10-28_00-24-05_423.log` 从 `00:24:06` 跳到 `00:27:12`。这段 dmesg 没有 `virtual machine fork`。

第二次 08:27:33 到 08:31:43，空 249 秒。内存 full 仍是 312496786。IO full 从 433863465 到 433863809，只增加 344 微秒。可用内存仍大约 10GB。dmesg 在结束时刻写了 `Wed Oct 28 08:31:42 2026 random: crng reseeded due to virtual machine fork`。落在 `files` 套件的启动窗口。日志 `wrangler-2026-10-28_00-27-22_214.log` 从 `00:27:32` 跳到 `00:31:45`。`reloadStart` 是这个文件自己停掉再拉起 Worker 的那几次，不在这段空档中间。

workerd 的 D 状态在采样里只闪过一两秒，没有一条 D 状态覆盖上面两段。cgroup `/sys/fs/cgroup/agent` 的 `cgroup.freeze` 是 0，`cpu.max` 是 `max 100000`。不是这个 cgroup 被冻住，也不是 CPU 配额。

带浏览器的文件进行中，本 worktree 是 workerd 2、chrome 7 到 10。套件 `ok` 时这两边都是 0，看到的有 databases（08:22:49）、files（08:31:53）、formula（08:32:14）、pages（08:34:03）、snapshots（08:35:14）、templates（08:35:42）。全量结束后没有留下本 worktree 的 workerd。别的 worktree 的 workerd 没有动。

本轮这四条都过，而且不在那两段空档里。`test/database-table.test.mjs:200` 1055 毫秒。`test/snapshots-ui.test.mjs:192` 6801 毫秒。月历那条 6951 毫秒。公式聚焦那条 1717 毫秒。没有失败，所以没有留 trace、截图或 DOM，也没有给 `fileSlot`、`storeUpload`、`markFileReady`、`queryDatabase` 加计时。

02:28 到 02:36 那次 PUT 的窗口里，dmesg 没有 `virtual machine fork`。上一行 fork 在 00:30:58，下一行在 07:18:32。不能把那 514 秒写成已经证明是同一种 fork。形态和这次一样，墙钟落在一条请求上，邻居是毫秒，没有 reload，压力计数也解释不了那么长。

修法：未修。停顿在客机外面。仓库里没有每次都红的测试可以先提交。

## 遗留

这三条不在 10.1 修。

旧 PDF 只在打开预览时补抽文本。没打开过的文件不会进搜索。见 `STEP9-FINAL.md` 的风险一节。

就绪前只改颜色不算待保存。`72a43ac` 故意不把编辑器补上的默认颜色和字重写回。只改这些属性、正文没变，不会出现待保存。

`npm ci` 之后，Wrangler 的停止顺序补丁要等下一次 `npm test` 才重新打上。补丁在 `scripts/patch-dev-stop.cjs`，由测试命令的 `--require` 写入 `node_modules`。不改锁文件。
