# 0.2.0 试用验收

状态只有四种：**通过**、**失败**、**未验证**、**已关闭**。“未验证”不算通过。准许使用的功能、停用条件和回退步骤见[试用说明](TRIAL-GUIDE.md)。

## 逐项结果

| 验收项 | 状态 | 证据 |
| --- | --- | --- |
| A1 陌生目录中的手工文件不变 | 通过 | `mirror.test`，便携包 `candidate/trial` |
| A1 镜像清单暂时无法更新后可恢复，外部改动仍保留 | 通过 | `mirror.test` |
| A1 同一资料库至多一个写者 | 通过 | `desktop-data-dir`、`desktop-shell` 的单实例用例 |
| A1 盘符移除后保留原指针 | 通过 | `candidate/trial` 用虚拟盘符移除后重启，接回后重试打开 |
| A2 100 至 800 毫秒内切页、关窗、重开 | 通过 | `editor.test`、`desktop-mirror` |
| A2 49、50、51、500 块及超长块 | 通过 | `editor.test` 覆盖粘贴和删除，`blocks.test` 覆盖复制 |
| A2 中途失败、版本冲突、强制结束 | 通过 | `blocks.test`、`editor.test`、`desktop-mirror` |
| A3 普通账户并发读取、长期占用、只读目录 | 通过 | `scripts/windows-standard-user.ps1`，在托管 Windows 上运行 |
| A3 数据库被独占、目录拒绝写入、数据库损坏 | 通过 | `candidate/trial`，同时检查残留进程和写锁 |
| A3 空间不足和异常中断（注入故障） | 通过 | `safe-writes.test`、`backup-restore.test` |
| A3 页面保存失败时整笔回滚，不留下部分内容 | 通过 | `sqlite-d1.test` |
| A3 真实磁盘写满和掉盘 | 通过 | `candidate/volume`，在托管 Windows 的虚拟磁盘上运行 |
| A4 超过 200 页和 20 MiB 附件的备份、恢复、编辑、重启 | 通过 | `backup-restore.test`、`candidate/trial` |
| A4 损坏备份被拒绝，磁盘满和升级中断后原库可打开 | 通过 | `backup-restore.test`、`candidate/trial` |
| 一键配置和本机 MCP | 按候选包单独判定 | `desktop-agent` 验证自动发现、Codex 配置、只读连接、切库隔离和撤销，便携包也运行这组用例 |
| A5 提交号、环境、产物摘要、已知限制 | 通过 | `BUILD-INFO.json`、`SHA256SUMS.txt`、`使用前必读.txt`，由 `test:pack` 核对 |
| A5 同一提交连续三次全量通过、重复构建 | 按候选包单独判定 | 记录在随候选包交付的验收记录中，未完成的包不得试用 |
| B1 查看、写回、刷新、重启只影响选定台账 | 通过 | `kaoyan-actions.test`、`candidate/trial` |
| B1 写入中换库、超时、重复点击、重新排序、版本冲突 | 通过 | `kaoyan-actions.test` |
| B1 跨零点 | 通过 | `kaoyan-actions.test` 用不同日期的请求触发 `DATE_CHANGED`，没有等待真实零点 |
| B1 首轮没掌握后切换词条并重启，仍可回炉，首轮次数和排期不变 | 通过 | `desktop-kaoyan-study-flow`、`kaoyan-study-state.test` |
| B1 全库与当前卷种的总数、薄弱点和建议题目一致 | 通过 | `desktop-kaoyan-study-flow`、`kaoyan-study-state.test` |
| B1 空词库可完成首次录入、作答、回炉，薄弱点出现所选错因，重复录入不改等级、次数和日期 | 通过 | `desktop-kaoyan-study-flow`、`kaoyan-study-state.test` |
| B2 单文件登记不能读取旁边文件，断网资源可用 | 通过 | `desktop-html`、`desktop-acceptance` |
| B2 外部依赖给出原因，失联后可重新定位，错误不泄露内容 | 通过 | `desktop-html` |
| 真实个人资料的恢复演练 | 未验证 | 须由使用者在副本上完成 |
| 物理断电 | 未验证 | 只做过强制结束进程和注入故障 |
| Windows ARM、macOS | 未验证 | 没有对应产物 |
| 安装器、代码签名、自动更新 | 已关闭 | 0.2.0 以 Windows x64 便携包分发，需手动下载和更新 |

A1 至 A5 全部通过后才可试用。启用考研写回还需 B1，启用网页还需 B2。出现基础数据风险时停止试用，单项功能不合格时关闭对应入口。

## 便携包如何验证

`npm run test:candidate` 把 zip 解压到含中文和空格的路径，核对校验清单和提交号，再对解压出的 `workbench.exe` 运行 11 个桌面套件和 `test/candidate/`。包来自旧提交或未提交的改动时直接失败。结束后再次核对程序目录。

- 四个套件需要固定测试日期：`desktop-kaoyan`、`desktop-kaoyan-write-ui`、`desktop-m2-acceptance`、`desktop-m3-acceptance`。便携包会忽略测试时钟，因此它们用开发构建运行，其中 M3 另含便携包的冷启动检查。
- 每日备份用例在便携包上等待真实的 60 秒检查间隔。
- 写满和掉盘用例会挂载虚拟磁盘，只在 GitHub 托管的 Windows 机器上运行。在本机运行时输出“未验证”。

## 每个候选包的验收记录

记录随候选包保存在仓库外，至少包括：

1. 提交号、zip 的 SHA-256、系统和运行时版本。
2. 同一提交连续三次 `npm test` 的用例计数。失败的轮次也要保留，修复后从新提交重新计数。
3. 每轮前后 `git status --porcelain` 为空。
4. 在另一目录干净检出后重复构建，比较 zip 的 SHA-256。
5. 恢复演练的恢复点、用时、缺失的外部资料和回退结果。

不得靠跳过用例、自动重试、延长超时或放宽断言取得通过。
