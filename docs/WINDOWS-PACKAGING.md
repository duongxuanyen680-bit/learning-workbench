# Windows 打包说明

本仓库用 `@electron/packager@20.3.1` 产出应用目录。Windows 真机上可通过 `npm run pack:win` 与 `npm run test:pack` 验证 `workbench.exe` 的无 `--no-sandbox` 沙箱冷启动、真实笔记重启持久化、零业务监听端口以及便携 zip 完整性；**可选的 NSIS 安装包（`electron-builder`）仍未执行生成**。

## 在 Linux 或 Windows 上生成应用目录

需要 Node 24（Windows PowerShell 如限制脚本执行，将 `npm` 替换为 `npm.cmd`）。先安装依赖并补下载 Electron 二进制文件（`npm ci` 时出现 `esbuild@0.25.12` 的 `allowScripts` 提示属正常警告），再执行打包与校验：

```bash
npm ci
node node_modules/electron/install.js
npm run pack:linux   # 产出 dist-pack/workbench-linux-x64/
npm run pack:win     # 产出 dist-pack/workbench-win32-x64/（含 workbench.exe）和 dist-pack/workbench-win32-x64-portable.zip
npm run test:pack    # 校验原生打包产物冷启动、笔记持久化、零监听端口与便携 zip 结构
```

`pack:linux` 与 `pack:win` 都会先执行 `npm run build`。`dist-pack/` 已被 `.gitignore` 忽略。涉及 `kaoyan-skills` 的 `test:pack` 验收会读取同级目录 `../kaoyan-skills` 或 `KAOYAN_SKILLS_REPO`。

绿色便携包就是 `workbench-win32-x64-portable.zip`。在 Windows 上解压到任意目录，双击 `workbench.exe` 即可运行，不需要安装。

## 运行前提

- 安装目录只放程序和静态资源。用户数据在 Electron `userData`（Windows 为 `%APPDATA%\workbench`），或在 `desktop-settings.json` 指向的用户自选目录。
- Python 由用户机器提供，不随包分发。舱 2 按 `WORKBENCH_KAOYAN_PYTHON`、`python3`、`python`、`py` 的顺序查找解释器。没有 Python 时，舱 2 显示 `python-missing` 引导，舱 1 与舱 3 仍可用。
- `kaoyan-skills` 不随包分发，由用户在舱 2 里选择 profile。

## Windows 真机一步生成 NSIS 安装包（可选）

在已安装 Node 24 的 Windows 仓库根目录执行：

```bash
npm install --no-save electron-builder@26.18.0 && npm run check-licenses && npx electron-builder --win nsis --x64 --config.asar=false
```

`electron-builder` 不在本仓库默认依赖里。执行前必须确认 `npm run check-licenses` 零违规；许可证检查失败就停止，改用已产出的 `win32-x64` 便携目录，不得放宽许可证门禁。

本 Linux 盒没有 `wine`、`makensis`，也没有执行这条命令，因此没有 NSIS 产物，也没有 Windows 运行结果。
