# 与原实现的差别

Rust 后端保持原来的接口、错误文字和数据库内容。下面是有意留下的差别，都由移植者按推荐做法选定，还没有经过确认。

| 差别 | 原来 | 现在 | 状态 |
| --- | --- | --- | --- |
| 不成对的 UTF-16 代理字符 | 原样保存在 JSON 里 | 换成 U+FFFD | assumed |
| JSON 嵌套超过 512 层 | 接受 | 按格式错误拒绝 | assumed |
| 一次请求内的时钟 | 每次读取当前时间 | 请求开始时取一次 | assumed |
| 整数参数 | 以浮点数绑定，由列类型转成整数 | 直接以整数绑定 | assumed |
| 桌面外壳 | Electron | 系统自带的浏览器组件 | assumed |
| 时间字符串（工作区元数据 createdAt、锁 heartbeatAt、镜像清单 updatedAt） | `Date.parse`，也接受 `January 1, 2027`、`2027/01/01` 等写法（`workspace-meta.ts:73`、`workspace-lock.ts:84`、`mirror.ts:181`） | 只认 ISO 8601 的几种写法，手改成别的会按损坏或无效处理（`core/src/js/time.rs:12`）。解析函数已运行确认拒绝这些写法 | assumed |
| 进程退出时的工作区锁 | `process.once("exit")` 里删掉锁文件（`workspace-lock.ts:148-157`） | 只在释放或析构时删；`process::exit` 或中止会留下文件，下次启动按 PID 判断（`core/src/runtime/workspace_lock.rs:260`）。只读过代码，未运行 | assumed |
| 附件写入按路径排队的范围 | 写临时文件和改名整段排队，同一路径的删除要等整个写入（`fs-object-store.ts:96`、`workspace-files.ts:165`） | 只有改名和删除排队（`core/src/runtime/object_store.rs:101`）。只读过代码，未运行 | assumed |
| 备份结束后补删附件 | 先清空待删名单再删，删完前短暂可读，期间开始的新备份不拦（`backup.ts:105-109`） | 删完前一直不可见，期间开始新备份则留到它结束（`core/src/runtime/object_store.rs:28`、`:199`）。只读过代码，未运行 | assumed |
| 切换镜像目录期间的写请求 | 不等切换，直接返回（`index.ts:191-197`、`index.ts:241-256`） | 等旧镜像收尾、新镜像启动后才返回（`core/src/runtime/open.rs:229`、`:272`）。只读过代码，未运行 | assumed |
| 关闭后的镜像状态 | 返回最后一次状态（`index.ts:235`） | 返回空（`core/src/runtime/open.rs:257`）。只读过代码，未运行 | assumed |
| Markdown 导入的搜索索引 | 不和页面在同一个事务里写 | 和页面在同一个事务里写 | assumed |
| 一次读取由几条查询组成 | 中间不会插进写入 | 写请求之间排队，读请求不排队，中间可能提交别的写入，下次读取即一致 | assumed |
| 表格分页 | 不缓存 | 使用缓存 | assumed |
| 复习条目的字段顺序 | 读取时先 `intervalDays` 后 `status`，新建和修改时相反 | 都用读取时的顺序，值不变 | assumed |
| 测试用的 `workbench-server` 收到非 ASCII 请求头 | 正常处理 | 断开连接。正式程序不经过它 | assumed |
| 排序和汇总次序 | 按 V8 的结果 | 含 NaN 的 rollup 最小/最大值，以及 64 行以上且混有不同类型值的排序，次序可能不同 | assumed |
| 部分 `xn--` 主机名 | 按 Node 的解析结果 | 个别结果不同 | assumed |
| 括号嵌套极深 | 栈溢出 | 不再溢出 | assumed |
| CSV 导入的行时间 | 各行分别取时间 | 一次导入的各行共用同一个创建和更新时间 | assumed |
| HTML 允许文件清单的排序 | 按系统区域 | 固定按 zh 区域 | assumed |
| 考研系统错误和 JSON 错误的详情文字 | Node 的错误文字 | 与 Node 不同 | assumed |
| 考研待核对记录里的非字符串字段 | 不按损坏处理 | 按损坏处理 | assumed |
| 字段不全或类型不对的备份清单、恢复记录 | 只核对格式名、版本、摘要和文件路径，恢复记录只看版本和两个字段是否存在（`backup.ts:251`、`:502`） | 另要求每个字段齐全且类型正确，否则清单按未通过校验、记录按不存在处理（`core/src/runtime/backup.rs:213`、`externals.rs:172`）。只读过代码，未运行 | assumed |

## 桌面窗口

| 差别 | 原来 | 现在 | 状态 |
| --- | --- | --- | --- |
| 浏览器里的本机数据 | 外观、侧栏、考研范围和未保存草稿存在 Electron 的浏览器数据里 | 新程序用自己的浏览器数据，不读旧的。设置要重选一次；没存上的草稿要先在旧版里存好 | assumed |
| 菜单栏 | 有 | 没有 | assumed |
| F5 | 整个窗口都能刷新 | 焦点在图示页面里时不起作用 | assumed |
| 下载 | Electron 默认方式，会问保存位置 | 浏览器组件的默认方式，直接存进下载文件夹，不问位置。Linux 上重名时加序号，文件名里的空格换成下划线 | assumed |
| 图示页面联网 | CSP 和主进程两道拦截 | 只靠 CSP 拦下 | assumed |
| 图示页面跳转 | 主进程拦下去别的图示的跳转 | 改由放进图示网页的脚本拦下。Linux 上拦不住三种：定时刷新标签（`meta refresh`）、没放进页面的链接、封闭影子节点里的链接。跳过去只能带上网址里的内容，两个图示仍互相读不到 | assumed |
| 页面卡死或崩溃 | 当场提示继续等待、重新加载或退出 | 关窗、刷新或换库前页面 5 秒没有反应时才提示，选项相同。重新加载是在原来的窗口里换一个新页面，停在原来的地址。Linux 上页面进程崩溃后可以直接关窗。Windows 的崩溃通知要用 `unsafe`，没有接，崩溃后先显示浏览器组件自带的错误页 | assumed |
| 页面打不开 | 有提示 | 没有自己的提示 | assumed |
| 缩放比例 | 没有核对重启后是否保留 | 每次启动回到 100% | assumed |
| Linux 上的对话框 | Electron 自带 | 提示框需要系统装有 `zenity`，选文件可以改用桌面门户。没有 `zenity` 时不会弹出提示，按取消或继续等待处理。信任题库的确认框和页面卡住的提示，回车可能选中同意和重新加载，没有在真实桌面上核对 | assumed |
| Codex 配置里的无效 UTF-8 | 改写时换成 U+FFFD | 相同，保留原来的问题 | assumed |
| 窗口位置和大小 | 按工作区、外框大小记录 | 按整块屏幕、内框大小记录 | assumed |
| Windows 上确认题库的提示框 | 由系统提示框排版，没有核对长路径 | 每 40 个字符宽折一行，避免系统用省略号缩短 | assumed |
| 请求里的文件 | 流式读写 | 窗口库只能整份收发，一次请求把整个文件放进内存。附件每个不超过 100 MB，图示文件夹里的文件没有上限 | assumed |
| `WORKBENCH_LOG_API_ORIGIN` | 可用 | 去掉 | assumed |
| Windows 应用标识 | 写明 app user model id | 不写 | assumed |
| 退出时再次启动 | 第二个进程先退，旧进程退完后自己重开 | 第二个进程等旧进程退完再接着启动 | assumed |
| 数据文件夹迁移出错 | Node 的错误文字 | 文字不同 | assumed |
| MCP 参数格式不对 | 错误码 -32603 | 错误码相同，文字不同 | assumed |
| 非 Unix 系统上的授权文件和临时登记文件 | 写明权限 0600，但 Node 在 Windows 上只能改只读属性，不限制谁能读 | 不写权限。两边都沿用所在文件夹的权限，默认在 `%APPDATA%\workbench` | assumed |
| `config.toml` 的硬链接检查 | 有 | 没有 | assumed |
| 非 Unix 系统上的数据文件夹读写检查 | 有 | 不检查 | assumed |
| Codex 配置指向的程序 | Electron 加 `mcp.cjs` | `workbench-mcp` | assumed |
| Windows 上考研子进程先退出、留下自己启动的进程 | `taskkill /T` 找不到，留着 | 相同，保留原来的问题 | assumed |
| Windows 上写回命令被强行结束、台账没变 | 按普通退出码判为命令拒绝，清掉待核对记录 | 相同 | assumed |
