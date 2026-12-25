# 学习工作台

学习工作台是基于 Electron、React 19、BlockNote 与 Node 24 内置 `node:sqlite` 构建的本地原生学习软件。应用在本地直接运行全部后端与存储逻辑，不启动本地监听端口，不依赖云端部署。

## 三舱架构

主进程通过私有协议将三类学习场景隔离在同一窗口内。

| 区域 | 路由 | 能力与存储方式 |
| --- | --- | --- |
| 舱 1 笔记与数据库 | `#/`、`#/library`、`#/files`、`#/trash`、`#/subjects`、`#/review` | 提供 BlockNote 块编辑器、关系型数据库、公式列、PDF 内嵌阅读与中文全文检索。数据写入本地 `workbench.sqlite` 与 `blobs/`，防抖同步只读 `mirror/` 中的 Markdown 与 CSV 快照。启动后与每 24 小时自动清理超过 30 天的废纸篓内容。 |
| 舱 2 考研数据看板 | `#/today`、`#/trend`、`#/weak`、`#/skills` | 通过常驻 Python 只读桥 `kaoyan-bridge.py` 读取外部 `kaoyan-skills` 工作区，支持 `knownHash` 增量短路，展示今日计划、趋势热力图、薄弱点下钻与 KaTeX 题解抽屉。六类受控写回全部经白名单 CLI 执行并在写后回读模型。未安装 Python 或未配置工作区时自动降级，不影响其余两舱。 |
| 舱 3 本地 HTML 展台 | `#/html` | 登记本地单个 HTML 文件或目录，在 `local-html://<id>/...` 私有协议与 `sandbox="allow-scripts allow-same-origin allow-downloads"` 沙箱内展示。支持分组、收藏置顶、搜索、刷新、窗口内全屏与在文件管理器中定位源文件。 |

## 安全与数据目录

应用在桌面运行时遵循以下边界。

- 主进程不监听任何业务 TCP 端口。前后端通信全部走 `workbench://app` 私有协议，并按 `initiatorOrigin` 校验发起源。
- 舱 3 强制附加离线 CSP `frame-src 'self' about: blob:`，对非白名单文件后缀统一返回 `403` 且不暴露磁盘存在性，拦截跨登记项访问、路径穿越、符号链接逃逸及所有出站 `http:`、`https:`、`ws:`、`wss:` 请求。
- 窗口通过 `setWindowOpenHandler` 拒绝新开 Electron 窗口。主框架发起的 `http:` 与 `https:` 外链交由系统默认浏览器打开，禁止 `local-html://` 子框与非 `http:` 或 `https:` 协议外跳。
- 单实例锁按 `--user-data-dir` 划分。重复启动同一数据目录会唤回已有主窗口，不同目录可并行运行。
- 用户数据默认存放在 Electron `userData` 目录，Windows 路径为 `%APPDATA%\workbench`。目录指针保存在 `desktop-settings.json`，窗口尺寸与位置独立保存在 `window-state.json`。在**设置**页面可直接切换目录，或点击**迁移并更换目录**将现有数据库、附件与登记表非破坏性复制到空目录。

## 仓库结构

下表列出当前分支的主要目录与文档。

| 路径 | 说明 |
| --- | --- |
| `apps/desktop/` | Electron 主进程、预加载脚本、`workbench://` 与 `local-html://` 协议处理器、窗口状态、数据目录迁移、Python 桥接与受控写回执行器。 |
| `apps/web/` | React 19、BlockNote、KaTeX 与 `pdfjs-dist` 前端源码。 |
| `packages/local-runtime/` | 基于 Node 24 `node:sqlite` 的 `SqliteD1Adapter`、迁移器、`FsObjectStore`、静态资源加载器与 `mirror/` 只读镜像生成器。 |
| `packages/domain/`、`packages/dal/`、`packages/modules/` | 共享类型校验、持久化访问层与模块注册表。 |
| `worker/src/`、`worker/migrations/` | 复用的接口路由处理逻辑与 17 份 SQLite 迁移脚本。运行 `git ls-files "worker/migrations/*.sql"` 可核对清单。 |
| `scripts/` | 许可证检查、设计规范检查、对比度检查、桌面端测试会话与便携打包脚本。 |
| `test/` | 基于 `node:test` 与 Playwright 的接口、界面、桌面安全与打包验收测试，共 58 个测试文件。运行 `git ls-files "test/*.test.mjs"` 可核对清单。 |
| `docs/` | [本地桌面版蓝图](docs/BLUEPRINT-LOCAL-DESKTOP-V2.md) 与 [Windows 打包说明](docs/WINDOWS-PACKAGING.md)。 |
| `DESIGN.md`、`AGENTS.md` | 界面设计规范与仓库协作约束。 |

## 开发与测试

开始前安装 Node.js 24，版本定义见 `.nvmrc`。如需运行舱 2 考研看板或生成 Windows 便携压缩包，本机还需安装 Python 3.10 或更高版本。

在仓库根目录安装依赖。Windows PowerShell 如限制执行 `npm.ps1`，将命令中的 `npm` 替换为 `npm.cmd`。

```sh
npm ci
node node_modules/electron/install.js
```

若 `npm ci` 已下载 Electron 二进制文件，跳过第二条命令。

启动桌面端开发环境与运行静态门禁使用以下命令。

```sh
npm run desktop
npm run typecheck
npm run build
npm run check-licenses
node scripts/check-design-md.mjs
node scripts/check-subject-contrast.mjs
```

`npm run dev -w @workbench/web` 仅启动前端 Vite 开发服务器，不启动 Electron 或后端运行时。

运行浏览器测试前安装 Playwright Chromium。桌面端测试直接复用已安装的 Electron 二进制文件。

```sh
npx playwright install chromium
npm test
```

涉及 `kaoyan-skills` 的测试默认查找同级目录 `../kaoyan-skills`，在 Linux 容器内查找 `/workspace/kaoyan-skills`，也可通过环境变量 `KAOYAN_SKILLS_REPO` 指定仓库路径。在 Windows 上单独验证桌面端与本次回归测试可运行以下命令。

```sh
npm run build
node --test --test-concurrency=1 test/desktop-shell.test.mjs test/desktop-html.test.mjs test/desktop-data-dir.test.mjs test/desktop-fixes-regression.test.mjs
```

## 打包分发

在仓库根目录运行以下命令构建便携包。产物输出到 `.gitignore` 忽略的 `dist-pack/` 目录。

```sh
npm run pack:win
npm run pack:linux
```

- `npm run pack:win` 输出 `dist-pack/workbench-win32-x64/` 目录与 `dist-pack/workbench-win32-x64-portable.zip` 压缩包，目录内包含 `workbench.exe`。
- 打包脚本裁剪后仅保留 `zh-CN.pak`、`en-US.pak` 两份语言包与 KaTeX `.woff2` 字体，不打包 `node_modules`、Python 解释器、`kaoyan-skills` 或任何用户数据。
- 在 Windows 上运行 `node --test --test-concurrency=1 test/desktop-pack.test.mjs` 可对打包产物执行结构、冷启动与零端口监听验收。更多说明见 [Windows 打包说明](docs/WINDOWS-PACKAGING.md)。

## 分支与历史存档

- `master` 分支保留仓库迁移时的云端 Cloudflare Worker 基线。
- `feat/local-desktop` 分支承载 M0 至 M3 及 Windows 实机加固后的本地桌面版代码。
- `plan/`、`handoff/`、`HANDOFF.md` 与 `wip-scripts/` 为历史交接与诊断档案，不参与桌面应用运行。
- 禁止向仓库提交凭据、个人数据库、用户上传文件、课本原文或含私人信息的截图。
