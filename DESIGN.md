---
version: alpha
name: Workbench m3
description: 学习工作台 m3 风格。苹果式的浅灰边栏和白色正文，黑白底，唯一可自定义的重点色，弹簧动效。颜色和动效变量在 apps/web/src/ui/tokens.css，其余取值在同一目录和各功能目录的样式里。
colors:
  page: "#ffffff"            # --page 正文底
  side-bg: "#f5f5f7"         # --side-bg 侧栏、顶栏
  card: "#f5f5f7"            # --card 卡片面
  hover: "#e8e8ed"           # --hover 悬停、选中块
  line: "#e5e5ea"            # --line 分隔线
  text: "#1d1d1f"            # --text 主文字，深灰不是纯黑
  muted: "#636366"           # --muted 次文字
  ink: "#000000"             # --ink 只作重点色默认值，不用于文字
  select: "rgba(29, 29, 31, 0.12)"  # --select 文字选区
  float-bg: "#ffffff"        # --float-bg 弹层面
  track: "#aeaeb2"           # --track 开关关闭时的轨道、面板把手
  scrim: "rgba(0, 0, 0, 0.28)"  # --scrim 弹层后面的遮罩
  accent: "{colors.ink}"     # --accent 用户可改，#rrggbb
  on-accent: "#ffffff"       # --on-accent 自动黑/白，保证对比度
  dark-page: "#161617"
  dark-side-bg: "#1f1f21"
  dark-card: "#232325"
  dark-hover: "#323235"
  dark-line: "#38383a"
  dark-text: "#f5f5f7"
  dark-muted: "#aeaeb2"
  dark-select: "rgba(255, 255, 255, 0.16)"
  dark-float-bg: "#29292b"
  dark-thumb: "#5a5a5e"
  dark-track: "#636366"
  dark-scrim: "rgba(0, 0, 0, 0.5)"
  dark-on-accent: "#000000"
  subject-brown: "#6b3e22"
  subject-red: "#b42318"
  subject-orange: "#9a3412"
  subject-yellow: "#7a4e00"
  subject-green: "#1b5e20"
  subject-blue: "#1d4e89"
  overdue: "#9f1239"
  dark-subject-brown: "#e2b089"
  dark-subject-red: "#ffb4ab"
  dark-subject-orange: "#ffb68a"
  dark-subject-yellow: "#f5d067"
  dark-subject-green: "#8fd49a"
  dark-subject-blue: "#a8c7fa"
  dark-overdue: "#ffb3c0"
typography:
  display:
    fontFamily: "{fonts.sans}"
    fontSize: 34px
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: -0.02em
  title:
    fontFamily: "{fonts.sans}"
    fontSize: 16px
    fontWeight: 600
    lineHeight: 1.4
  body:
    fontFamily: "{fonts.sans}"
    fontSize: 15px
    fontWeight: 400
    lineHeight: 1.65
  nav:
    fontFamily: "{fonts.sans}"
    fontSize: 14px
    fontWeight: 400
  caption:
    fontFamily: "{fonts.sans}"
    fontSize: 12px
    fontWeight: 400
    lineHeight: 1.4
  numeric:
    fontFamily: "{fonts.sans}"
    fontSize: 15px
    fontFeature: '"tnum"'
fonts:
  sans: '-apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans CJK SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", "Noto Sans SC", sans-serif'
rounded:
  sm: 6px
  md: 8px
  control: 10px
  lg: 12px
  card: 14px
  sheet: 16px
  bottom-sheet: 20px
  pill: 999px
spacing:
  xs: 2px
  sm: 8px
  md: 12px
  lg: 16px
  xl: 48px
  main-x: 56px
  bar: 44px
  side: 220px
  side-rail: 64px
  sheet: 880px
components:
  sidebar-item:
    textColor: "{colors.muted}"
    rounded: "{rounded.md}"
    height: 32px
    padding: 10px
  sidebar-item-selected:
    backgroundColor: "{colors.hover}"
    textColor: "{colors.text}"
  card:
    backgroundColor: "{colors.card}"
    rounded: "{rounded.card}"
    padding: 16px
  button-primary:
    backgroundColor: "{colors.accent}"
    textColor: "{colors.on-accent}"
    rounded: "{rounded.pill}"
    height: 36px
    padding: 14px
  badge:
    backgroundColor: "{colors.hover}"
    textColor: "{colors.muted}"
    rounded: "{rounded.pill}"
    height: 22px
  focus-ring:
    width: 2px
    textColor: "{colors.accent}"
---

# DESIGN.md · 学习工作台

改任何界面前先读完本文件。YAML 里的值是规范值；正文讲为什么、怎么用。颜色的来源是 `apps/web/src/ui/tokens.css`，字号、圆角和通用组件在 `apps/web/src/ui/` 的样式里，各功能自己的样式放在自己的目录，由 `main.tsx` 按层叠顺序载入。动效在 `apps/web/src/ui/motion.css`（样式）、`ui/motion.ts` 和 `shell/chrome.ts`（手势和退场）。

## Overview

安静、清楚、跟手。结构是苹果式的：浅灰边栏（`side-bg`）+ 白色正文（`page`），黑白为底，只有一个用户自选的重点色（`accent`）。层次靠留白、底色差和字重，不靠边框和颜色。目标是让人专注学习内容，界面本身不抢眼，但每一次点按、拖动和切换都要立刻有回应。

## Colors

- **page `#ffffff` / side-bg `#f5f5f7` / card `#f5f5f7`**：三块面。正文永远白底，不加背景渐变或纹理。
- **float-bg**：菜单、对话框、被拿起的项。浅色下和正文同白，靠阴影分开；深色下比正文亮一档。
- **hover `#e8e8ed`**：悬停和选中都是这块浅灰圆角底，不加左侧竖线、不加粗边框。
- **line `#e5e5ea`**：仅用于 1px 分隔线（边栏右缘、顶栏下缘、表格行、分组列表的行间）。能用留白分开的就不画线。
- **text `#1d1d1f` / muted `#636366`**：正文深灰、次要信息灰。`ink #000000` 只是重点色的默认值，文字不用纯黑。
- **accent / on-accent**：CSS 变量 `--accent`、`--on-accent`（另有派生的 `--accent-ink` 用于描边，由 `accent.ts` 按页面底色算出）。值只接受 `#rrggbb`，按用户存在服务器。`--on-accent` 自动取黑或白。**重点色只能用在：主按钮、focus 环、链接、选中态（如开关打开）。** 其它地方一律中性色。
- **深色模式**：默认跟随系统，顶栏的日月按钮可以手动切换，选回系统当前配色时恢复跟随。根节点的 `data-theme` 决定用哪组值，正文、编辑器和重点色一起换；脚本里要颜色方案就读 `SchemeContext`，不要直接问 `prefers-color-scheme`。新组件必须两套都看过。
- **科目色**：棕红橙黄绿蓝各有浅色和深色一对（`subject-*` / `dark-subject-*`）。同一枚色块兼作文字色，两套都要过 4.5:1。灰色复用 `muted` / `dark-muted`。默认色块不填色，只用 `line` 描边。
- **overdue**：逾期和不可撤销的操作（类名 `danger`）。只给文字上色，不铺底。
- `--tone-1..4` 是仪表盘旧的装饰色，新界面不要再用。

## Typography

- 字体只用系统无衬线栈 `fonts.sans`，苹果系统上就是 SF 和苹方，Windows 上是 Segoe UI 和微软雅黑。
- 档位：34（页面大标题，≤760px 时 30）/ 16（卡片标题）/ 15（正文）/ 14（边栏、表格、工具栏标题）/ 12（说明、标签）。新界面最多用其中 4 到 5 档，**最小 12px**；层级不够时用字重（400/600/700）和颜色（text/muted）区分，不加新字号。
- 数字、计时、倒计时、统计一律 `font-variant-numeric: tabular-nums`。
- 不用全大写标签，不用字距拉宽的小标题。

## Layout

- 外壳：顶栏高 `bar 44px`，边栏宽 `side 220px`（≤1000px 时 188，≤760px 时 152）。边栏固定在窗口里自己滚动，底部入口钉住。
- 边栏可以收起（工具栏按钮或 Ctrl/Cmd + \）。桌面应用默认收成 `side-rail 64px` 的图标栏，图标保留名称和悬停提示，也可以选择完全隐藏；网页版收起就是完全隐藏。≤560px 时边栏是左侧抽屉，触屏可从左边缘拖出、往左甩关。
- 桌面应用的边栏分成考研复习、个人空间、笔记目录和收藏几组，点组名折叠。组在顶部搜索和底部入口之间滚动。自定义面板可以隐藏入口、调整组内顺序，点保存才生效，取消或 Esc 放弃修改。设置和自定义两项始终保留。
- 顶栏从左到右：边栏、应用名、后退、前进、所在位置；右端是本地数据、刷新、搜索和配色，用不到的不出现。页面大标题滚出视野后，顶栏正中接着显示它，所在位置同时淡出。
- 正文 `main` 内边距 48/56/80，内容居中，最大宽 `sheet 880px`（设置页 720px）。
- 仪表盘：`grid-template-columns: repeat(auto-fill, minmax(240px, 1fr))`，间距 16px。
- 学习页（今天、趋势、薄弱点、题库）最大宽 1080px。首屏是一块通栏任务区，只给一个主操作；书本山景线描用 `text` 填色，只在这里出现，≤760px 时隐藏。
- 「今天」下方左边是任务、右边是统计，≤940px 时收成一栏，复盘建议排在足迹前面。
- 题库详情和列表并排，≤1000px 时只留详情和来源。专注复习再收起顶栏、边栏和列表，正文最大宽 720px。只换布局，当前题、展开的答案和没提交的错因都不动。
- ≤560px 且连上考研数据时，四个复习视图放进底栏，点击区高 52px，浮在正文上面。正文末尾留出它的高度；看详情和输入时收起。
- 间距刻度：2 / 8 / 12 / 16 / 48 为主，不用随手写的奇数值。
- 点击区域：桌面 ≥ 40px，触屏 ≥ 44px（视觉可以小，热区用 padding 或伪元素补足）。边栏里的紧凑行除外。

## Elevation & Depth

- 默认是平的：面与面靠底色差区分，不靠阴影。卡片没有边框也没有阴影。
- 阴影只给浮层：菜单、对话框、抽屉、拖拽中的项，一律用 `--float`，不自己写数值。
- 顶栏静止时不透明，正文滚到它下面时换成半透明模糊。窄窗底栏也是半透明的。系统要求减少透明度或强制颜色时，两者都保持不透明。

## Shapes

- 圆角刻度 **4 / 6 / 8 / 10 / 12 / 14 / 16 / 20**：4 图表里的小格和细条，6 小块、8 列表行和输入框、10 工具栏按钮和分段控件外框、12 菜单、14 卡片和分组列表、16 对话框和窄窗底栏、20 窄屏底部面板；`999px` 胶囊只给主按钮、徽标、开关。
- 同心圆角：外层圆角 = 内层圆角 + 内边距（分段控件 10 = 8 + 2，菜单 12 = 8 + 4）。
- 图标：线性细图标，`stroke-width: 1.6`、`stroke: currentColor`、圆角端点，不填充。不用 emoji 当图标。

## Components

每个组件都要写清并实现五种状态：**hover、focus（`:focus-visible` 2px 重点色描边，偏移 3px，输入框贴边）、empty、loading、error**。

- **边栏项** `sidebar-item`：32px 高、8px 圆角、muted 文字；hover/选中 → `hover` 底 + text 色，选中再加粗 600。空：显示一行 muted 引导文字和“新建”入口。
- **卡片** `card`：`card` 底、14px 圆角、16px 内边距。错误：卡片内一行说明 + 重试文字链接。
- **分组列表**（设置）：同一组行放进一张卡片，行间一条从文字左缘开始的 `line`。
- **主按钮** `button-primary`：唯一填色的按钮，`accent` 底 + `on-accent` 字，36px 高、胶囊形。**每个视图最多一个。** 次要操作用无填充的文字按钮或浅灰底按钮，再次要用链接。
- **分段控件** `.seg`：互斥的视图或筛选。`hover` 底的外框，滑块由 `useThumb` 定位，切换时滑过去。
- **列表 / 表格**：行间用 `line` 1px 分隔，行 hover 用 `hover` 底；表头 12 到 14px muted，与列内容同一对齐方式；数字和时间列 tabular-nums 右对齐。空：居中一句说明 + 一个动作。
- **科目标签**：外观同分段控件。整组只占一个 Tab 停靠点，方向键只移动焦点，回车或空格才切换。
- **搜索面板**：桌面应用里兼作跳转面板，工作台页面和笔记、文件分组列出，上下键选、回车开。输入行整体显示焦点描边。
- **空状态** `EmptyState`：图标、标题、一句说明，最多再加一组操作。
- **学习足迹**：近 7 天按科目排成短条，多周用热力格，灰阶由 `text` 和 `page` 混合。整张图是一个滑块控件，鼠标、触屏和方向键都能选日期，明细写在图下面，不用悬浮提示。
- **引导复习**：先显示题干，核对答案后才出现评分；评分后给出「下一个词」或「回炉重测」。题号进度用横条，今日计划完成度用圆环，两者不混用。
- **徽标** `badge`：22px 高胶囊，`hover` 底 + muted 字，12px。
- **开关**：44×26，关闭时 `track` 底，打开时 `accent` 底、`on-accent` 圆点。按住时圆点变宽。
- **提示** `role="alert"`：`card` 底 + 圆角，文案直说发生了什么和怎么办。`role="status"` 用 muted 文字；“正在读取”加 `loading` 类，300ms 内读完就不出现。
- **浮层**：`float-bg` 底，菜单 12px、对话框 16px 圆角，Esc 关闭，焦点困在内部、关闭后回到触发处。对话框的 ref 用 `useSheet`，菜单和侧边面板用 `useLeave`，退场就有了。≤560px 时对话框是底部面板，按住标题往下甩可关。

### 动效

- **先响应，后保存**：开关、拖动、单元格选择先改界面，再发请求；没存上就回到服务器的状态并说明原因。
- **按下即时，松手回弹**：按钮按下缩到 0.96，60ms 内到位，松手用 `--spring-snappy`。缩小时热区不变；图标按钮只缩图标。列表行只变底色，不缩放。
- **曲线只有两条**：`--spring-smooth`（不回弹，用于位移和展开）和 `--spring-snappy`（过冲不到 1%，用于点按和滑块）。淡入淡出用 `ease-out`，120 到 260ms。
- **随时能打断**：退场只是一个不可交互的影子，业务状态已经更新，动画没播完也能继续操作。手势松手时从手指的位置和速度接着走（`springTo`、`speedOf`、`project`）。
- **方向有含义**：往深处走，新页从右边来；返回从左边来；换栏目只做很短的淡入。
- 只动画 `transform`、`scale`、`opacity`，按钮底色除外；尺寸动画只有四处：折叠块、开关圆点、题号横条和边栏宽度。边栏是固定定位，变宽只重排它自己，正文一次到位后靠位移滑过去。打字不加动画。禁止 `transition: all`。
- 全部写在 `prefers-reduced-motion: no-preference` 里，脚本动效先问 `calm()`。

## Do's and Don'ts

**Do**
- 先读本文件，再写代码；逐屏、逐组件做，每屏用 Playwright 截图，浅色、深色、560px 窄屏各看一遍。
- 用具体值说话（token 名或 hex），不要写“现代简洁”这类形容词。
- 新增颜色、字号、圆角、曲线前先找现有 token；确实要加，就同时改本文件。

**Don't**
- 不用渐变（重点色选择器里“默认”色块的半黑半白是唯一例外）。
- 不用 emoji 当图标；不用 01/02/03 编号；不用全大写标签；不用中点“·”做分隔。
- 不用紫色或靛色做默认色，不用粉彩卡片。
- 不用纯黑文字；不让重点色出现在主按钮、focus、链接、选中态之外。
- 不给卡片加彩色左竖线或边框；不给静态面加阴影。
- 不为等动画而禁用按钮或推迟操作。
- 不堆说明性废话文案。

**自查**：换一份类似的需求，会不会生成一模一样的通用页面？会，就说明还在用默认套路，重做到它像“这个学习工作台”为止。偏离本文件的地方必须在最终报告里逐条写明。
