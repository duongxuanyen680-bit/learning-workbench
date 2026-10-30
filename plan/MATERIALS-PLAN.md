# 「资料」模块计划（计划模式，只规划不写代码）

编写：2026-10-22 23:40；事实核对修订：2026-10-22 23:46（台北时间）｜基线：/workspace/workbench master 973d124

> 本版所有许可证、价格、限制均已现场核对，出处与核对日期见文末「附录 V：事实核对表」。核不到的标「未核实」。

## 结论（先看这里）

- **定位**：「资料」= 本软件内的类 Notion 工作区：页面树 + 块编辑器 + 数据库（多视图）+ 学习资料上传（PDF/图片/文档）。所有数据走 `forUser` 按用户隔离，驾驶舱以后直接读本库（不接真实 Notion）。
- **编辑器选 BlockNote 核心包 0.56.0（npm 与仓库 LICENSE.txt 均为 MPL-2.0；底层 Tiptap 3.x 为 MIT）**：自带斜杠菜单、块拖拽手柄、嵌套块，最接近 Notion 手感；只用 `@blocknote/core` `@blocknote/react` `@blocknote/mantine`，**不碰 `@blocknote/xl-*`**（npm 标注 `GPL-3.0 OR PROPRIETARY`，许可脚本已拒）。
- **存储**：块存 D1（每块一行 + `parent_block_id` 支持嵌套 + 分数排序键），文件存 R2，搜索用 D1 FTS5（官方文档确认支持）+ trigram 分词（本地 D1 实测可用、中文命中；线上未核实，P3 首日上线前验证），同步先留 `updated_at`/`version` 字段，不上 CRDT。
- **路线图 8 周小块**：P1–P4（第 2–5 周）为 **MVP**：页面树、块编辑器、文件上传、数据库表格视图；P5–P8 为后续：看板/日历/列表/画廊、关联汇总公式、模板/历史/反向链接、导入导出与离线。
- **第一阶段需你拍板 5 条**（见第 5 节），全部附推荐；若都按推荐，可直接开工。
- **现状缺口**（已核对 0001_init.sql）：`pages` 没有标题/图标/封面/删除标记；`blocks` 没有父块（无法嵌套）；`databases` 只有 id；`files` 无文件名/所属页。P1 需加迁移 0002 补齐（仅加列/加表，不改已有测试语义）。

## 1. Notion 核心功能清单与还原判定

来源：Notion 帮助中心 https://www.notion.com/help （Writing & editing、Databases、Views、Formulas、Relations & rollups、Templates、Page history、Trash、Import/Export、Keyboard shortcuts 各页）；开源参考见第 1.2 节。

| 功能 | Notion 行为要点 | 还原 | 阶段 |
|---|---|---|---|
| 页面树/嵌套 | 侧栏无限层级、拖拽移动、子页面即块 | 完整 | P1 |
| 块编辑器 | 一切皆块；Enter 新块、Tab 缩进成子块 | 完整 | P2 |
| 斜杠命令 `/` | 模糊搜索插入块类型、转换块 | 完整 | P2 |
| 块类型 | 文本、H1–H3、待办、项目/编号列表、折叠列表、引用、标注 callout、分割线、代码、公式(KaTeX)、表格、图片/文件/PDF/视频/音频、书签、页面链接、目录、分栏、同步块 | 前 16 种完整；分栏 P6；同步块后续 | P2/P3/P6 |
| 行内格式 | 粗斜下划删除、行内代码、颜色/背景、链接、@提及页面/日期、行内公式 | 完整 | P2 |
| 拖拽 | 块手柄 ⋮⋮ 拖动、多选块拖动、拖入侧栏 | 完整（BlockNote 自带块拖拽；侧栏用 dnd-kit） | P1/P2 |
| Markdown 快捷输入 | `#` `-` `[]` `>` ``` 等自动转换 | 完整 | P2 |
| 文件上传 | 拖入/粘贴/选择；图片、PDF 内嵌预览 | 完整 + 学习资料库 | P3 |
| 数据库 | 整页/内联数据库，每行是一个页面 | 完整 | P4 |
| 视图 | 官方 7 种：表格、看板、时间线、日历、列表、画廊、图表；另有表单 | 表格 P4；看板/列表/画廊/日历 P5；时间线/图表/表单后续（图表由驾驶舱承担） | P4/P5 |
| 属性类型 | 官方：文本、数字、单选、状态、多选、日期、公式、关联、汇总、人员、文件、复选框、URL、邮箱、电话、创建/编辑时间、创建/编辑者、按钮、ID、地点 | 人员/创建者以单用户简化；按钮、地点后续；其余完整 | P4/P6 |
| 筛选/排序/分组 | 高级筛选 AND/OR 最多嵌套 3 层、多级排序（拖动调序）、分组+子分组、视图各自保存、冻结列、侧边/居中预览打开行 | 子分组、条件着色后续，其余完整 | P4/P5 |
| 关联与汇总 | 双向关联、汇总计数/求和/平均等 | 完整 | P6 |
| 公式 | Formula 2.0 表达式语言 | 子集（算术、逻辑、文本、日期、prop()） | P6 |
| 模板 | 页面模板、数据库模板、模板按钮 | 页面+数据库模板 | P7 |
| 收藏 | 侧栏 Favorites | 完整 | P1 |
| 搜索 | Ctrl/Cmd+K 全文快速搜索 | 完整（FTS5） | P3 |
| 反向链接 | 被 @ 引用的页面显示 backlinks | 完整 | P7 |
| 历史版本 | 页面快照与恢复 | 简化：保存快照、可恢复 | P7 |
| 垃圾箱 | 软删除、30 天、恢复/彻底删除 | 完整 | P1 |
| 导入/导出 | Markdown/CSV/HTML/PDF 导出；Markdown/CSV/Notion 导入 | Markdown/CSV 双向；Notion 导出包导入后续 | P8 |
| 快捷键 | Cmd+K、Cmd+P、Cmd+/、Cmd+Shift+数字转块等 | 常用 20 个 | P2 起逐步 |
| 协作 | 多人实时、评论、权限、分享链接 | **暂不做**（单用户），只留字段 | 后续 |
| 离线/多端 | 桌面/手机端离线缓存 | 留口（version 字段 + 增量接口） | P8 |

### 1.2 开源仿制参考与许可证

| 项目 | 许可证 | 用法 |
|---|---|---|
| BlockNote core/react/mantine/shadcn（https://github.com/TypeCellOS/BlockNote） | MPL-2.0 | **采用**；xl-*（多栏、PDF/DOCX 导出、AI）为 GPL-3.0/商业，**禁用** |
| Tiptap / ProseMirror（https://github.com/ueberdosis/tiptap） | MIT | BlockNote 底层；自定义块直接用 |
| dnd-kit（https://github.com/clauderic/dnd-kit） | MIT | 侧栏页面树拖拽、看板拖卡 |
| AFFiNE（https://github.com/toeverything/AFFiNE）/ BlockSuite | AFFiNE 混合：主体 MIT，`packages/backend`、`packages/common/native` 另有许可；BlockSuite MPL-2.0 | 只参考交互与数据模型，不引入（体量过大） |
| AppFlowy（https://github.com/AppFlowy-IO/AppFlowy） | **AGPL-3.0** | **只看文档与截图，不读不抄代码** |
| Outline（https://github.com/outline/outline） | BSL 1.1（禁止做成对外的商业文档服务，非 OSI 开源） | 只参考产品设计，不用代码 |
| TanStack Table / Virtual | MIT | 表格视图、长列表虚拟化 |
| KaTeX | MIT | 公式块 |
| pdf.js（pdfjs-dist） | Apache-2.0 | PDF 内嵌预览 |
| Yjs | MIT | 后续离线/多端同步候选，MVP 不引入 |

## 2. 技术选型（每条一句）

- **编辑器**：选 BlockNote 核心包，因为它开箱就有 Notion 式斜杠菜单、块手柄拖拽和嵌套块，且 MPL-2.0 只要求修改其文件时开源，我们只调用不改，合规。
- **自定义块**：选 BlockNote `createReactBlockSpec`，因为文件/PDF/数据库内联/页面链接都能做成一等块，不用 fork 编辑器。
- **块存储模型**：选「每块一行」(`blocks` 加 `parent_block_id`、`sort_key`、`updated_at`、`version`)，因为反向链接、搜索、驾驶舱统计都能直接 SQL 查到块，不必解析整页 JSON；保存时前端按块 diff 只发变化块，一次 `db.batch` 原子写入。
- **排序**：选分数索引字符串 `sort_key`（fractional-indexing，CC0）替代整数 position，因为拖拽插入只改一行；保留原 position 列兼容。
- **单块上限**：沿用产品自设的 32KB/块，因为 D1 官方单行/单值上限是 2MB、单条 SQL 上限 100KB、每查询最多 100 个绑定参数，32KB 能让一次 batch 安全写多块；超长内容拆块或转文件。
- **数据库**：选「database 行 = 页面」（`pages.database_id` 非空即为行），属性值存 `page_properties(user_id,page_id,property_id,value_json)`，因为与 Notion 一致，行能直接打开写正文，筛选排序也能下推 SQL。
- **视图配置**：选 `database_views.config_json` 存 filter/sort/group/可见列，因为表已预留，前后端共享 domain 包里的 zod 类型校验。
- **公式**：选自写小型表达式解析器（只支持子集）在 domain 包中纯函数求值，因为前后端可共用、可单测，不引入 eval。
- **文件存储**：选 Cloudflare R2 + Worker 签名直传（预签名 PUT/分片上传），因为不经 Worker 中转大文件、免出口流量费，`files` 表已有 r2_key/status。
- **文件上限与类型**：默认单文件 100MB、白名单 MIME，服务端再校验魔数，因为防止伪造类型和撑爆额度（具体数值见待拍板 Q3）。
- **PDF 预览**：选 pdf.js，因为 Apache-2.0、浏览器内渲染，后续可加高亮批注。
- **搜索**：选 D1 FTS5 虚表（标题+块纯文本+文件名）+ `tokenize='trigram'`，因为官方确认支持 FTS5、本地 D1 已实测中文「特征值」命中、零额外服务；量大后再评估 Vectorize 语义搜索。
- **PDF 全文**：后续阶段用异步队列抽文本入 FTS（可复用 MinerU，token 只在 env），因为上传当下不阻塞用户。
- **离线/多端留口**：选每行 `version`+`updated_at`+`deleted_at`，并提供 `GET /changes?since=` 增量接口，因为将来上 Yjs 或本地 SQLite 同步时不用改表结构。
- **侧栏树/看板拖拽**：选 dnd-kit，因为 MIT、支持键盘拖拽（无障碍）。
- **表格/长列表**：选 TanStack Table + Virtual，因为无样式可完全套黑白主题与重点色。
- **样式**：沿用已定黑白主题 token + `--accent` 用户重点色，BlockNote 用其无样式/shadcn 变体覆盖，因为避免引入第二套设计语言。

## 3. 分阶段路线图（每周一小块）

工时为 Grok Build 会话估计，含测试与截图；每步结束都由我按验收标准复跑测试、构建、截图后再合并。

### MVP（第 2–5 周）

**P1 页面树（第 2 周，约 10 h）**
- 迁移 0002：pages 加 title/icon/cover/database_id/is_favorite/deleted_at/sort_key/updated_at/version；blocks 加 parent_block_id/sort_key/updated_at/version；files 加 name/page_id/created_at。
- 侧栏「资料」下无限层级页面树：新建、重命名、拖拽移动/排序、折叠、收藏、移入垃圾箱/恢复/彻底删除。
- 验收：A 用户看不到 B 的页面（沿用隔离测试）；拖拽后刷新顺序不变；防循环（不能把父页拖进子页）测试；键盘可操作树；删除父页其子页一并进垃圾箱且可整体恢复；1280/560/深色截图。

**P2 块编辑器（第 3 周，约 14 h）**
- 接入 BlockNote 核心包；文本、标题、列表、待办、折叠、引用、callout、分割线、代码、公式、表格块；斜杠菜单中文化；Markdown 快捷输入；块拖拽；行内格式与 @页面提及；自动保存（防抖 800ms、按块 diff）。
- 验收：许可脚本通过且依赖树无 xl-*；输入→刷新内容一致；嵌套 3 层往返无损；单块超 32KB 有明确提示；断网保存失败有提示不丢本地内容；常用快捷键表测试；截图。

**P3 文件上传与搜索（第 4 周，约 12 h）**
- R2 签名直传、进度条、拖入/粘贴上传；图片块、文件块、PDF 内嵌预览块；「资料库」文件列表页；Cmd/Ctrl+K 全文搜索（标题+正文+文件名）。
- 验收：本地 R2 模拟下上传→预览→删除全流程；超限和伪造 MIME 被拒；B 无法用 A 的文件 id 下载（403/404）；搜索中文关键字命中；安全自审（security-review、sharp-edges）。

**P4 数据库 · 表格视图（第 5 周，约 14 h）**
- 内联/整页数据库；属性：文本、数字、单选、多选、状态、日期、复选框、URL、邮箱、电话、文件、创建/编辑时间；表格视图增删行列、编辑单元格、打开行页面；单视图筛选（AND）、多级排序。
- 验收：属性类型逐一往返测试；1000 行虚拟滚动流畅；筛选排序保存进视图、刷新仍在；驾驶舱可通过 dal 读取数据库行（接口测试）。

### 后续（第 6 周起）

**P5 更多视图（约 12 h）**：看板（按单选/状态分组拖卡）、列表、画廊（封面图）、日历（按日期属性）；分组、AND/OR 嵌套筛选。验收：每视图拖拽改值后表格视图同步；键盘可拖。
**P6 关联/汇总/公式 + 分栏（约 14 h）**：双向关联、汇总（计数/求和/平均/最值/百分比）、公式子集、多栏布局块。验收：公式单测覆盖每个函数；关联删除一端另一端同步；循环引用报错不崩。
**P7 模板/反向链接/历史（约 10 h）**：页面与数据库模板、新建按钮选模板；反向链接面板；页面快照（每 10 分钟或手动）与恢复。验收：恢复后内容逐块一致；反链随引用增删实时更新。
**P8 导入导出与同步留口（约 10 h）**：Markdown/CSV 导入导出、整个工作区 zip 导出；`/changes?since=` 增量接口；PDF 异步抽文本入搜索。验收：导出→再导入往返无损（支持的块类型）；增量接口只返回该用户变更。
**更后**：同步块、时间线视图、PDF 高亮批注、评论、多人协作（Yjs）、Notion 导出包导入、语义搜索。

## 4. 风险

- BlockNote 版本升级可能改 API：锁定次版本，升级单独一步。
- D1 单行/单次查询限制：32KB 块上限 + 分页加载长页面（>500 块懒加载）。
- 中文 FTS 精度：trigram 对 1–2 字查询无效，用 LIKE 兜底（D1 限制 LIKE 模式 ≤50 字节，1–2 个汉字远低于此）。
- trigram 分词在线上 D1 是否可用**未核实**（官方文档只写 FTS5，未提分词器）；若不可用，退回 unicode61 + 前端二元切词写入。
- R2 本地模拟与线上差异：P3 前需你决定是否开真实 R2（涉及账号/费用，见 Q3）。

## 5. 第一阶段需你拍板（≤5 条）

1. **「资料」侧栏结构**：页面树直接放在侧栏「资料」下（推荐，像 Notion），还是「资料」只是一个入口页、树在页内？→ 推荐前者。
2. **编辑器采用 BlockNote 核心包（MPL-2.0）**：可接受吗？代价是多栏布局、PDF/DOCX 导出等 xl 功能要自己写（P6/P8）。→ 推荐接受；备选纯 Tiptap（MIT）工期 +1 周。
3. **上传额度与真实 R2**：MVP 期间先用本地模拟；上线时用你的 Cloudflare 账号开 R2。官方价（2026-10-01 更新）：标准存储每月免费 10GB、写操作 100 万次、读操作 1000 万次，出网流量免费；超出后 $0.015/GB·月、写 $4.50/百万次、读 $0.36/百万次；低频存储没有免费额度，我们不用。单文件上限推荐 100MB、总量先 5GB/用户。→ 推荐如上，开 R2 的时机等 P3 再找你确认。
4. **允许的资料类型**：推荐 PDF、图片（png/jpg/webp/gif）、Office（docx/pptx/xlsx）、Markdown/txt、音视频（mp3/mp4）；Office 先只下载不预览。→ 推荐如上。
5. **删除策略**：垃圾箱保留 30 天后自动彻底删除（含 R2 文件），与 Notion 官方「垃圾箱 30 天」一致；R2 删除操作免费。→ 推荐 30 天。

## 附录：以后再问（不影响第一阶段）

- 数据库视图是否需要时间线/图表（图表是否完全交给驾驶舱）。
- 公式要兼容 Notion 语法到什么程度。
- 历史版本保留多久、多少份。
- 是否需要分享链接/公开页面（涉及权限与安全）。
- 导入 Notion 导出包的优先级。
- PDF 全文抽取是否用 MinerU（涉及 token 额度）。
- 多人协作与评论是否进入规划。
- 手机端编辑体验要求（只读 / 完整编辑）。
- 页面图标用 emoji 还是也允许上传图片。
- 资料与「薄弱点/今天」等其他模块如何互相引用。

## 附录 V：事实核对表（核对日期均为 2026-10-22，台北时间）

| 事实 | 结论 | 实际打开的来源 |
|---|---|---|
| @blocknote/core / react / mantine 许可 | MPL-2.0（v0.56.0） | `npm view`（registry.npmjs.org）；https://raw.githubusercontent.com/TypeCellOS/BlockNote/main/LICENSE.txt |
| @blocknote/xl-* 许可 | GPL-3.0 OR PROPRIETARY（xl-multi-column、xl-pdf-exporter 已查） | npm registry；同上 LICENSE.txt；packages/xl-multi-column/LICENSE（GPL v3 全文） |
| @tiptap/core | MIT（v3.32.0） | npm registry |
| @dnd-kit/core | MIT（v6.3.1） | npm registry |
| @tanstack/react-table | MIT（v9.3.1） | npm registry |
| katex | MIT（v0.19.0） | npm registry |
| pdfjs-dist | Apache-2.0（v6.4.299） | npm registry |
| yjs | MIT（v13.6.33） | npm registry |
| fractional-indexing | CC0-1.0（v4.0.0） | npm registry |
| AFFiNE | 主体 MIT，backend/native 目录另行许可 | https://raw.githubusercontent.com/toeverything/AFFiNE/canary/LICENSE |
| BlockSuite | MPL-2.0 | https://api.github.com/repos/toeverything/blocksuite/license |
| AppFlowy | AGPL-3.0 | https://api.github.com/repos/AppFlowy-IO/AppFlowy/license |
| Outline | BSL 1.1 | https://raw.githubusercontent.com/outline/outline/main/LICENSE |
| R2 价格与免费额度 | 见第 5 节 Q3 | https://developers.cloudflare.com/r2/pricing/（页内标注 2026-10-01 更新） |
| D1 支持 FTS5 | 支持（含 fts5vocab） | https://developers.cloudflare.com/d1/sql-api/sql-statements/ |
| D1 trigram 分词 | 本地 D1（wrangler 3.114.17，兼容日期 2025-07-18）实测建表并命中中文；**线上未核实** | 本机 /tmp/ftstest 实测 |
| D1 单行/单值上限 | 2MB；SQL 语句 100KB；100 绑定参数；LIKE 模式 50 字节；免费库 500MB | https://developers.cloudflare.com/d1/platform/limits/ |
| Notion 视图类型、筛选/排序/分组 | 7 种视图；高级筛选 3 层；子分组 | https://www.notion.com/help/views-filters-and-sorts |
| Notion 属性类型 | 21 种（含按钮、ID、地点） | https://www.notion.com/help/database-properties |
| Notion 垃圾箱 30 天 | 已确认 | https://www.notion.com/help/duplicate-delete-and-restore-content |
| Notion 反向链接、版本历史 | 已确认存在 | https://www.notion.com/help/create-links-and-backlinks |
| Notion 收藏 | 已确认存在于侧栏 | https://www.notion.com/help/navigate-with-the-sidebar |
| Notion 块类型、编辑、快捷键、导入导出、公式、关联汇总、模板、搜索 | 页面可打开（200），本表的块类型细目与快捷键数目**未逐项核实** | /help/what-is-a-block、/writing-and-editing-basics、/keyboard-shortcuts、/export-your-content、/import-data-into-notion、/formulas、/relations-and-rollups、/database-templates、/search |
| Notion 历史版本保留期（按套餐） | **未核实**（/help/page-history 404） | — |
| Notion 实时协作/评论细节 | **未核实**（本期不做） | — |

## 用户拍板（2026-10-23 07:28 台北）
1. 页面树挂侧栏「资料」下。
2. 编辑器用 BlockNote 核心包（MPL-2.0），禁用 @blocknote/xl-*。
3. 上传：MVP 本地模拟，单文件 100MB，每人 5GB；真实 R2 到 P3 再确认。
4. 允许类型：PDF、图片、Office、Markdown/txt。**不含 mp3、mp4。** Office 先只下载不预览。
5. 垃圾箱 30 天后自动彻底删除（含文件）。

## 视觉基准（2026-10-23 用户定）
资料模块界面以 ref/notion-ref.png（用户 Notion「库」页截图）为对齐底子：浅灰侧栏+白正文、几乎无边框只用淡分隔线、圆角浅灰选中块、深灰无衬线字、大粗页标题、胶囊标签筛选、表格式页面列表（页面名称/上次编辑时间）、只有主按钮实心重点色。每阶段截图验收都附与参考图的并排对比。
