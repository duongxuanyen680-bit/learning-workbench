# 学习工作台 · Learning Workbench

在一个离线桌面窗口里读 PDF、写带公式的笔记、安排每周复习。用 [kaoyan-skills](https://github.com/duongxuanyen680-bit/kaoyan-skills) 备考的同学，还可以直接打开自己的题库，背单词、回看错题、找出常犯的错误。

**[下载 Windows x64 便携版（v0.2.0）](https://github.com/duongxuanyen680-bit/learning-workbench/releases/download/v0.2.0/workbench-win32-x64-portable.zip)**　[校验文件](https://github.com/duongxuanyen680-bit/learning-workbench/releases/download/v0.2.0/workbench-win32-x64-portable.zip.sha256)　[版本说明](https://github.com/duongxuanyen680-bit/learning-workbench/releases/tag/v0.2.0)

完整解压后双击 `workbench.exe`。写笔记、读 PDF 无需账号、Node.js 或 Python。想让 AI 帮你配置题库，可以[一键接入 Codex](#快速设置与-agent)。

![收起侧栏后的「今天」页面，显示到期难词、专业课计划和近七天学习足迹](docs/images/today.png)

*截图来自运行中的桌面应用，使用示例数据。首次打开会看到「开始使用」，连接考研数据后才会显示上图的任务。*

## 第一次打开

1. 下载上方的 **Windows x64 便携版**。如果从 GitHub 发布页下载，在 **Assets** 中选 `workbench-win32-x64-portable.zip`。标有 `Source code` 的两项是源码。
2. **完整解压**到本机，打开 `workbench-0.2.0-win32-x64` 文件夹，双击 `workbench.exe`。保留同目录的文件和子文件夹。
3. 首次打开点 **使用默认目录**，资料保存在 `%APPDATA%\workbench`。已有资料库可以点 **选择其他目录**，选原来的资料库文件夹。请避开程序目录和网盘同步目录。
4. 点 **新建笔记** 即可开始。工作台自动维护笔记镜像和每日备份。建议在 **设置 → 备份与恢复 → 备份位置和恢复记录** 选择另一块磁盘。

**从 v0.1.0 升级**时，先备份并退出旧版，再把新版解压到新的程序文件夹。保留原资料库，打开新版后核对笔记和附件。若已接入 Agent，移动程序后请重新接入。

## 快速设置与 Agent

从 **开始使用 → 快速设置** 或侧栏的 **设置** 进入。只用笔记和文件库时可以跳过题库和 Agent。

- **自己配置**可点 **一键配置**。工作台会检查镜像，缺少备份时尝试创建首份备份，并在常用目录查找题库、技能脚本和 Python。已有配置会保留。
- **交给 Codex** 可展开 **连接 Agent**，点 **一键接入 Codex → 复制配置指令**。保持工作台打开，重启同一台电脑上的 Codex，在新对话里粘贴发送。也可以直接说「请调用 `workbench_setup` 配置学习工作台，再用 `workbench_status` 核对」。
- **其他本机 MCP 客户端**可点 **启用并复制 MCP 配置**，把 `learning_workbench` 添加到客户端的 `mcpServers`。工作台自带 stdio 服务，无需另装 Node.js。

![快速设置中的一键配置、检查结果和连接 Agent 入口](docs/images/quick-setup.png)

首次连接考研题库时，请核对路径，确认脚本来源可信后再点 **信任并连接**。新连接默认只读。MCP 只授权当前资料库，可检查配置、题量和诊断码，不提供笔记或题目正文。需要撤销时点 **关闭 MCP**。

[自动查找范围、MCP 权限和常见问题](docs/AGENT-SETUP.md)

> 便携版供个人试用，没有代码签名和自动更新。Windows 可能提示未知发布者。请从本仓库下载，核对文件后再运行，并保留原始资料的独立副本。

<details>
<summary>如何核对下载的 ZIP？</summary>

在下载目录打开 PowerShell，运行下面的命令。将输出的 Hash 与上方校验文件中的 64 位 SHA-256 逐位比较，字母大小写不限。若不一致，请勿运行。

```powershell
Get-FileHash .\workbench-win32-x64-portable.zip -Algorithm SHA256
```

</details>

## 用一周的复习计划试试

### 写一道错题，把解法和易错点放在一起

在 **我的笔记 → 新建页面** 记下题目、推导和下次要检查的地方。输入 `/` 打开块菜单，插入标题、公式或待办列表。已有笔记可以从 **我的笔记 → 导入 Markdown** 导入。需要找回之前的写法时，点页面右上角的 **历史**。

![变上限积分求导笔记，含行内公式、完整推导和两处易错点](docs/images/notes.png)

### 把今天没做完的题留到明天

1. 新建一个空白页面，取名「本周复习计划」，在输入正文前点 **变成数据库**。
2. 点 **新列**，列名填「进度」，类型选「状态」，选项填 `待复习,进行中,已完成`，用英文逗号分隔。点 **添加**。
3. 点 **新建**，每项任务写一行。切到 **看板**，在 **分组** 中选「进度」。拖动卡片就能更新进度，切回表格也能看到变化。

![按进度分组的复习看板，展示待复习、进行中和已完成的任务](docs/images/board.png)

| 想做的事 | 操作 |
| --- | --- |
| 阅读讲义 | 把 PDF 拖进 **文件库**，打开阅读。带文字层的 PDF 可以按正文搜索。 |
| 查找笔记或文件 | 按 `Ctrl + K` 输入关键词，用方向键选择，按回车打开。 |
| 阅读本地网页 | 在 **展台** 点 **登记文件**。多页资料可选 **登记目录**，只授权存放可信网页及其资源的文件夹。 |
| 留出更多阅读空间 | 按 `Ctrl + \` 切换侧栏。左下角的 **自定义** 可以隐藏入口或调整顺序。 |

## 连接考研题库（可选）

便携包不含题库、Python 或技能脚本。如果只使用个人笔记、文件库和展台，可以跳过这一节。

1. 准备 Python 3.10 或更高版本。按 [kaoyan-skills 的使用说明](https://github.com/duongxuanyen680-bit/kaoyan-skills#快速开始) 准备技能仓库和个人数据目录。已有工作区可直接使用。
2. 在 **设置** 点 **一键配置**。如果没有找到题库或发现多个候选，展开 **考研数据（受控写回）→ 手动配置**，分别选择个人数据目录里的 `profile.json` 和 `kaoyan-skills` 仓库根目录。Python 路径可留空自动探测。
3. 手动配置时点 **预览路径**，核对科目和目录，再点 **确认路径并保存**。默认只读，可以浏览题目，也可以点 **复制到我的笔记**，在笔记里补充自己的解法。
4. **想把评分写回原题库时**，先停止其他工具的写入，把考研工作区完整复制到独立目录。点 **选择并核验独立副本**，选择副本的 `profile.json`。核验通过后，本次连接才可写回。重启、换库后需重新核验。[外置台账与副本设置](docs/KAOYAN-WRITEBACK.md)

**试着背一组难词。** 在 **技能题库 → 难词 → 批量录入难词** 每行填一个词，例如 `yield v. 让步`，核对预览后提交。回到 **今天 → 开始复习**，先回忆词义，点 **查看答案** 后选 **掌握、模糊或不会**。没记住的词可以回炉重测，切换词条或重启后也能接着做。

![深色模式的技能题库，左侧选择难词，右侧核对释义、记录错因并自评](docs/images/vocabulary.png)

想专心做题时，点 **专注复习** 收起列表。按空格核对答案，按左右方向键切换题目，按 `Esc` 返回列表和详情并排的界面。已经展开的答案和选好的错因会保留。

![专注复习模式，核对答案后选择错因和熟练程度，底部显示键盘快捷键](docs/images/focus.png)

从 **薄弱点** 可以点进某类错因，逐题复盘。混合多个卷种时，切到 **当前卷种** 可缩小范围。**学习趋势** 始终统计全库。若提示「结果待核对」，请在设置里点 **核对原台账**，不要重复提交。

## 备份、换机和更新

- **工作台资料**包含笔记、数据库和附件。数据目录里的 `mirror/` 是供阅读的 Markdown 和 CSV 副本，请在工作台里编辑。未提交的草稿不进备份。
- **另行备份**考研台账、登记的 HTML 网页及其资源。工作台备份只记录这些外部资料的路径。网页自身的浏览器存储进度无法恢复。
- **换机前**先在 **设置 → 备份与恢复** 把备份恢复到新的空目录，核对笔记和附件，再点 **改用恢复后的资料库**。原目录会保留。
- **更新前**先备份并退出，再把新版解压到另一个程序目录。保留旧程序和升级前的备份，确认资料无误后再清理。

[使用前必读](docs/TRIAL-GUIDE.md) · [备份与恢复](docs/BACKUP-RESTORE.md) · [保存失败或无法启动](docs/SAFE-WRITES.md) · [反馈问题](https://github.com/duongxuanyen680-bit/learning-workbench/issues)

<details>
<summary>从源码运行和打包</summary>

在仓库根目录使用 Node.js 24 和 npm。以下命令会安装锁定的依赖，下载 Electron，构建并启动桌面应用。

```sh
npm ci
node node_modules/electron/install.js
npm run desktop
```

运行 `npm run build` 做类型检查和构建。Windows x64 便携包用 `npm run pack:win` 生成，压缩步骤还需要 Python。Linux x64 构建用于开发测试。更多信息见[代码结构](docs/ARCHITECTURE.md)、[打包说明](docs/WINDOWS-PACKAGING.md)和[试用验收](docs/TRIAL-ACCEPTANCE.md)。

</details>
