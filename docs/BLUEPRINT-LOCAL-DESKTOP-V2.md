# 原生本地学习工作台项目蓝图书（v2 · 方案一）

> 基于 `learning-workbench`（`master` `e6ce869`）与 `kaoyan-skills`（`main` `7acc854`）源码实查重构后的开工蓝图：Electron 原生桌面壳、零重写复用 SQLite 本地化底座、三舱分立架构、本地 HTML 展台、分阶段验收与风险护栏。
>
> 修订日期：2026-12-24（UTC+8）

---

## 一、核心结论与定位

**定位**：一款双击启动、离线运行、彻底摆脱浏览器标签页和命令行黑框的**原生桌面学习工作台**（Electron）。面向终端用户的本地数据目录运行，内部采用**三舱分立**设计，同时承载：

1. **本地笔记、Notion 级自定义数据库与 PDF 库**：零重写吃下 `learning-workbench` 现有全部核心能力与 528 条测试。
2. **`kaoyan-skills` 全科可视化与受控交互**：以独立只读/受控写回舱承接 `profile.json` 指向的用户各科纯文本数据，不破坏 `kaoyan-skills` 作为唯一真相源的边界。
3. **本地 HTML 资料展台**：在工作台内安全加载并渲染用户本机任意 `.html` 资料（复习计划、二级结论、离线看板、双轴分析报告等），无需切回外部浏览器。

**已拍板决策**：

| 决策项 | 结论 | 依据 |
| --- | --- | --- |
| **仓库策略** | 在 `learning-workbench` 上新建分支（如 `feat/local-desktop`）直接改造 | 源码级实查估算原仓库复用率约 **90%**（`packages/domain` ~6.6k 行 100% 复用、`packages/dal` ~6.9k 行 100% 复用、17 个 SQL 迁移 100% 复用、`apps/web` ~16k 行 >90% 复用、`worker/src` 路由 ~85% 复用、528 条测试 ~95% 复用），保留完整提交历史与回归基线远优于另起新仓 |
| **数据目录归属** | 完全归属最终用户本地，严禁写死开发者路径或随包固化数据 | 默认落盘于系统标准用户数据目录（如 Electron `app.getPath("userData")`），并在首次启动/设置页支持通过系统原生目录选择器切换到用户自定义的本地目录；与安装包目录严格解耦 |
| **桌面容器选型** | 采用 Electron（而非纯原生 GUI 或 Tauri 2） | `learning-workbench` 有近 1.5 万行 TypeScript 后端（`domain` + `dal` + 路由），Electron 主进程原生运行 Node.js 可实现零重写进程内调用；Tauri 2 会引入 Rust 重写或 Rust + Node + Python 三运行时负担；纯原生 GUI 无法承载 BlockNote / PDF.js 与任意本地 HTML 渲染 |

---

## 二、总体架构与数据流

```mermaid
flowchart TB
    subgraph Desktop["Electron 原生桌面应用 (apps/desktop)"]
        UI["渲染进程: apps/web (React 19 + BlockNote + 数据库视图 + KaTeX + PDF.js)"]
        ProtoApp["主协议 workbench://app/* (主进程 in-process)"]
        ProtoHtml["隔离协议 local-html://entryId/* (沙箱 iframe 只读)"]
        Main["主进程调度器"]
    end

    subgraph Runtime["共享纯 Node 运行时 (packages/local-runtime)"]
        Handler["原 worker/src 路由 (handler / pages / databases / files / blocks / review)"]
        DAL["原 packages/dal (~7000 行零重写) + 17 个 SQL 迁移"]
        D1Shim["SqliteD1Adapter (~100 行, node:sqlite) + FsObjectStore (~60 行)"]
        Mirror["异步只读镜像器 (pageToMarkdown / databaseToCsv)"]
    end

    subgraph Skills["kaoyan-skills 桥接层"]
        PyBridge["Python 桥接 (dashboard_core + M3 受控写回脚本)"]
    end

    subgraph UserDisk["用户本地磁盘目录 (按用户配置定位)"]
        NoteDir["用户工作台目录: workbench.sqlite + blobs/ + mirror/"]
        SkillDir["用户 kaoyan-skills 目录: profile.json + 各科 CSV/JSON/MD"]
        HtmlDir["用户登记的本地 HTML 文件与目录"]
    end

    UI -->|"fetch /api/* & /api/kaoyan/*"| ProtoApp
    UI -->|"沙箱内嵌展示"| ProtoHtml
    ProtoApp --> Main
    ProtoHtml -->|"白名单根目录只读"| HtmlDir
    Main -->|"/api/* (笔记/数据库/PDF)"| Handler
    Handler --> DAL --> D1Shim <--> NoteDir
    DAL -.->|"保存后防抖导出"| Mirror --> NoteDir
    Main -->|"/api/kaoyan/*"| PyBridge
    PyBridge <-->|"M2 只读 / M3 受控调脚本"| SkillDir
```

**四条架构铁律**：
1. **零重写保资产**：保留 `packages/dal` 与 17 个 D1 SQL 迁移，只写一层薄的 `SqliteD1Adapter`（已在本地 Node v24.18.0 `node:sqlite` 上实测 17 个迁移及 `search_fts USING fts5(..., tokenize='trigram')` 零修改一次性通过）。
2. **零端口进程内通信**：桌面端通过 Electron `protocol.handle("workbench", ...)` 直接把前端 `fetch("/api/...")` 转成标准 Web `Request` 喂给 `worker/src/handler.ts`，不监听 `localhost` 端口，规避端口冲突与本地代理/防火墙干扰。
3. **三舱严格隔离**：`kaoyan-skills` 数据不伪装成虚拟 `PageBlock` 或 `DatabaseDetail` 混入 `packages/dal`；本地 HTML 运行在独立跨源协议下，严禁接触工作台 `/api/*`。
4. **AI Agent 互通不建孤岛**：工作台 SQLite 里的笔记和自定义数据库在保存后防抖镜像导出为只读 `.md` / `.csv` 到 `mirror/`，确保用户外部 AI Agent 可随时读取工作台笔记参与复盘。

---

## 三、相对 v1 蓝图的 6 处关键纠偏

| 维度 | v1 蓝图（已废弃） | v2 蓝图（本方案） | 解决的真实痛点 |
| --- | --- | --- | --- |
| **产品形态** | 命令行起 Node HTTP + 外部浏览器 | Electron 原生窗口 + `protocol.handle` 无端口 | 真正摆脱浏览器和终端黑框，双击即用 |
| **`packages/dal` 与迁移** | 砍掉迁移，从零重写近 90 个 `UserData` 方法 | 保留 7k 行 DAL + 17 个 SQL 迁移，仅写 ~100 行 D1 适配层 | 砍掉 80% 返工，528 条回归测试零打碎 |
| **`kaoyan-skills` 呈现** | 强塞进 BlockNote 页面和 `database-table.tsx` | 独立 `/api/kaoyan/*` 舱 + 轻量只读 Markdown/KaTeX 渲染器 | 避开 `apps/web` 无只读模式与 `markdown.ts` 不支持 `$`/`$$`/表格/四级标题的硬伤 |
| **刷新与路径口径** | Node 侧轮询 mtime 再冷启 Python | 路径发现与 `input_hash` 增量校验 100% 委托 `dashboard_core` | 杜绝双套路径发现逻辑与冷启管道卡顿 |
| **本地 HTML 资料** | 未纳入架构 | 一等公民「本地 HTML 展台舱」+ 独立沙箱协议 | 复习计划、二级结论、驾驶舱、分析报告全部内置浏览 |
| **自由笔记与 Agent 互通** | 笔记锁死在私有库，Agent 读不到 | SQLite 为写权威，防抖导出只读 `mirror/`（`.md`/`.csv`） | Agent 复盘与出题时可直接读取工作台笔记 |

---

## 四、三大功能舱设计

### 舱 1：本地笔记、自定义数据库与 PDF 库
- **完整保留的能力**：页面树、收藏、垃圾箱（30 天留存清理）、BlockNote 0.56 块编辑、16 种列类型数据库、表格/看板/日历视图、嵌套筛选排序、Relation/Rollup/Formula、模板、反向链接、版本快照、PDF 内置浏览与 `pdfjs-dist` 文本抽取 + FTS5 trigram 全文检索。
- **用户数据目录结构**（位于用户选择的路径或默认 `userData` 下）：
  ```text
  <user-workbench-data>/
  ├── workbench.sqlite          # WAL 模式，PRAGMA foreign_keys = ON
  ├── blobs/                    # 本地 ObjectStore，替代 R2 存放上传文件与 PDF
  ├── html-registry.json        # 本地 HTML 展台登记清单（文件/文件夹、分组、收藏）
  └── mirror/                   # 自动生成的只读镜像，供外部 AI Agent 读取
      ├── README.md             # 注明为只读镜像，勿直接修改
      ├── pages/                # pageToMarkdown 导出（增强输出 $$ 块级公式）
      └── databases/            # databaseToCsv 导出
  ```
- **原有 `review` / `subjects` 处理**：保留在 `packages/dal` 与路由中不删（维持 528 条测试完整）；UI 侧栏按用户是否绑定 `kaoyan-skills` 配置自动切换默认展示入口。

### 舱 2：`kaoyan-skills` 可视化与交互舱
- **独立 API 前缀**：
  - M2（只读）：`GET /api/kaoyan/status`、`GET /api/kaoyan/model`、`POST /api/kaoyan/refresh`
  - M3（受控写回）：`POST /api/kaoyan/actions/vocab-grade`、`POST /api/kaoyan/actions/major-feedback`、`POST /api/kaoyan/actions/reading-redo`、`POST /api/kaoyan/actions/politics-upsert`、`POST /api/kaoyan/actions/weekly-build`
- **数据口径**：直接复用 `kaoyan-skills/skills/kaoyan-dashboard/scripts/dashboard_core`（`resolve_config`、`collect_data`），遵循其 4 级配置发现顺序（显式指定 / `KAOYAN_PROFILE` / 工作区 `profile.json` / 活动指针），严格遵守 `enabled_subjects` 范围控制与 `disabled` / `unavailable` / `empty` / `ok` 四态语义。
- **界面视图**（严格遵循 `DESIGN.md`：浅灰侧栏 `#f7f7f5` + 白底 `#ffffff` + 单一用户重点色 `--accent` + 线性细图标，禁止无规范渐变和 emoji）：
  - **今日**：已排计划 / 确实到期 / 建议复盘 + 复习雷达 + 动态启用科目卡片（考试倒计时仅在 `exam_profile.exam_date` 配置时显示）。
  - **趋势**：连续学习天数、20 周足迹热力图、各科近 14 天变化（数学明确标注快照日期分布）。
  - **薄弱点**：按科目与分母口径展示构成横条，点击条项直接下钻到技能题库对应的精确 `members` 明细集合。
  - **技能题库**：按启用科目分 tab 展示表格/卡片视图、多条件筛选排序、关键词与正文检索、周复盘防剧透练习与冷却释放日。
- **详情与笔记联动**：采用独立的轻量只读 Markdown + KaTeX 组件渲染题干/深讲/答案（吸收 `kaoyan-dashboard` 已验证的行内 `$`、块级 `$$`、表格、四级标题及渲染/源码切换逻辑）；提供**「复制到我的笔记」**按钮，按需单向复制进舱 1 的 BlockNote 页面进行自由二次整理。
- **优雅降级**：未安装 Python 或未绑定 `profile.json` 时，舱 2 显示清晰的配置引导（支持原生弹窗选择 `profile.json`），不影响舱 1 和舱 3 独立使用。

### 舱 3：本地 HTML 展台舱
- **能力**：
  - 支持登记**单个 `.html` 文件**（如 `考研驾驶舱.html`、复习计划页、分析报告）或挂载**本地目录**（自动列出目录下全部 `.html`，如数学二级结论目录、`kaoyan-dashboard` 的 `views/` 目录）。
  - 支持侧栏分组、收藏置顶、搜索过滤、页面内刷新、一键在资源管理器中定位源文件、窗口内全屏阅读。
- **安全隔离边界（硬约束）**：
  - 独立注册跨源自定义协议 `local-html://<entryId>/<relPath>`，通过 `<iframe sandbox="allow-scripts allow-same-origin allow-downloads">` 渲染。
  - 每个登记项独立 `<entryId>` host，彼此隔离且与 `workbench://app` 不同源；主进程对所有 `/api/*` 请求校验 `Origin`（或拒绝非 `workbench://app` 发起方），确保任意本地 HTML 无法读取或篡改工作台 SQLite 数据。
  - `local-html://` 处理器严格校验规范化路径落在登记项白名单根目录内（防 `..` 路径穿越与符号链接逃逸），仅支持 `GET`/`HEAD` 只读访问，天然支持同目录相对 JS/CSS/图片/字体（如 `stamp.js`）。

---

## 五、现有代码取舍与新增模块矩阵

| 模块 | 处置 | 具体改造说明 |
| --- | --- | --- |
| `packages/domain`（~6.6k 行） | **保留** | 原样复用；仅在 M2 补充 `pageToMarkdown` 对 `mathBlock`/`mathInline` 的 LaTeX 输出以完善 `mirror/` |
| `packages/dal`（~6.9k 行） | **保留** | **零重写**，直接运行于 `SqliteD1Adapter` 之上 |
| `worker/migrations`（17 个 SQL） | **保留** | 移入 `packages/local-runtime/migrations`（或原路径引用），启动时按版本表顺序幂等执行 |
| `worker/src` 路由层（`handler`/`pages`/`blocks`/`databases`/`files`/`review`/`http`） | **轻改复用** | 移入共享包供桌面主进程和测试服共用；仅替换 `files.ts` 中 2 处 CF 专属 API：`crypto.subtle.timingSafeEqual` → `node:crypto` 的 `timingSafeEqual`，`FixedLengthStream` → 普通流字节计数器 |
| `worker/src/prod.ts`、`test-main.ts`、`wrangler.jsonc`、`identity.ts` | **砍掉** | 移除 `wrangler` 与 `workerd` 依赖；单用户本地模式固定 `DEFAULT_USER_ID`（测试专用重置端点保留在独立测试入口中） |
| `packages/modules` | **按测试需求保留/精简** | 若现有测试覆盖模块开关路由则先保留最小实现，不破坏测试计数 |
| `packages/local-runtime` | **新增** | ① `SqliteD1Adapter`（~100 行，封装 `node:sqlite`，严格对齐 `all`/`first`/`run`/`meta.changes` 与原子事务 `batch`）；② `FsObjectStore`（~60 行）；③ 迁移器；④ 本地静态资源 `Fetcher`；⑤ 仅用于测试的 ~40 行 `node:http` 适配壳；⑥ 防抖 `mirror/` 导出器 |
| `apps/desktop` | **新增** | Electron 主进程 + preload：`workbench://` 协议注册、`local-html://` 沙箱协议、系统原生文件/目录选择器、用户目录切换、Python 桥接子进程管理、打包配置 |
| `apps/web` | **保留 + 扩展** | 保留全部现有页面/编辑器/数据库/搜索/PDF；在 `nav.ts` 与侧栏扩展三舱导航，新增舱 2（技能可视化）与舱 3（HTML 展台）视图，通过 `check-design-md` 与对比度检查 |
| `test/`（528 条测试） | **保留并切换底座** | 替换 `scripts/local-worker.mjs` 改为拉起 `packages/local-runtime` 测试壳，保留 `{ origin, pause, resume, stop }` 契约；新增 Electron E2E 冒烟与安全隔离测试 |

---

## 六、关键技术细节与风险应对

| 技术点 / 风险 | 具体落地方案 |
| --- | --- |
| **D1 适配层行为一致性** | `packages/dal` 强依赖两处语义：① `written.meta.changes` 用于乐观锁冲突、删除存在性及迁移计数；② `db.batch([...])` 的整批原子性。适配器须在 `batch()` 中显式包 `BEGIN IMMEDIATE ... COMMIT`、任一异常即 `ROLLBACK`，并逐句返回 `{ results, success: true, meta: { changes, last_row_id } }`。打开连接即执行 `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;` |
| **Windows 原生依赖与编译坑** | 优先选用内置 Node ≥ 22.14 的 Electron 版本（如 Electron 35+）直接使用内置 `node:sqlite`，避开 `better-sqlite3` 的 Windows C++ 编译工具链与 ABI 重编问题，同时零新增许可证风险；若实测目标 Electron 版本中 `node:sqlite` 存在兼容缺陷，以 `better-sqlite3`（MIT）作为明确回退 |
| **自定义协议与 `pdfjs-dist` 兼容** | 在 `app.whenReady()` 前通过 `protocol.registerSchemesAsPrivileged` 将 `workbench` 声明为 `standard: true, secure: true, supportFetchAPI: true, corsEnabled: true, stream: true`，保证 `window.location.origin === "workbench://app"`，使 `api.ts`、`pdf.worker.min.mjs`、`/pdfjs/cmaps/`、`/pdfjs/standard_fonts/` 全部零修改正常工作 |
| **Python 桥接性能与跨平台编码** | 主进程维护轻量常驻 Python 桥接子进程（UTF-8 行协议 JSON-RPC，窗口退出时干净终止，崩溃自动重启），按 `dashboard_core` 的 `input_hash` 判断是否变更，支持窗口重新获得焦点时自动静默检查刷新，不冷启子进程、不在 Node 侧重复实现路径解析 |
| **Windows 路径、中文与只读保护** | 所有路径交由 Python `pathlib` 与 Node `path.resolve` 规范化处理；Python 子进程强制 `PYTHONUTF8=1` 与 `stdout/stderr` UTF-8；M2 验收中对 `kaoyan-skills` 数据目录运行前后全文件做 SHA-256 断言，保证零写入 |
| **双写冲突与未完成事务** | M2 严守只读，遇到 `.manifest-pending.json`、`.grade-pending` 等半成品事务按 `dashboard_core` 规则仅在界面告警不自动修复；M3 写回严格调用技能原生 CLI（继承 `.store.lock`、`expected_version`、幂等键与冷却校验），绝不直接改 CSV/JSON |
| **开源许可证与合规门禁** | Electron 及前端依赖均遵守 `scripts/check-licenses.mjs`（禁用 GPL/AGPL/SSPL 与 `@blocknote/xl-*`）；打包工具链新增依赖同步纳入许可证检查 |

---

## 七、分阶段实施路线图与硬验收标准

### M0：拆云端底座，落 `packages/local-runtime`（优先解除历史阻塞）
- **任务**：建立 `packages/local-runtime`（`SqliteD1Adapter` + `FsObjectStore` + 迁移器 + 静态资源 Fetcher + 测试 HTTP 壳）；清理 `files.ts` 中 2 处 CF 专属 API；切换 `scripts/local-worker.mjs` 并移除 `wrangler`/`workerd`。
- **硬验收**：
  - 无 `wrangler` 依赖下 `npm run typecheck`、`npm run build`、`npm run check-licenses` 全部通过；
  - 进程中无 `workerd`；
  - 原有 528 条测试在新 SQLite 底座上**连续 3 遍全量零失败、零作废、零断言放宽**。

### M1：Electron 原生桌面壳 + 本地 HTML 展台舱（正式摆脱浏览器）
- **任务**：新建 `apps/desktop` 接通 `workbench://app` 进程内协议与用户数据目录选择/切换；实现舱 3（单文件与目录登记、`local-html://` 跨源沙箱协议、收藏与刷新）；补全桌面端 Playwright (`_electron`) 冒烟测试与跨源安全测试。
- **硬验收**：
  - 双击或单命令启动独立桌面窗口，无 `localhost` 监听端口；
  - 笔记编辑、数据库多视图与公式、PDF 上传与全文检索、切换目录及重启后数据完整持久化；
  - 可直接在工作台内打开 `考研驾驶舱.html`、复习计划 HTML、二级结论 HTML 且相对资源正常加载；
  - 安全测试通过：HTML 展台内脚本尝试请求 `workbench://app/api/*` 或遍历 `../` 全部被拦截。

### M2：接通 `kaoyan-skills` 可视化舱 + 笔记 Markdown 镜像（全功能日常可用版）
- **任务**：实现 Python 常驻桥接（导入用户已安装的 `kaoyan-skills` / `dashboard_core`）；在 `apps/web` 按 `DESIGN.md` 实现舱 2「今日 / 趋势 / 薄弱点 / 技能题库」只读视图、独立 KaTeX Markdown 详情抽屉及「复制到我的笔记」；实现舱 1 `mirror/` 防抖只读导出。
- **硬验收**：
  - 同一用户 `profile.json` 下，各科数量、状态（`ok`/`empty`/`unavailable`/`disabled`）、告警与 `dashboard.py inspect --format json` 逐项一致；
  - 完整浏览所有视图前后，用户 `kaoyan-skills` 目录全文件 SHA-256 零变化，未启用科目目录零访问；
  - 完全断网下数学公式、PDF、HTML 展台全部正常渲染；
  - 新建/修改工作台笔记和数据库后，`mirror/` 自动更新且不含 BOM（UTF-8）；
  - 通过 `check-design-md.mjs`、`check-subject-contrast.mjs` 及浅色/深色/560px 窄屏截图检查。

### M3：受控写回 + 桌面安装包分发
- **任务**：在舱 2 开放高频受控写回（难词评级 `review.py grade-batch`、专业课背诵 `review.py feedback --expected-version`、阅读重做 `stats.py update-redo`、政治 `politics.py upsert`、数学 `local_store.py --manifest`、周练生成）；接入打包流程输出 Windows 安装包与便携版。
- **硬验收**：
  - 所有写回仅经技能原生脚本执行，写回后自动回读校验并刷新界面；版本/锁冲突时拒绝覆盖并明确提示；
  - `kaoyan-skills` 的 `verify_repo.py --scope all` 与工作台全量测试全部通过；
  - 打包后的 `.exe` 在无开发环境/无终端窗口的干净用户目录下正常冷启动、引导建库并完整运行。

---

## 核对基线与参考仓库

- `learning-workbench`（`master` `e6ce869`）：https://github.com/duongxuanyen680-bit/learning-workbench
- `kaoyan-skills`（`main` `7acc854`）：https://github.com/duongxuanyen680-bit/kaoyan-skills
