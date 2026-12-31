# 让 Agent 配置学习工作台

## 从哪里开始

首次启动点 **使用默认目录**，已有资料库也可以选 **选择其他目录**。进入 **开始使用 → 快速设置** 或 **设置**。

**一键配置** 在本机检查当前资料库和笔记镜像，缺少可用备份时尝试创建第一份每日备份。已有备份位置、资料库位置和考研绑定均会保留。只用笔记和文件库时，无需安装 Python 或启用 Agent。备份只记录考研题库的外部路径，请单独备份题库。

如果已有考研环境，点击 **一键配置** 后核对个人题库和脚本路径。只有确认信任后，才会使用本机 Python 3.10+ 试读。试读通过才保存，新连接只读。需要评分写回时仍要在工作台里[核验题库备份](KAOYAN-WRITEBACK.md)。

## 接入本机 Agent

1. 在 **设置 → 连接 AI 助手** 点 **一键接入 Codex**。工作台会为当前资料库启用 MCP，并在用户的 `~/.codex/config.toml` 中添加 `mcp_servers.learning_workbench`。如果设置了 `CODEX_HOME`，则使用该目录。已存在的其他服务和注释会保留。同名自定义配置发生冲突时停止写入。
2. 点 **复制配置指令**，保存当前会话并重启 Codex。保持工作台打开，在新对话中粘贴发送。也可直接说「请调用 workbench_setup 配置我的学习工作台，然后用 workbench_status 核对」。
3. 其他支持本机 stdio 的客户端可以点 **开启并复制 MCP 配置**。把复制内容里的 `learning_workbench` 条目合并到客户端的 `mcpServers` 中，保留其他条目。配置使用当前电脑的绝对路径，请勿公开分享。

MCP 服务随程序分发，使用程序自带的 Electron 运行 `resources/app/dist/mcp.cjs`，无需另装 Node.js。工作台使用 Windows 命名管道或 Linux 本机套接字，不开 TCP 端口。客户端和工作台应运行在同一台电脑、同一用户环境中。远程容器或 WSL 中的 Agent 无法直接使用 Windows 本机路径。

## 工具和权限

| 工具 | 能做什么 |
| --- | --- |
| `workbench_setup` | 无参数时自动查找。若题库放在自定义位置，可同时传入 `profilePath` 和 `skillsRoot` 两个本机绝对路径。工作台显示路径供本人确认后才检查建议的文件。没有覆盖已有配置的选项。 |
| `workbench_status` | 返回当前资料库是否可用、备份时间与分区提示、镜像状态和考研配置状态。 |
| `workbench_study_summary` | 只返回统计日期、启用科目、各科题量和周练份数。 |
| `workbench_diagnostics` | 返回最近 10 条记录的时间、阶段、状态和错误码。 |

接口不提供笔记和题目正文、原始日志、任意文件读取、指定解释器、断开题库连接、迁移、恢复或写回权限。MCP 返回的摘要可能进入 Agent 对话。Agent 自己的文件和终端权限由所用客户端管理，安装 Python 或获取技能脚本也需要相应权限。请只信任自己核实过的脚本目录。

**关闭 MCP** 会撤销本地授权并尝试移除工作台生成的 Codex 配置。手动导入其他客户端的条目可自行删除。更换资料库后需为新库重新授权。移动程序目录或换新版后，请再次接入 Codex 或重新复制配置。

## 没找到题库时

- 默认先查 `KAOYAN_PROFILE`，再查 `KAOYAN_PROFILE_POINTER` 指定的活动指针或 `~/.config/kaoyan-skills/active-profile.json`。没有指定时，查资料库中的 `profile.json`，以及主目录、文档、资料库、程序及其相邻位置的 `my-kaoyan-data` 和 `kaoyan-data`。损坏的指针不会自动指向另一份题库。
- 技能目录优先使用 `KAOYAN_SKILLS_REPO`。也检查题库相邻的 `kaoyan-skills`、上述常用位置和用户目录中带有完整看板的 `.codex`、`.agents`、`.claude`。出现多个候选时，请在 **考研题库 → 手动配置** 选择，或请 Agent 提议一对明确的路径。
- Agent 提议的个人配置必须名为 `profile.json`，脚本目录名须为 `kaoyan-skills`、`kaoyan-skills-main`、`.codex`、`.agents` 或 `.claude`，不接受网络共享。自定义名称或虚拟环境请用手动配置。刚安装 Python 时可能需要重启工作台才能更新搜索路径。
- 新用户可让有本机操作权限的 Agent 按 [kaoyan-skills 快速开始](https://github.com/duongxuanyen680-bit/kaoyan-skills#快速开始) 准备环境和科目，再调用一键配置。工作台不会自行下载代码或猜测你的报考科目。
- 恢复后的外部资料需要先在 **备份与恢复** 中选择是否启用。上次写回结果未确认时请先核对原题库。原资料库离线时，请使用工作台恢复窗口。
