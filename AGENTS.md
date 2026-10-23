# AGENTS.md

## 界面规范（UI rules）

- 做任何界面工作（改 `apps/web` 的样式、组件、页面、截图验收）之前，先完整读一遍仓库根目录的 `DESIGN.md`，并照它执行。
- 任何偏离 `DESIGN.md` 的地方（新颜色、新字号、新圆角、多于一个主按钮等），都必须在最终报告里逐条写明原因。
- 新增或修改 token 时，同步更新 `DESIGN.md`，并运行 `node scripts/check-design-md.mjs`。
