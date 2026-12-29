<div align="center">

# 学习工作台（Learning Workbench）

把个人笔记、多维数据库、PDF 资料库、本地 HTML 复习展台，与 [kaoyan-skills](https://github.com/duongxuanyen680-bit/kaoyan-skills) 的考研 AI 刷题流收进同一个离线桌面窗口。

本地 SQLite 直连，不依赖网页与云账号，不开启本地监听端口，学习数据完全留在你自己的电脑里。

[![Version](https://img.shields.io/badge/Version-0.1.0-1f1f1f.svg)](#快速上手)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20Linux-0078d4.svg)](#快速上手)
[![Storage](https://img.shields.io/badge/Storage-Local%20SQLite%20%2B%20Markdown%20Mirror-2ea44f.svg)](#数据主权与隐私安全)
[![Companion](https://img.shields.io/badge/Companion-kaoyan--skills%2015%20Skills-orange.svg)](https://github.com/duongxuanyen680-bit/kaoyan-skills)

</div>

**学习工作台**是 [kaoyan-skills](https://github.com/duongxuanyen680-bit/kaoyan-skills) 的配套本地桌面客户端，也可以作为独立的离线学习笔记与资料管理软件使用。

如果你已经在 Codex、Antigravity、Claude Code 或 Cursor 中使用 [kaoyan-skills](https://github.com/duongxuanyen680-bit/kaoyan-skills) 批改错题、拆解真题并生成本地台账，打开学习工作台即可在一个桌面窗口里查看今日任务、趋势热力图、薄弱点下钻与 KaTeX 题解抽屉，并直接完成背词评分、专业课背诵打卡、阅读重做标记与周练卷生成。

---

## 目录

- [与 kaoyan-skills 如何配合](#与-kaoyan-skills-如何配合)
- [三大工作区](#三大工作区)
- [快速上手](#快速上手)
- [典型日常使用流](#典型日常使用流)
- [数据主权与隐私安全](#数据主权与隐私安全)
- [常见问题](#常见问题)
- [从源码运行与打包](#从源码运行与打包)

---

## 与 kaoyan-skills 如何配合

[kaoyan-skills](https://github.com/duongxuanyen680-bit/kaoyan-skills) 负责在 AI 对话里完成**深度思考与批改**（验算数学草稿、定位英语错因、批改作文、拆解命题规律），并把记录写入你的本地数据目录。**学习工作台**负责在桌面窗口里完成**日常浏览、高频写回与长期知识沉淀**，两者共享同一份 `profile.json` 与本地台账，互不覆盖。

```mermaid
flowchart LR
  subgraph AI["AI 客户端 + kaoyan-skills（15 个本地技能）"]
    S1["深度复盘与讲题：数学验算、英语精析、作文批改、命题拆解"]
    S2["本地台账目录 my-kaoyan-data（profile.json、CSV、JSON、MD）"]
    S1 --> S2
  end

  subgraph APP["学习工作台（离线 Electron 桌面窗口，零监听端口）"]
    C2["舱 2 · 考研数据看板（今日、趋势、薄弱点、题库与七类写回）"]
    C1["舱 1 · 个人笔记与数据库（BlockNote、多维表、PDF 与 mirror）"]
    C3["舱 3 · 本地 HTML 展台（离线沙箱浏览复习网页与交互卡片）"]
    C2 -- "一键复制到我的笔记" --> C1
  end

  S2 -- "常驻 Python 只读桥与 knownHash 增量刷新" --> C2
  C2 -- "经 kaoyan-skills 原生白名单 CLI 受控写回" --> S2
  S2 -. "可选登记离线网页" .-> C3
```

### 只用单文件看板与搭配学习工作台的区别

`kaoyan-skills` 自带的 `kaoyan-dashboard` 会生成单文件只读网页 `views/dashboard.html`，适合零依赖快速查看。搭配学习工作台后，高频操作不再需要切回终端或浏览器多标签页。

| 使用场景 | 仅用 `dashboard.html` 或对话窗口 | 搭配学习工作台桌面客户端 |
| --- | --- | --- |
| 日常背词与背诵打卡 | 需要回到 AI 对话或手动跑 CLI 命令 | 在题解抽屉里直接点击评分、选错因、触发首轮后回炉重测并自动写回 |
| 错题查看与复盘 | 只读预览，想长期整理需要手动复制 | 内置 KaTeX 排版与「渲染 / 源码」切换，一键将错题复制到舱 1 个人笔记 |
| 笔记、表格与 PDF 管理 | 需要另装 Notion、Obsidian 或 PDF 阅读器 | 同一个窗口内置块编辑器、关系型数据库、公式列与中文 PDF 全文检索 |
| 本地 HTML 复习网页 | 浏览器标签页散落，打开未知 HTML 存在风险 | 舱 3 展台支持分组、收藏、全屏查阅，并在断网沙箱中严格隔离 |
| 数据更新方式 | 每次改动后需要重新生成整份 HTML | 窗口切换回来自动按 `knownHash` 检测变动，未变化时跳过重载 |

---

## 三大工作区

学习工作台将三类高频学习场景隔离在同一个简洁界面中，左侧栏一键切换。

### 舱 1 · 个人笔记、多维数据库与 PDF 资料库

适合沉淀长期知识体系、课程笔记、公式卡片与电子讲义，不依赖考研科目配置。

- **块级笔记编辑器**：基于 BlockNote，支持多级页面树、拖拽排序、行内与块级 KaTeX 数学公式、反向链接、页面模板、历史版本快照与一键恢复。
- **类 Notion 多维数据库**：支持表格与看板视图、条件筛选与排序、公式列、单向或双向关联列、CSV 导入导出以及整库 ZIP 导出。
- **PDF 内嵌阅读与检索**：拖拽 PDF 即刻内嵌渲染，自动提取中文文本，输入关键词可直接定位到对应文档。
- **30 天废纸篓保护**：误删页面保留 30 天可随时还原，到期后应用自动清理过期记录与附件，避免磁盘膨胀。

### 舱 2 · 考研数据看板与受控写回

直连你的 [kaoyan-skills](https://github.com/duongxuanyen680-bit/kaoyan-skills) 数据目录，按 `profile.json` 中的启用科目自动裁剪视图，未启用的科目目录永不读取。

- **四个核心视图**：**今天**（考试倒计时、下一项任务、到期与已作答数量、各科概览）、**学习趋势**（20 周学习足迹热力图与近期变化）、**薄弱点**（按科目与错因汇总的条形图，含难词首轮作答时选的错因，点击直接筛选明细）与**技能题库**（分科检索与 KaTeX 抽屉详情）。
- **七类高频受控写回**（全部通过 `kaoyan-skills` 原生白名单脚本执行并写后回读，不绕过锁与校验）：
  1. **英语难词（`kaoyan-vocab`）**：可选错因分类（形近词、义近混淆、熟词僻义、搭配等），点击「掌握 / 模糊 / 不会」写回；首轮不熟自动进入同轮次回炉重测，切换词条或重启后仍可继续。
  2. **难词批量录入（`kaoyan-vocab`）**：在技能题库的难词页粘贴「词 词性 释义」，每行一个，核对预览后一次写入。空词库也可以直接开始。已有的词只补充释义、词性和来源，不改掌握等级、次数和复习日期。
  3. **专业课背诵（`kaoyan-major-recite`）**：提交「熟练 / 模糊 / 有问题 / 忘记」与问题描述，自动关联当日计划并校验答案版本，防止多人或并发覆盖。
  4. **英语阅读重做（`kaoyan-reading`）**：一键更新「重做已对 / 重做仍错 / 未重做」，对非单题区间记录自动提示保护。
  5. **政治错题录入（`kaoyan-politics`）**：支持直接录入已确认的诊断记录，未勾选确认时禁止写入。
  6. **数学清单写回（`kaoyan-math-review`）**：选择 `manifest` 清单文件一键提交，自动核验清单哈希与文件写锁。
  7. **本周练习生成（`kaoyan-weekly-review`）**：一键生成防剧透周复盘练习卷并立即展示在列表中。
- **全库与当前卷种**：题库混有其他卷种时，**今天**、**薄弱点**和**技能题库**可在两种口径间切换，总数、薄弱点和建议题目一起变化。没标卷种的题不计入当前卷种。**学习趋势**始终按全库统计。
- **一键转入个人笔记**：任意题解抽屉点击**复制到我的笔记**，即可保留标题、正文与数学公式块，转存为舱 1 的可编辑笔记。

### 舱 3 · 本地 HTML 离线展台

适合收纳各种自制或 AI 生成的本地 HTML 学习资料（例如知识图谱、复习计划页、公式速查表、交互背诵卡片或 `kaoyan-dashboard` 导出的离线页）。

- 支持登记单个 `.html` 文件或整个目录，自动列出目录内所有子页面。
- 支持自定义分组、收藏置顶、关键词搜索、一键刷新、窗口内全屏阅读以及在系统文件管理器中快速定位源文件。
- 每个登记项运行在独立私有协议源（`local-html://<id>/`）和受限沙箱下，页面内联脚本与相对路径样式正常生效，同时彻底阻断联网外泄和跨目录读取。

---

## 快速上手

### 第一步：启动学习工作台

- **使用 Windows 绿色便携包（免安装）**：将 `workbench-win32-x64-portable.zip` 解压到任意文件夹，进入带版本号的目录，双击 `workbench.exe` 启动。首次使用前请读[试用说明](docs/TRIAL-GUIDE.md)（如需自行从源码打包，见文末[从源码运行与打包](#从源码运行与打包)）。
- **选择数据目录**：首次打开时会弹出「选择数据目录」提示。点击**使用默认目录**（Windows 默认位于 `%APPDATA%\workbench`），或点击**选择其他目录**把笔记库放到你习惯的硬盘位置。之后随时可在**设置**页面更换或迁移目录。

> 未连接考研数据时，首页提供**新建笔记**、**文件库**和**网页展台**。这些功能无需安装 Python。按 `Ctrl + K` 搜索笔记和文件，也可以输入工作台页面名称，用上下方向键选择后按回车跳转。

**调整侧栏**　点击顶栏的侧栏按钮或按 `Ctrl + \` 切换展开和收起。默认收起为图标栏，点击侧栏底部的**自定义**可改为完全隐藏，也可以勾选常用入口、拖动手柄调整组内顺序。键盘操作时，聚焦手柄，按空格拿起，用上下方向键移动，再按空格放下。

点击分组标题可单独折叠。布局保存在本机，隐藏入口不会删除内容。要还原布局，点击**自定义 → 恢复默认 → 保存**。

### 第二步：连接 kaoyan-skills（考研用户推荐）

只需三步即可把 [kaoyan-skills](https://github.com/duongxuanyen680-bit/kaoyan-skills) 接入舱 2 看板。

1. **确认本机环境**：安装 Python 3.10 或更高版本（支持官网安装版、虚拟环境及 Microsoft Store 商店版）。
2. **初始化你的考研数据目录**：按 [kaoyan-skills 快速开始](https://github.com/duongxuanyen680-bit/kaoyan-skills#快速开始) 克隆技能仓库，并在仓库**外部**初始化个人数据目录（以下以数一、英一、408 为例，数学二 / 数学三 / 英语二 / 文科组合请按需替换参数）：

   ```bash
   git clone https://github.com/duongxuanyen680-bit/kaoyan-skills.git
   python -B kaoyan-skills/scripts/init_workspace.py --dir ./my-kaoyan-data \
     --subjects math,vocab,reading,writing,politics,major \
     --math-exam 数学一 --english-exam en1 --major-name 408 --with-dashboard --set-default
   ```

3. **在学习工作台中绑定路径**：打开左侧**设置**，找到**考研数据（受控写回）**卡片并填写：
   - **`profile.json` 路径**：选择刚才生成的 `my-kaoyan-data/profile.json`。
   - **`kaoyan-skills` 仓库目录**：选择克隆下来的 `kaoyan-skills` 根目录。
   - **自定义 Python 路径（可选）**：默认留空会自动探测本机 Python；若使用特定虚拟环境或 Conda，可手动选择具体的 `python.exe`。
   - 点击**预览路径**，核对各科和周练目录，再点**确认路径并保存**。首次绑定、换库或重启后默认只读，可以浏览题库和复制笔记。请只选择可信的脚本和 Python 解释器。连接后，打开工作台会直接进入**今天**。

4. **如需写回，先核验独立副本**。停止其他工具的写入，把考研工作区完整复制到独立位置。如果原资料在工作区外，请把启用科目的台账和周练一并复制进去，只修改副本 `profile.json` 的 `paths` 指向副本内的文件。回到原工作区的设置，核对 Python、科目路径和考试日期，点**选择并核验独立副本**，选择副本的 `profile.json`。校验文件内容并从副本重读题库后，本次连接才可写回。请保留副本并定期更新。

5. **遇到“结果待核对”时不要重复提交**。在设置中点**核对原台账**。应用只会查找原操作的结果。未确认前写回保持关闭，请保留原库、副本和操作编号。详见[考研写回与验收记录](docs/KAOYAN-WRITEBACK.md)。

### 第三步：把本地 HTML 资料收进展台（可选）

1. 在左侧栏点击**展台**。
2. 点击右上角**登记文件**（单个 `.html`）或**登记目录**（多页面文件夹）。
3. 按需填写分组或点击**收藏**置顶，点击**全屏**进入沉浸式阅读。

---

## 典型日常使用流

下面是一条将 [kaoyan-skills](https://github.com/duongxuanyen680-bit/kaoyan-skills) 与学习工作台结合的日常复习节奏：

在题目详情中选择**专注复习**可以收起列表。焦点在题目上时，按空格核对答案，按左右方向键切题。切题不会自动评分。按 `Esc` 退出专注，再按一次关闭详情。切换专注布局会保留当前条目的展开状态和已输入的错因。

**学习足迹**支持切换近 7 天和多周视图。选择日期可查看当天有记录的科目和周复盘。多周视图中，左右键切换周，上下键切换日期。各科概况的折线显示各自近 14 天的变化，纵向刻度因科目而异。

1. 在**今天**点**开始复习**，先回忆再点**查看答案**。难词评为「模糊」或「不会」后，点**回炉重测**继续同一轮复习。没回炉的词会列在**今天**，到下一个复习日之前都可以继续，不重复计首轮次数，也不改复习日期。专业课计划进度只统计已完成的计划项。
2. **白天刷题与深度讲评**：遇到卡壳的数学题、阅读长难句或作文草稿，直接发给挂载了 `kaoyan-skills` 的 AI 助手完成独立验算、错因诊断并入库。
3. **随时切回工作台复核**：切回学习工作台窗口时，舱 2 自动按内容摘要静默检测更新，最新错题与统计数字即时同步，无须手动重启。
4. 在**薄弱点**按章节或错因展开题目清单。打开题解，点**复制到我的笔记**保存独立副本。打开笔记后可以点**返回题库**继续复习。
5. **周末防剧透自测**：在**技能题库**点击**生成本周练习**，一键产出不含解析剧透的周复盘练习卷，检验本周掌握情况。

---

## 数据主权与隐私安全

### 笔记保存与草稿恢复

编辑后会立即显示“未保存”。正文停止输入 800 毫秒后提交，切页、刷新、换库和正常退出会提前提交。看到“已保存”时，当前正文已写入资料库。镜像有单独的更新状态。

- 保存失败时，先留在原页重试。也可以比较两版内容，或将草稿另存为 JSON。单块超过 32 KB 时，先另存原文，再分成多个块。单次本地提交最多处理 2,000 个块操作，整个请求最多 40 MB。
- 看到“已保留本地草稿”后，可以选择“保留草稿并允许离开”。重开同一资料库的原页会显示草稿写入时间。资料库中的版本已变化时，先比较并另存，再把需要的内容合入当前版本。
- 草稿保存在当前设备的应用用户目录中，按工作区、目录和页面区分。独立备份、迁移和镜像只包含已提交的数据。换机、升级或清除应用数据前，请保存或另存草稿。强制结束进程时，只能恢复已经写入磁盘的部分。
- 复制普通页面时，正文、内联库、行和单元格一起提交，附件仍引用原文件。整页数据库和含嵌套库的行暂不支持整页复制。若还原或清理会移除内联库、页面历史或其他页面仍需使用的附件，工作台会暂停该操作。垃圾箱中的受保护项目也会保留。

### 本地存储与访问控制

- **零云端绑定，零监听端口**：所有笔记、数据库、PDF 与考研记录全部留在本地磁盘。应用内部通过私有协议 `workbench://app` 通信，运行时不监听任何本地 TCP 端口。
- **自动生成可读镜像，拒绝格式锁定**：舱 1 在保存 SQLite 数据库（`workbench.sqlite`）的同时，会在数据目录下防抖维护只读 `mirror/` 文件夹（纯 Markdown 笔记与 CSV 表格快照）。你可以随时用 Obsidian、VS Code 或任意文本工具直接检索，也可以喂给外部 AI 技能做只读参考。
- **一键无损迁移目录**：想把学习资料搬到另一块硬盘或备份盘时，在**设置**页面的**数据目录**卡片点击**迁移并更换目录**，选择一个空目录即可将数据库、附件与展台清单完整复制过去，旧目录文件保持原样不删除。
- **严格隔离边界**：
  - 同一数据目录受单实例锁保护，重复启动只唤回已有窗口，防止并发写入损坏数据库。
  - 舱 3 本地 HTML 展台强制离线 CSP，拦截全部外网请求（包括 `http:`、`https:`、`ws:`、`wss:`），屏蔽 `.env`、`.sqlite`、`.txt` 等非白名单后缀，且无法访问你的笔记或考研接口。
  - 主窗口中的 `http:` 与 `https:` 外链交由系统默认浏览器打开，禁止静默弹出不受控窗口。

---

## 常见问题

**不准备考研、也不安装 `kaoyan-skills`，可以单独用学习工作台吗？**
可以。不配置考研目录时，舱 1（笔记、数据库、PDF）与舱 3（本地 HTML 展台）的全部功能正常运行，不会报错。

**已经配置了 `kaoyan-skills`，工作台里的改动会影响原数据格式吗？**
不会。舱 2 所有写回都直接调用你本机 `kaoyan-skills` 仓库里的官方脚本，严格遵守原有的文件锁、版本号校验与 CSV / JSON 结构，写回后你照常可以在 AI 对话里无缝继续复盘。

**Windows 上提示找不到 Python 怎么办？**
先确认本机安装了 Python 3.10 或更高版本。如果你把 Python 安装在虚拟环境或非标准目录，打开**设置**页面的**考研数据（受控写回）**卡片，点击**选择 Python** 手动指定真实的 `python.exe` 即可（Windows 下不支持选择 `.bat` 或 `.cmd` 批处理脚本）。

**更换电脑或重装系统怎么备份我的学习资料？**
在**设置**页面的**备份与恢复**卡片把备份位置改到移动硬盘，再点击**立即备份**。换机后点击**从其他位置恢复**，选择备份和一个空目录即可。登记的网页文件和 `kaoyan-skills` 个人数据目录（如 `my-kaoyan-data/`）不在备份内，需要另行复制。覆盖范围、自动备份和回退方法见[备份与恢复](docs/BACKUP-RESTORE.md)。

**为什么窗口顶部在 Windows 上默认隐藏了菜单栏？**
为了给阅读与笔记留出更大空间，Windows 默认启用自动隐藏菜单栏。按下键盘 `Alt` 键即可呼出中文菜单（文件、编辑、视图、窗口），常用快捷键（复制粘贴、刷新、缩放、全屏）始终有效。

---

## 从源码运行与打包

如果你希望直接运行最新源码、自己构建便携包或参与开发，环境要求为 **Node.js 24**（见 `.nvmrc`）；如需运行舱 2 或打包 Windows 便携 zip，还需本机提供 **Python 3.10+**。

在仓库根目录执行（Windows PowerShell 如限制脚本执行，将命令中的 `npm` 替换为 `npm.cmd`）：

```sh
# 1. 安装依赖（npm ci 不会自动下载 Electron 二进制文件，需补跑第二条；esbuild@0.25.12 的 allowScripts 提示属正常警告）
npm ci
node node_modules/electron/install.js

# 2. 直接启动桌面客户端
npm run desktop

# 3. 构建 Windows 或 Linux 绿色便携包（输出至 dist-pack/）
npm run pack:win
npm run pack:linux
```

- `npm run pack:win` 生成 `dist-pack/workbench-win32-x64/`（含 `workbench.exe`）与压缩包 `dist-pack/workbench-win32-x64-portable.zip`，并附 `.sha256` 摘要。包内含提交号、校验清单和试用说明，同一提交重复构建的内容相同。打包产物自动裁剪冗余语言包（仅保留 `zh-CN.pak` 与 `en-US.pak`）与冗余字体（仅保留 KaTeX `.woff2`），不包含 `node_modules`、Python、`kaoyan-skills` 或任何用户数据。
- 运行静态门禁与分层测试（Windows PowerShell 中将 `npm` 替换为 `npm.cmd`）：

```sh
npm run check-hygiene
npm run check-licenses
npm run check-design
npm run build
npm run test:unit
npm run test:kaoyan
npm run test:api
npm run test:ui
npm run test:desktop
npm run pack:win
npm run test:pack
npm run test:candidate   # 仅 Windows，须先提交改动再打包
```

各验收项的状态见[试用验收](docs/TRIAL-ACCEPTANCE.md)。

涉及 `kaoyan-skills` 的测试默认读取同级目录 `../kaoyan-skills`，也可通过环境变量 `KAOYAN_SKILLS_REPO` 指定路径。测试截图与临时产物默认写入系统临时目录并在结束后自动清理；如需保留排查，可设置 `WORKBENCH_KEEP_TEST_ARTIFACTS=1`，或通过 `WORKBENCH_TEST_ARTIFACTS_DIR` 指定输出目录。

<details>
<summary>仓库目录与设计文档索引</summary>

| 路径 | 说明 |
| --- | --- |
| `apps/desktop/` | Electron 主进程、预加载脚本、`workbench://` 与 `local-html://` 协议处理器、窗口状态、数据目录迁移、Python 只读桥及受控写回执行器 |
| `apps/web/` | React 19、BlockNote、KaTeX 与 `pdfjs-dist` 前端界面 |
| `packages/local-runtime/` | 基于 Node 24 `node:sqlite` 的本地存储适配层、`FsObjectStore`、迁移器与 `mirror/` 只读镜像生成器 |
| `packages/domain/`、`packages/dal/`、`packages/modules/` | 共享数据模型校验、持久化访问层与模块注册 |
| `worker/src/`、`worker/migrations/` | 复用的接口路由逻辑与 17 份 SQLite 迁移脚本 |
| `scripts/`、`test/` | 打包脚本、许可证与设计规范门禁，以及 60 个自动化测试套件 |
| [docs/BLUEPRINT-LOCAL-DESKTOP-V2.md](docs/BLUEPRINT-LOCAL-DESKTOP-V2.md) | 本地原生工作台架构蓝图与三舱隔离设计 |
| [安全写入与故障恢复](docs/SAFE-WRITES.md) | 处理文件占用、镜像更新失败和启动故障，预览脱敏日志 |
| [docs/WINDOWS-PACKAGING.md](docs/WINDOWS-PACKAGING.md) | Windows 便携包与可选安装包构建说明 |
| [DESIGN.md](DESIGN.md) | 界面视觉与交互设计规范 |

</details>
