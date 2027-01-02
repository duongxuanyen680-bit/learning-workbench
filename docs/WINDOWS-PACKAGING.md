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
npm run test:candidate   # 仅 Windows：解压 zip，核对清单，再对 workbench.exe 运行桌面用例
```

`pack:linux` 与 `pack:win` 都会先执行 `npm run build`。`dist-pack/` 已被 `.gitignore` 忽略。涉及 `kaoyan-skills` 的 `test:pack` 验收会读取同级目录 `../kaoyan-skills` 或 `KAOYAN_SKILLS_REPO`。

绿色便携包就是 `workbench-win32-x64-portable.zip`。在 Windows 上解压到任意目录，进入 `workbench-<版本>-win32-x64`，双击 `workbench.exe` 即可运行，不需要安装。

包内另有三个文件：

- `BUILD-INFO.json`：版本、提交号、Electron 版本和最新数据库迁移。`dirty` 为 `true` 表示含未提交的改动，不能作为候选包。
- `SHA256SUMS.txt`：程序目录内其余文件的 SHA-256。
- `使用前必读.txt`：由 [TRIAL-GUIDE.md](TRIAL-GUIDE.md) 生成。

zip 旁的 `.sha256` 是整个压缩包的摘要。压缩包按名称排序，时间戳取提交时间，因此同一提交在相同工具版本下重复构建得到相同摘要。验收状态见 [TRIAL-ACCEPTANCE.md](TRIAL-ACCEPTANCE.md)。

## 原生版本

`npm run pack:native` 打包 Rust 版，只能打本机平台。需要 Rust（版本见 `rust/rust-toolchain.toml`）；Windows 还要 Visual Studio 的 C++ 生成工具，Linux 还要 `libwebkit2gtk-4.1-dev`，运行时的提示框需要 `zenity`，选文件需要 `zenity` 或桌面门户。产物是 `dist-pack/workbench-native-<平台>-x64/`，Windows 另有便携 zip。包内多一个 `THIRD-PARTY-NOTICES.txt`。

它和 Electron 版用同一个数据目录，不能同时打开。Windows 上用系统的 WebView2。

## 运行前提

- 安装目录只放程序和静态资源。用户数据在 Electron `userData`（Windows 为 `%APPDATA%\workbench`），或在 `desktop-settings.json` 指向的用户自选目录。
- Python 和 `kaoyan-skills` 只用于连接考研题库，不随包分发。使用快速设置可自动发现，手动配置仍可选择解释器、技能仓库和个人工作区的 `profile.json`。未连接时仍可使用笔记、文件库和网页展台。
- [MCP 接口](AGENT-SETUP.md)随包提供。桌面构建生成 `dist/mcp.cjs` 和依赖许可文件，复用 Electron 的 Node 模式。运行 `npm run test:desktop` 可验证 Codex 配置、MCP 握手和临时题库绑定。

## Windows 真机一步生成 NSIS 安装包（可选）

在已安装 Node 24 的 Windows 仓库根目录执行：

```bash
npm install --no-save electron-builder@26.18.0 && npm run check-licenses && npx electron-builder --win nsis --x64 --config.asar=false
```

`electron-builder` 不在本仓库默认依赖里。执行前必须确认 `npm run check-licenses` 零违规；许可证检查失败就停止，改用已产出的 `win32-x64` 便携目录，不得放宽许可证门禁。

0.2.0 仅提供便携包，未验证上述 NSIS 安装流程。
