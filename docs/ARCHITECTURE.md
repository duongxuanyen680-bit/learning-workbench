# 代码结构

学习工作台是 Electron 桌面应用，数据存在本机 SQLite。仓库是 npm workspaces，全部用 TypeScript。这份文件说明代码放在哪、谁可以引用谁、新功能从哪里加。规则由测试执行，写错位置会在 CI 里失败。

## 一次操作怎么走

- 笔记、数据库、复习：网页请求 `/api`，桌面进程用 `workbench:` 协议接住，交给 `local-runtime`，再由 `worker` 处理、`dal` 读写 SQLite。
- 考研数据：网页请求 `/api/kaoyan/*`，桌面进程启动 Python 脚本读台账。写回直接改动当前连接的台账，之前须先核验用户另存的一份副本与它一致。
- 选目录、备份、恢复这类只有桌面有的能力：网页调用 `desktopBridge()`，经 preload 到主进程。

## 包

箭头只能朝下：一个包只能引用表里写明的包。

| 包 | 负责 | 可以引用 |
|---|---|---|
| `packages/domain` | 业务规则、数据定义、解析和校验。不读写任何东西 | 无 |
| `packages/desktop-contract` | 网页和桌面主进程之间的通道名、参数和返回类型 | 无 |
| `packages/modules` | 内置模块登记表 | domain |
| `packages/dal` | SQL 和事务。按用户返回 `UserData`，调用方碰不到 userId | domain |
| `worker` | `/api` 路由、读请求、把错误变成状态码 | domain、dal、modules |
| `packages/local-runtime` | 本机运行环境：SQLite、迁移、锁、镜像、备份、HTTP | desktop-contract、domain、dal、worker |
| `apps/desktop` | Electron 主进程、MCP | desktop-contract、domain、local-runtime |
| `apps/web` | 界面 | desktop-contract、domain |

## 网页目录

`apps/web/src` 根目录只有 `App.tsx`（组装全部页面）和 `main.tsx`（入口和样式顺序）。其余按功能分目录，目录之间同样只能朝下引用。

| 目录 | 负责 | 可以引用 |
|---|---|---|
| `platform` | 地址、下载、桌面能力、本机存储 | 无 |
| `api` | 全部网络请求，防重复提交，连续修改只存最后一次 | 无 |
| `ui` | 图标、对话框、动效、颜色变量和通用样式 | 无 |
| `pages` | 页面树、页面列表状态、标题、草稿、历史、回收站 | 前三个 |
| `files` | 上传、附件预览、PDF、离线网页展台 | 前三个、pages |
| `database` | 表格、看板等视图，单元格、列和筛选 | 前三个、pages |
| `editor` | 正文编辑器、块菜单、正文保存 | 前三个、pages、files、database |
| `library` | 笔记库列表和页面详情 | 前三个、pages、database、editor |
| `subjects` | 科目、复习列表、目标日期 | 前三个 |
| `kaoyan` | 今天、趋势、薄弱点、题库和专注复习 | 前三个 |
| `settings` | 设置、备份面板、恢复窗口 | 前三个、subjects、kaoyan |
| `shell` | 窗口外框、边栏、搜索、地址解析 | 前三个、pages、files |

首页用不到的页面在 `App.tsx` 里用 `ui/deferred` 引入，打开时才读代码。加新页面照此办理。

样式和界面放在同一个目录。`main.tsx` 里的导入顺序就是层叠顺序。改界面前先读 [DESIGN.md](../DESIGN.md)。

## 桌面主进程

`apps/desktop/src/main.ts` 只负责启动顺序、退出和把下面的模块接起来。

| 文件 | 负责 | 对外入口 |
|---|---|---|
| `workspace` | 当前打开的数据目录：打开、切换、失败时退回、关闭。所有切换在同一个队列里依次进行 | `Workspace` |
| `windows`、`window-state`、`window-health` | 主窗口和恢复窗口，位置记忆，崩溃后重载 | `Windows` |
| `editor-handshake` | 关窗或换目录前，等编辑器把正文存完 | `EditorHandshake` |
| `window-guards` | 窗口能打开什么地址、能用什么权限 | `guardWindow` |
| `desktop-ipc`、`desktop-handlers` | 网页调用桌面能力时的来源检查和实现 | `serveDesktopCalls`、`createDesktopHandlers` |
| `backup-service` | 备份、恢复、升级前保护的时机 | `BackupService` |
| `kaoyan-*`、`quick-setup` | 考研脚本的配置、运行、读取和写回 | `KaoyanService` |
| `html-registry`、`local-html-protocol`、`workbench-protocol` | 离线网页和应用自己的地址 | 各自的注册函数 |
| `mcp*`、`assistant` | 外部助手（MCP）的授权、连接配置和可调用的几个工具 | `createAssistant` |
| `diagnostics`、`recovery-log` | 错误记录和给用户看的失败说明 | `createDiagnostics` |

只有直接操作窗口、菜单和协议的文件引用 Electron，清单在边界测试里。其余文件用普通 Node 就能测。

## 原生版本

`rust/` 是同一个桌面程序的 Rust 实现，界面仍用 `apps/web`。它读写同一个数据目录，表结构和接口不变。Electron 版保留，作为对照。

| 目录 | 内容 | 对应 |
|---|---|---|
| `rust/core` | 业务规则、数据操作、接口、备份和镜像 | `packages/domain` 的服务端部分、`packages/dal`、`worker`、`packages/local-runtime` |
| `rust/desktop` | 考研题库和它的 Python 脚本、离线网页、外部助手，以及 `workbench-mcp` 程序 | `apps/desktop` 里不碰窗口的文件 |
| `rust/app` | 窗口、系统对话框和启动退出 | `apps/desktop` 里引用 Electron 的文件 |
| `rust/server` | 只给接口测试用的 HTTP 服务 | `scripts/local-worker.mjs` |

业务规则要两边一起改。规则的对照数据由 `rust/cases/` 下的脚本运行 TypeScript 实现生成。`npm run test:api:rust` 把 `test/api` 跑在 Rust 服务上。和 Electron 版有意不同的地方记在 `rust/DECISIONS.md`。

## 数据归谁写

| 数据 | 唯一写入方 | 位置 |
|---|---|---|
| 页面、块、数据库、复习、科目、附件信息 | `packages/dal` | `workbench.sqlite` |
| 附件内容 | `local-runtime/fs-object-store` | `blobs/` |
| Markdown 和 CSV 镜像 | `local-runtime/mirror` | `mirror/`，只供查看 |
| 实例占用、工作区身份 | `local-runtime/workspace-lock`、`workspace-meta` | 数据目录 |
| 备份 | `local-runtime/backup` | 备份目录 |
| 数据目录位置、窗口位置 | `desktop/data-dir`、`window-state` | 系统的应用数据目录 |
| 考研配置、离线网页登记 | `desktop/kaoyan-config`、`html-registry` | 数据目录 |
| 还没保存的正文和标题 | `web/pages/editor-save` | IndexedDB |
| 主题、边栏布局、卷种范围 | `web/ui/appearance`、`shell/sidebar`、`kaoyan/kaoyan-scope` | localStorage |

数据目录里的文件名都在 `packages/local-runtime/src/data-files.ts`。新增设置文件时加进去，备份和搬移数据目录就会带上它。恢复要另外在 `backup.ts` 的 `restoreBackup` 里写明怎么处理，不写就不会恢复出来。

## 要改什么，改哪里

| 要做的事 | 位置 |
|---|---|
| 改业务规则、长度上限、校验 | `packages/domain`，界面和服务共用同一份 |
| 加一个接口 | `dal` 写数据操作，`worker` 加路由，`apps/web/src/api` 加函数 |
| 改表结构 | `worker/migrations` 加一个迁移文件，不改已有的 |
| 加一个桌面能力 | 先在 `desktop-contract` 写通道和类型，再写主进程和网页两端 |
| 加一个数据库列类型 | `domain/properties.ts` 加类型和可用的筛选，`cells.ts` 加值的校验，`database-rows.ts` 加排序和比较，`web/database` 加单元格 |
| 改视图能存什么、筛选怎样分组 | `domain/views.ts` |
| 加一个公式函数 | `domain/formula-functions.ts` 写名字、参数个数和算法，`web/database/database-columns.tsx` 选它在说明里的分组，漏了编译不过 |
| 加一科考研写回 | `desktop-contract` 登记动作，`desktop/kaoyan-actions.ts` 写脚本和参数检查，`kaoyan_verify.py` 写怎样回读核对，`web/kaoyan/kaoyan-writeback.tsx` 加表单。提交过程在 `use-writeback.tsx`，不用重写 |
| 加一个页面 | 新建或选定功能目录，在 `platform/nav.ts` 登记地址，在 `App.tsx` 的 `PageView` 接上 |

## 机器检查的规则

`test/unit/boundaries.test.mjs`：

- 包和网页目录只引用上面两张表允许的对象，包内没有循环引用。
- SQL 只写在 `dal` 和运行时的数据库入口。网页只在 `api` 目录发请求。通道名只来自 `desktop-contract`。
- 主进程里能引用 Electron 的文件有固定清单。
- 同名的顶层声明只有一份。确实是两回事的，在 `test/helpers/duplicate-names.mjs` 写明原因。
- 没人用的导出要删掉。测试之间不照抄函数和数据，公用的放在 `test/helpers`。

其他检查：`npm run typecheck`（含未使用的变量），`npm run check-design`（设计取值和对比度），`npm run check-hygiene`（不该进仓库的文件）。

## 测试

测试按目录分组：`test/unit`、`kaoyan`、`api`、`ui`、`desktop`、`pack`。新文件放进对应目录就会运行，不用登记。`test/candidate` 只在验收安装包时运行。

`ui`、`desktop` 和 `pack` 用构建结果，先运行 `npm run build`。考研和桌面测试需要 `KAOYAN_SKILLS_REPO` 指向 kaoyan-skills 仓库。
