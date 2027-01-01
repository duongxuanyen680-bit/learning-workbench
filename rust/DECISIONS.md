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
| 表格分页 | 不缓存 | 使用缓存 | assumed |
| 排序和汇总次序 | 按 V8 的结果 | 含 NaN 的 rollup 最小/最大值，以及 64 行以上且混有不同类型值的排序，次序可能不同 | assumed |
| 部分 `xn--` 主机名 | 按 Node 的解析结果 | 个别结果不同 | assumed |
| 括号嵌套极深 | 栈溢出 | 不再溢出 | assumed |
| CSV 导入的行时间 | 各行分别取时间 | 一次导入的各行共用同一个创建和更新时间 | assumed |
| HTML 允许文件清单的排序 | 按系统区域 | 固定按 zh 区域 | assumed |
| 考研系统错误和 JSON 错误的详情文字 | Node 的错误文字 | 与 Node 不同 | assumed |
| 考研待核对记录里的非字符串字段 | 不按损坏处理 | 按损坏处理 | assumed |
| 字段不全或类型不对的备份清单、恢复记录 | 只核对格式名、版本、摘要和文件路径，恢复记录只看版本和两个字段是否存在（`backup.ts:251`、`:502`） | 另要求每个字段齐全且类型正确，否则清单按未通过校验、记录按不存在处理（`core/src/runtime/backup.rs:213`、`externals.rs:172`）。只读过代码，未运行 | assumed |
