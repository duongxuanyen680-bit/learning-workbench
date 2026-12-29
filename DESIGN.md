---
version: alpha
name: Workbench m2
description: 学习工作台 m2 风格。Notion 式浅灰侧栏 + 白色正文，黑白底，唯一可自定义的重点色。所有值取自 apps/web/src/shell.css（master 68c8588）。
colors:
  page: "#ffffff"            # --page 正文底
  side-bg: "#f7f7f5"         # --side-bg 侧栏、顶栏
  card: "#f7f7f5"            # --card 卡片面
  hover: "#efefed"           # --hover 悬停、选中块
  line: "#e6e5e1"            # --line 分隔线
  text: "#1f1f1f"            # --text 主文字，深灰不是纯黑
  muted: "#5f5e5a"           # --muted 次文字
  ink: "#000000"             # --ink 只作重点色默认值，不用于文字
  select: "rgba(31, 31, 31, 0.12)"  # --select 文字选区
  accent: "{colors.ink}"     # --accent 用户可改，#rrggbb
  on-accent: "#ffffff"       # --on-accent 自动黑/白，保证对比度
  dark-page: "#0e131a"
  dark-side-bg: "#171c24"
  dark-card: "#1c232d"
  dark-hover: "#262e3a"
  dark-line: "#323a46"
  dark-text: "#ffffff"
  dark-muted: "#c5c1b8"
  dark-select: "rgba(255, 255, 255, 0.16)"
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
    fontSize: 36px
    fontWeight: 700
    lineHeight: 1.2
    letterSpacing: -0.03em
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
  lg: 12px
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
    rounded: "{rounded.lg}"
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

改任何界面前先读完本文件。YAML 里的值是规范值；正文讲为什么、怎么用。值来源：`apps/web/src/shell.css`。视觉基准：`/workspace/workbench-plan/ref/notion-ref.png`（不在仓库里）。

## Overview

安静、圆润、像纸。Notion 式：浅灰侧栏（`side-bg`）+ 白色正文（`page`），黑白为底，只有一个用户自选的重点色（`accent`）。层次靠留白、底色差和字重，不靠边框和颜色。目标是让人专注学习内容，界面本身不抢眼。

## Colors

- **page `#ffffff` / side-bg `#f7f7f5` / card `#f7f7f5`**：三块面。正文永远白底，不加背景渐变或纹理。
- **hover `#efefed`**：悬停和选中都是这块浅灰圆角底，不加左侧竖线、不加粗边框。
- **line `#e6e5e1`**：仅用于 1px 分隔线（侧栏右缘、顶栏下缘、表格行）。能用留白分开的就不画线。
- **text `#1f1f1f` / muted `#5f5e5a`**：正文深灰、次要信息灰。`ink #000000` 只是重点色的默认值，文字不用纯黑。
- **accent / on-accent**：CSS 变量 `--accent`、`--on-accent`（另有派生的 `--accent-ink` 用于描边，由 `accent.ts` 按页面底色算出）。值只接受 `#rrggbb`，按用户存在服务器。`--on-accent` 自动取黑或白。**重点色只能用在：主按钮、focus 环、链接、选中态（如开关打开）。** 其它地方一律中性色。
- **深色模式**：`prefers-color-scheme: dark` 时换成 `dark-*` 这组值；新组件必须两套都看过。
- **科目色**：棕红橙黄绿蓝各有浅色和深色一对（`subject-*` / `dark-subject-*`）。同一枚色块兼作文字色，两套都要过 4.5:1。灰色复用 `muted` / `dark-muted`。默认色块不填色，只用 `line` 描边。不复用编辑器高亮黄，那枚黄在白底上不到 4.5:1。逾期红 `overdue` 先入库，倒计时界面留到下一步。
- `--tone-1..4` 是仪表盘旧的装饰色，新界面不要再用。

## Typography

- 字体只用系统无衬线栈 `fonts.sans`，中文优先 PingFang / Noto Sans CJK。
- 档位：36（页面标题）/ 16（卡片标题）/ 15（正文）/ 14（侧栏、表格）/ 12（说明、标签）。新界面最多用其中 4–5 档，**最小 12px**；层级不够时用字重（400/600/700）和颜色（text/muted）区分，不加新字号。
- 数字、计时、倒计时、统计一律 `font-variant-numeric: tabular-nums`。
- 标题可加 `text-wrap: balance`。不用全大写标签，不用字距拉宽的小标题。

## Layout

- 外壳：顶栏高 `bar 44px`，侧栏宽 `side 220px`（≤1000px 时 188，≤760px 时 152，≤560px 时侧栏变为下拉覆盖层）。
- 正文 `main` 内边距 48/56/80，内容最大宽 `sheet 880px`（设置页 720px）。
- 仪表盘：`grid-template-columns: repeat(auto-fill, minmax(240px, 1fr))`，间距 16px，宽屏下即三列 12px 圆角卡片。
- 间距刻度：2 / 8 / 12 / 16 / 48 为主，不用随手写的奇数值。
- 点击区域：桌面 ≥ 40px，触屏 ≥ 44px（视觉可以小，热区用 padding 或伪元素补足）。

## Elevation & Depth

- 默认是平的：面与面靠底色差区分，不靠阴影。
- 阴影只给浮层：弹出菜单、下拉、对话框、拖拽中的项。用柔和、向下偏移的浅阴影（参照现有 `0 18px 40px rgba(31, 31, 31, 0.05)`，深色模式 `rgba(0, 0, 0, 0.18)`），不加大模糊冒充层级。
- 已知偏差：当前 `.card` 带这道阴影和 1px 边框，下次动仪表盘时去掉阴影、边框淡化或去掉。

## Shapes

- 圆角刻度 **4 / 6 / 8 / 12**：4 小标记（`rounded.xs`，CSS 里尚未使用）、6 小块（品牌标）、8 侧栏项/输入框/按钮类控件、12 卡片和列表容器；`999px` 胶囊只给主按钮、徽标、开关。
- 同心圆角：外层圆角 = 内层圆角 + 内边距。
- 图标：线性细图标，`stroke-width: 1.6`、`stroke: currentColor`、圆角端点，不填充。小图标不硬放大，要强调就套一块浅灰圆角底。不用 emoji 当图标。
- 已知偏差：`.card` 现为 14px、提示框 10px，下次改动时收敛到 12px。

## Components

每个组件都要写清并实现五种状态：**hover、focus（`:focus-visible` 2px 重点色描边，偏移 3px）、empty、loading、error**。

- **侧栏项** `sidebar-item`：32px 高、8px 圆角、muted 文字；hover/选中 → `hover` 底 + text 色，选中再加粗 600。空：显示一行 muted 引导文字和“新建”入口。
- **卡片** `card`：`card` 底、12px 圆角、16px 内边距，不带阴影。加载：骨架块用 `hover` 色，不转圈。错误：卡片内一行说明 + 重试文字链接。
- **主按钮** `button-primary`：唯一填色的按钮，`accent` 底 + `on-accent` 字，36px 高、胶囊形。**每个视图最多一个。** 次要操作用无填充的文字按钮或浅灰底按钮，再次要用链接。
- **列表 / 表格**（资料库、垃圾箱）：行间用 `line` 1px 分隔，行 hover 用 `hover` 底；表头 12–14px muted，与列内容同一对齐方式；数字和时间列 tabular-nums 右对齐。空：居中一句说明 + 一个动作。
- **徽标** `badge`：22px 高胶囊，`hover` 底 + muted 字，12px。
- **开关**：44×26，打开时 `accent` 底、`on-accent` 圆点。
- **提示** `role="alert"`：`card` 底 + 圆角，文案直说发生了什么和怎么办。`role="status"` 用 muted 文字。
- **浮层**（菜单、对话框）：`page` 底、12px 圆角、上文的浅阴影，Esc 关闭，焦点困在内部、关闭后回到触发处。

**动效**

- 只过渡 `transform` 和 `opacity`，禁止 `transition: all`。用 `--ease-out`（`cubic-bezier(0.23, 1, 0.32, 1)`）快速响应、平缓收尾。所有过渡放进 `prefers-reduced-motion: no-preference`，`reduce` 时直接显示终态。
- `--motion-fast` 150ms 用于开关、进度、按压、答案展开和写回反馈。按下缩放至 0.96（不低于 0.95），禁用控件和拖动手柄不缩放。成功和错误沿用原位的 `role="status"` 和 `role="alert"`。
- `--motion-surface` 200ms 用于菜单、浮层和遮罩。窄屏侧栏保留双向 200ms `ease-out`，收起时立即禁止交互，结束后隐藏。
- `--motion-panel` 250ms 用于普通对话框和抽屉入场。对话框从中心展开，题解抽屉从右侧移入 16px，≤1000px 时从下方移入 8px。点击取消对话框、关闭题解抽屉时用 `--motion-fast` 退场，期间禁止交互。Esc 和键盘取消对话框立即释放焦点，提交、跳转不等待动效。
- 输入、快捷搜索、切换侧栏项和连续切题保持即时。列表按组显示，避免逐行延迟和刷新时反复播放。

## Do's and Don'ts

**Do**
- 先读本文件，再写代码；逐屏、逐组件做，每屏用 Playwright 截图，浅色、深色、560px 窄屏各看一遍，并与 notion-ref.png 并排比对。
- 用具体值说话（token 名或 hex），不要写“现代简洁”这类形容词。
- 新增颜色、字号、圆角前先找现有 token；确实要加，就同时改本文件。

**Don't**
- 不用渐变（重点色选择器里“默认”色块的半黑半白是唯一例外）。
- 不用 emoji 当图标；不用 01/02/03 编号；不用全大写标签；不用中点“·”做分隔。
- 不用紫色或靛色做默认色，不用 Notion 营销站的紫 `#5645d4`，不用粉彩卡片。
- 不用纯黑文字；不让重点色出现在主按钮、focus、链接、选中态之外。
- 不给卡片加彩色左竖线或粗边框；不给静态面加阴影。
- 不堆说明性废话文案。

**自查**：换一份类似的需求，会不会生成一模一样的通用页面？会，就说明还在用默认套路，重做到它像“这个学习工作台”为止。偏离本文件的地方必须在最终报告里逐条写明。
