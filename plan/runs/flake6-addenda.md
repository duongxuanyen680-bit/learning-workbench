# 第 6 轮验收补充（12:14 台北，Muse ts 1793160854.220889 + 我核对）
1. until 用 Date.now() 截止的 helper 不止 3 个文件：templates-ui:13/15、snapshots-ui:19/21 与 35/36、backlinks-ui:13、table-scroll:16、pdf-text-ui:22（:379/:401 也用 deadline-Date.now()）、materials:10 与 :69、export-zip-ui:20、database-formula:16、import-ui:16。第 6 轮提示词只写了 3 个文件 -> 验收时 rg 核查，漏的下一轮补齐（最好抽成一个共享 helper）。
2. Date.now mock 只在浏览器页内（snapshots-ui:166 installClock、database-formula:990 都是 page.addInitScript），Node 侧 helper 换 performance.now() 不受影响；changes/export-zip/import-ui 的 "<2000ms" 计时断言属耗时检查，可一并换单调钟。
3. 下一次验收探针：until 打 测试开始->进入耗时、进入时刻双钟、退出/失败时刻；停顿探针每秒客机墙钟+CLOCK_MONOTONIC；Worker 日志与测试日志同一对钟或相对单调 elapsed；POST /api/pages 进入时刻双钟、templateId、状态码、created.id、耗时；GET /api/pages 耗时；T0–T4 带 created.id。
4. 静默 return 改提示 / CreateError 带状态码 / settleIntent 只丢 400/404/409 + 重复键毒化状态码核对，四条同一批落，不拆。
5. store.create 先合 pages+pendingTitle+改哈希、refresh 后台：等 T2/T3 证实、核调用方后再合，不随第 6 轮提前合。
6. test 7 单独记为「静默 return 路径真实存在」，不直接当 :208 的根因；:208 等带打点的挂分型。

# 12:18 台北 更正（Muse ts 1793161033.419169 追问后我 rg 全量核对，回复 ts 1793161069.147969）
- A. Node 侧 until 截止共 17 文件 19 处：templates-ui:13、snapshots-ui:19/:35、backlinks-ui:13、table-scroll:16、pdf-text-ui:22、materials:10/:69、export-zip-ui:20、database-formula:16、import-ui:16、ui:12、database-table:11、database-views:15、editor:15、csv-ui:16、library-files:43、insert-template-ui:16、polish:10（第 1 条漏了后 8 个）。
- B. Node 侧耗时断言（换单调钟）：changes:453、export-zip:242/261、import-ui:269、snapshots-ui:552、snapshots:405/428/752/757、pdf-text-ui:379/384/401/402（四处同一墙钟，一起换）。
- C. 当数据用的现在（保持墙钟，不换）：blocks:430、pages:542、changes:287、import-ui:98、csv-ui:66。
- D. 浏览器假时钟（不动）：snapshots-ui:168、database-formula:990。Node 侧假时钟零命中。
- helper 默认超时不一：10000/12000/20000，ui/materials/polish 写死 10000；抽共享 helper 时保留各自默认、文案原样、轮询间隔先列出。
- 双钟锚点：停顿探针记墙钟-单调差 + 开跑时打 run 标记请求当零点。
- 产品改动按改动分开提交；毒化前核 worker 同 key 同/不同载荷处理；busy 与 claim null 提示文案分开。

## 12:20 Muse 收口（ts 1793161146.062029）补充，第 6 轮必须照做
- 换完后 test 目录 Date.now() 剩余只许 C、D 两类；new Date(/Date.parse 已查：review:197/198/926/928、changes 解析 updatedAt、database-views:130/136 拼月标题，均 C 类，不改。
- 抽共享 helper 前列表：每个 until 的默认超时、轮询间隔（多为 40ms；materials 有 30、ui 有 400、library-files 有 800）、首次行为（目前见到都是先查后睡），抽取不改顺序、不统一默认、报错文案原样。
- pdf-text-ui:379 started 只用于 deadline/剩余/elapsed，四处（379/384/401/402）一起换 performance.now()。
- run 标记请求用无副作用现成 GET 端点，计数断言中排除；落前 rg 按请求数断言之处。
- 提交顺序：先 A（until）再 B（耗时断言），各做 rg 核对；产品侧按改动类型分提交；store.create 仍等 T2/T3。
