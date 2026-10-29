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

第四轮（2026-10-28 验收 r3，09:13–09:48 台北，起点 `d97ef9f`）。test1 全过。test2 只败模板。test3 败视图和快照。`vmstat` 空档都在 test3：09:34:20–09:37:15（175 秒，09:37:16 fork）、09:42:10–09:42:23（13 秒）、09:42:34–09:46:40（246 秒，09:46:40 fork）。test2 没有 3 秒以上的空档，也没有 fork。node 的 `duration_ms` 不含客机冻结。

测试名：`test/database-views.test.mjs:1065`「连续切换视图时，后发出的请求才是最终结果」。只在 test3。整段 565.7 毫秒。`assert.equal(stored.type, "list")` 实际是 `board`，位置第 1099 行。按套件耗时映射，墙钟大约 09:33:43，在第一段冻结之前。test1 和 test2 这条过了。

根因：读早了，不是旧的 PUT 晚到盖住新的。`persistView` 用 `tailRef` 把保存串成一条。票号已经落后就不发请求。探针把第一次 PUT 扣住时，第二次 PUT 在 2.5 秒内没有出现，放开之后才是 `list`。路由刚把列表请求推进 `bodies`、`route.continue()` 还没结束时，库存是 `board`。`continue()` 结束后再读，库存是 `list`。服务端 `replaceDatabaseView` 仍是后到覆盖，这一条路径到不了「两条 PUT 同时在飞」。没有给 PUT 加版本号。

修法：`cd3f4d0`。最后一次 PUT 的响应落地之后再读库。断言没放宽。筛选那条用同一个完成条件。

测试名：`test/templates-ui.test.mjs:208`「存成模板后原页不动，套用得到正文和没有数据行的新库」。只在 test2。整段 11107 毫秒。错误就是 `套用后的新页`，`until` 默认 10 秒，位置第 277 行。下一条 501 毫秒。test1 和 test3 这条过了。

根因：再次打开「从模板新建」时，`LibraryList` 先 `setTemplates(null)`。上一份列表会先画一帧，接着模板项被卸掉，菜单只剩「正在读取」和「新建空白模板」，直到 `/api/templates?kind=page` 回来。验收那次 `activate` 已经返回，随后 10 秒哈希仍不是新页，对得上按键打在即将卸掉的按钮上。扣住第二次列表请求时，400 毫秒内 23 次采样都看不到「周报模板ui」。不扣请求、连续开关 12 次都能进新页，所以不是创建接口稳定变慢。

修法：`dbdf5e1`。已经有列表时不再先写成 `null`，刷新回来再替换。第一次打开仍显示「正在读取」。红测试 `7a48fd8`「刷新还没回来时，已经列出的模板仍能套用」在改之前失败，错误是「刷新回来之前菜单项还在」，整段 10880 毫秒。去掉这行之后这条 600 毫秒通过，原来的套用条 1289 毫秒通过，`templates-ui.test.mjs` 8 条都过。

测试名：`test/snapshots-ui.test.mjs:422`「标题失焦的改名晚于恢复时，恢复后的标题还在」。只在 test3。整段 35457 毫秒。`openPage` 第 94 行 `page.goto` 超时 30000 毫秒，调用在第 461 行。映射墙钟大约 09:41:52–09:42:28，压在 13 秒空档上，结束在 09:42:34 那次 fork 前几秒。`snapshots` 套件的墙钟跨过这次 fork。

修法：未修。不改这条测试，不改产品代码。

第五轮（2026-10-28，起点 `a01fb8b`）。发现在 `flake5-findings.md`。打点只在脱离的工作区，补丁是 `flake5-wip.patch`。主树没有第 5 轮提交。

套用条在 30 遍里没有再出现「套用后的新页」。正常打点是 create 约 14 毫秒、refresh 约 5 到 6 毫秒，然后写 hash。30 遍里两败。一败是「存成模板连点只建一个模板」，`openPage` 超时，vmstat 空了 165 秒，算客机停顿。另一败是「空白模板响应丢失后再点仍是同一个模板」，等「没能新建模板」约 30 秒，vmstat 没有空档。CPU 加压时这条又等了约 30 秒，没有 vmfork。验收 r4 那次等 hash 的 10 秒是停顿结束之后才开始的。`until()` 用 `Date.now()` 算截止时间，客机恢复后墙钟一跳就会当场超时。node 的 `duration_ms` 看不出这段。

第六轮（2026-10-28）。按用户评审 `flake5-user-review.md`（本地 Playwright 1.63）和 Muse `flake5-muse-reply.md`、`flake5-muse-reply2.md`。提示文案用现成的「没建成」和「没能新建模板」。Muse 后一封把丢键收成 400、404、409 和被污染的重复键。408、429、5xx、网络错误、解析错误留键。

(a) `59c401c`。三个文件里的 `until()` 改用 `performance.now()`，签名和 10 秒不动。`snapshots-ui` 的 `stays()` 仍用 `Date.now()`。`activate` 仍是 focus 加 Enter，按键没有落在那个活着的菜单项上就报出落点。回到 1280 之后先等两帧再按 Escape。套用失败时附上 hash、菜单是否开着、菜单项是否禁用、有没有「没建成」。当时 `templates-ui` 8 条过，`import-ui` 4 条过，`snapshots-ui` 6 条过。

(b) `d52979a`。刷新落在聚焦和 Enter 之间、以及窄屏回到宽屏，这两条当时都是绿的。焦点仍在原节点上。没有为它们改列表 key，也没有改布局树。窄屏本来就是 CSS。

接着单独循环 30 遍，6 遍失败。报错是 `activate: 按 Enter 前目标不可用`，`focused` 为 false，节点还连着。套用条和空白模板条都会中。原因是模板列表一换，聚焦 effect 就把焦点拉回第一项。`c688c14` 先提交失败测试「模板刷新回来后焦点留在已经聚焦的后一项」，断言得到 false。`cdeb99b` 改成只在菜单打开时聚焦。下一轮 30 遍里 1 遍失败，键盘新建空白模板等「空白模板」超时，整段约 19 秒。列表刷新把按钮换掉之后，焦点掉了，又没有人把它放回去。`7abd6bb` 改成列表刷新时，焦点已经在某个菜单项上就留在那里，否则才聚焦第一项。这之后 30 遍都是 `EXIT:0`，每遍 12 条。

(c) `67dbec9` 在改产品之前失败。两次 `Idempotency-Key` 相同。`2fb04d0` 让 `createPage` 抛 `CreateError`，带上 HTTP 状态码。`store.create` 仍先等 `refresh()` 再返回，错误原样冒到 `applyTemplate`。`settleIntent` 增加 `dropKey`，默认 false，所以导入、插入、存成模板的失败留键不变。套用在 400、404、409 时丢掉键。忙或者 `claimIntent` 返回 null 时弹出「没建成」。空白模板的两处无声返回改成「没能新建模板」。`createTemplate` 仍没有状态码，500 继续留同一把键。改完后这条换键测试通过，原来的 500 留键测试也通过。

幂等键写在 `pages.create_key`。模板套用在 `packages/dal/src/pages.ts` 的 `createPage` 里，和页行放进同一次 `db.batch` 时写入。请求刚到、INSERT 之前不写。回放读活页，`deleted_at IS NULL AND database_id IS NULL`。唯一索引是 `pages_plain_create_key`（`worker/migrations/0010_snapshot_retention.sql`）。没有 TTL。页被移进垃圾箱时这列被写成 NULL。被污染的重复键是 `ValidationError`，HTTP 400。模板不存在是 404。冲突且回放失败是 409「Create key is in progress」。409 也丢键，第一击若稍后提交成功，下一击的新键可能再建成一页。浏览器里的 Map 随页面重载消失。服务端的键还在，所以同一次打开里的重试能回放，重新打开之后的新键会再建一页。batch 提交之后如果搜索索引再抛错，键已经在库里，留键的重试会回到同一页。

(d) 推迟。第 5 轮打点里 create 约 14 毫秒，refresh 约 5 到 6 毫秒，hash 紧跟着写上。没有新证据表明刷新占了可观时间。没有把新页先放进列表再后台刷新。

全量 `npm test` 446 条，446 通过，0 失败，0 跳过。基线 442，多出来的是两条焦点测试、一条换键测试、一条后一项测试。全量之后 `qa/` 已还原。

补尾（6b）把其余 Node 侧 until 截止和列出的耗时断言换成 `performance.now()`，并把套用与空白模板里忙和上一击还在处理分成两句提示，全量 447 条全过，`qa/` 已还原。

## 10.2b

测试名：`test/database-formula.test.mjs:249`「键盘设置求和后格子是手算的和，空的平均和百分比留白，刷新还在」。

第一次：2026-10-28 17:47:33 台北。日志 `/tmp/step102b-npm-3.log` 写完。499 项里 497 过，2 败。整段 31126 毫秒。`getByRole('dialog', { name: '新列' })` 等 `detached` 超过 30000 毫秒，对话框仍开着。栈在 `addRollup` 第 290 行，调用在第 306 行，是第三次汇总「求和」。前两次「平均」和「百分比」已经返回。下一条「公式点函数后预览出数字」1735 毫秒通过。

第二次：2026-10-28 18:12:36 台北。日志 `/tmp/step102b-npm-4.log` 写完。499 项里 498 过，1 败。整段 74814 毫秒。错误是 `fetch failed`。栈在 `api` 第 39 行，`addProperty` 第 70 行，调用在第 254 行，页面还没打开。下一条同一文件的预览测试 1652 毫秒通过。

根因：没有钉死在 10.2b 的科目或目标日期上。这条测试用 `.focus()` 再按 Enter，不从页首 Tab，科目侧栏按钮不在这条焦点路径上。`database-table.tsx` 的新列对话框这次没改。第一次是对话框没关，第二次是建列的接口请求直接失败，两条症状不一样。和 10.2a 记下的本地 Worker 停顿是同一类：邻居测试马上又是毫秒级。没有当次的浏览器挂起列表，不能再写成某一张样式表。

修法：未修。不加大超时，不加重试，不改旧断言，不改产品代码。同一条第二次抖动，按门槛停下，没有凑满连续三遍全绿。

2026-10-29 钉死第一次的对话框不关。`RollupFields` 在被动 effect 里才把默认目标列的 id 写进状态。受控 value 还是空字符串时，下拉已经把第一项显示成选中。`create()` 读到空 id，提示「先选对方的一列」，不发请求。求和从「计数」只走一格，这次按键之后效果经常还没跑。平均要再走一格，百分比还要在目标列上按到「数字」，那两次会先把 id 写上。改成 `useLayoutEffect`，在浏览器交还这次按键之前写入。回归测试把 React 调度推迟 400 毫秒。修前连续 3 次都是这句提示，修后连续 3 次通过。第二次的 `fetch failed` 是页面打开前的另一件事，这次没有碰到。

同几轮里只失败一次、之后没有再出现的，先记下，不另改：

测试名：`test/materials.test.mjs:139`「键盘拖动调整顺序后刷新不变」。2026-10-28 17:31:21 台北，`/tmp/step102b-npm-2.log`。499 项里 498 过。整段 10415 毫秒。`until` 报 `moved`，位置第 149 行。键盘拖动本身没有报 `dragged`。第 1 遍和第 3 遍这条是过的。科目按钮不是 `treeitem`。

测试名：`test/database-views.test.mjs:634`「月历预算用尽后，拖到后面某一天的卡片仍然显示」。2026-10-28 17:47:33 台北，`/tmp/step102b-npm-3.log`。整段 64799 毫秒。`page.goto` 等 `load` 超过 60000 毫秒。栈在 `openLibrary` 第 141 行，调用在第 657 行。第 1、2 遍这条是过的。10.2a 已经记过同一条，根因仍没有钉死。

第 1 遍 `/tmp/step102b-npm-1.log` 于 2026-10-28 17:21:45 台北写完，499 项全过。

## 遗留

这三条不在 10.1 修。

旧 PDF 只在打开预览时补抽文本。没打开过的文件不会进搜索。见 `STEP9-FINAL.md` 的风险一节。

就绪前只改颜色不算待保存。`72a43ac` 故意不把编辑器补上的默认颜色和字重写回。只改这些属性、正文没变，不会出现待保存。

`npm ci` 之后，Wrangler 的停止顺序补丁要等下一次 `npm test` 才重新打上。补丁在 `scripts/patch-dev-stop.cjs`，由测试命令的 `--require` 写入 `node_modules`。不改锁文件。

## 内嵌库换库时，迟到的视图保存写进当前库的确认配置（2026-10-28 15:36 台北，分支 `fix-ackedref`，起点 `6a59019`）

方案来自 Gemini 的分析。三份文件是 `/workspace/workbench-plan/runs/gemini-trial-reply.md`、`gemini-trial-full-code.md`、`gemini-trial-ackedref-reply.md`。Gemini 不能跑代码，下面每条都在这个工作区核实过。

测试名：`test/database-views.test.mjs:1246`「切换数据库后前一个数据库迟到的视图保存不会污染当前数据库的回退配置」。

用 hash 打开另一个资料页时，`PageSurface` 的 key 带页 id，表格卸掉。修复前这条通过，整段 896.335054 毫秒。迟到的写入落在已经卸掉的实例上，竞态测不到。改成同一页里 `editor.updateBlock` 把内嵌 `databaseBlock` 指到另一个 `placement: "inline"` 的库，同一份 `DatabaseTable` 还在。两个内嵌库可以在同一页，唯一索引 `databases_page_host` 只约束 `placement = 'page'`。

修复前失败，整段 1258.640854 毫秒。`aria-pressed` 用 `strictEqual`，实际 `'false'`，期望 `'true'`。位置 `test/database-views.test.mjs:1301`。界面停在看板，第一个库的视图类型也是 `board`。红测试单独提交 `0afd309`。

根因：`persistView` 在 `saveDatabaseView` 返回后先写 `ackedRef`，再看 `dbRef`。A 库的慢保存返回时当前库已经是 B，A 的配置进了 B 的回退。

修法：`55c46e1`。返回后先看 `dbRef`。当前库已经换了就返回，不写 `ackedRef`。同库的旧请求仍更新 `ackedRef`，票号落后才跳过界面。换库这条 889 毫秒通过。同库失败回退 616 毫秒通过。连续切换 839 毫秒通过。

测试名：`test/database-views.test.mjs:1313`「筛选保存失败后的重读期间又改视图，成功之后不再留下没能保存视图」。

Gemini 说 `catch` 里 `reloadRows` 之后没有再检查就 `setNotice`。同一库上可以复现。第一次筛选还在飞时加上第二次，第二次返回 500。回退配置的查询键和 `rowsKeyRef` 不同，`catch` 会 `await reloadRows`。重读期间改成看板并让这次保存成功。成功路径会清掉提示，过期的 `catch` 回来后又写上「没能保存视图」。视图类型不在 `viewQueryKey` 里，看板这次保存自己不重读行。重读来自失败那次的筛选回退。

`getByRole("alert").filter({ hasText: "没能保存视图" }).count()` 在修前数到 0，整段约 1092 毫秒，断言误过。探针读到 `["没能保存视图"]`。改成 `page.locator("[role=alert]").allInnerTexts()` 对 `[]` 做 `deepEqual` 之后才红。

修复前失败，整段 999.96535 毫秒。实际 `['没能保存视图']`，期望 `[]`，操作符 `deepStrictEqual`。位置第 1381 行。看板已经按下。红测试单独提交 `142c095`。

修法：`30354e0`。`reloadRows` 之后如果票号或当前库已经变了，就返回，不写 `rowsKeyRef`，也不 `setNotice`。仍是这次失败、库也没变时，提示还在。这条 866 毫秒通过。同库失败回退 826 毫秒通过。换库回退 832 毫秒通过。

Gemini 另外三处核实后不改产品代码。没有能在修复前失败的测试，所以不提交一条修前就绿的测试。

① 用 generation 挡住「切走再切回原库」。`generation` 只在 `[databaseId, attempt]` 这个 effect 里加一。切回原库之后，旧的成功 PUT 返回时 `dbRef` 又是这个库。未提交探针先扣住 A 的看板保存，切到 B 再切回 A，放开之后再让列表保存返回 500。结果是 `{"whileLoading":{"board":false,"loading":true},"table":"false","board":"true","list":"false","firstType":"board","secondType":"table"}`。界面退回看板，服务器上 A 的类型是 `board`，B 仍是 `table`。这次写入让回退和服务器一致。按 generation 跳过 `ackedRef`，回退会停在切库时读到的表格，和服务器的看板分开。`tailRef` 把保存串成一条，更新的保存要等这次处理完才发出，成功的话会再写 `ackedRef`。不改。

③ 切库 effect 没有立刻清 `desiredRef`、`ackedRef`、`rowsKeyRef`。同一探针在 B 的读取被扣住时，看板按钮不在，页面是「正在读取」。effect 同步把阶段设成 loading，视图按钮卸掉，点不到还拿着旧配置的按钮。两边读取返回后，三份 ref 在加载成功的分支写成新库的配置。不改。

④ effect 的 `.catch` 只查 `alive`。`generation` 没有第二处赋值。切库时清理函数先把 `alive` 写成 false，然后新 effect 才跑。另一支未提交探针把 A 正在飞的 `GET /api/databases/${id}`（路径要精确到库本身，避免连上 `/rows` 和 `/view`）失败掉再切到 B。「表格」随后已经按下，页面没有停在「没能读取表格」。探针接下来才报「先卡住看板保存」，因为看板点在 B 上，扣住的是 A 的视图地址。错误阶段没有粘在 B 上。`.catch` 里的 `alive` 已经挡住旧请求。不改。

`node scripts/check-design-md.mjs` 通过，33 个值。没有改 `DESIGN.md`，没有新颜色、字号、圆角或主按钮。

全量 `npm test` 449 条，449 通过，0 失败，0 跳过，0 取消。整段 478125 毫秒。基线补尾之后是 447，多出来的是上面两条。跑完 `git checkout -- qa/`，截图已还原。

`npm run build` 通过。typecheck 过，网页构建 4.79 秒，worker `wrangler deploy --dry-run` 退出码 0，上传 237.45 KiB。`node scripts/check-licenses.mjs` 退出码 0。`worker/dist` 里没有 `x-workbench-test-user`、`x-workbench-test-workspace`、`usr_test_a`、`usr_test_b`、`test-identity`、`test-main`、`x-workbench-test-now`。全量里的「生产构建产物里没有测试身份注入口」也通过。

不合并，不 push，不部署。
