import { DESKTOP_CHANNELS, type AgentState, type BackupStatus, type SetupReport } from "@workbench/desktop-contract";
import { app, clipboard, dialog, type BrowserWindow } from "electron";
import { dirname, join } from "node:path";
import type { LocalRuntime } from "@workbench/local-runtime";
import type { BackupService } from "./backup-service";
import type { KaoyanService } from "./kaoyan-api";
import { readRecentRecoveryLog } from "./recovery-log";
import { connectKaoyan } from "./quick-setup";
import { AgentChannel, type SuggestedPaths, type ToolName, type ToolResult } from "./mcp-channel";
import { mcpCommand, updateCodex } from "./mcp-config";

interface Host {
  current(): { runtime: LocalRuntime; dataDir: string } | null;
  window(): BrowserWindow | null;
  enqueue<T>(task: () => Promise<T>): Promise<T>;
  backups: BackupService;
  kaoyan: KaoyanService;
}

const prompt = [
  "请调用 learning_workbench 的 workbench_setup 配置学习工作台，再用 workbench_status 核对。保留现有资料库、备份和考研配置。",
  "若缺少考研环境，请先询问我是否需要，再协助准备 Python 3.10+ 和官方 https://github.com/duongxuanyen680-bit/kaoyan-skills（用户主目录下的 kaoyan-skills）。",
  "优先查找已有个人题库，必要时向 workbench_setup 同时提供 profilePath 和 skillsRoot。没有题库时先向我确认科目，再用官方 init_workspace.py 在用户主目录的 my-kaoyan-data 新建。不要覆盖已有文件或更改已有默认题库。",
  "准备好后再调用 workbench_setup。不要上传资料、启用写回或恢复备份。",
].join("\n");

type Health = Omit<SetupReport, "kaoyan"> & { workspace: "ready"; lastBackup: string | null };

function health(runtime: LocalRuntime, status: BackupStatus): Health {
  const latest = status.backups.find((item) => item.state === "ok" && item.workspaceId === runtime.workspaceId);
  const mirror = runtime.getMirrorStatus();
  return {
    workspace: "ready",
    mirror: !mirror || mirror.lastError || mirror.legacyDetected || mirror.conflicts.length ? "attention"
      : mirror.bodyPending ? "pending" : "ready",
    backup: status.job ? "busy" : status.listFailed || status.lastError || latest?.problems ? "attention"
      : latest ? "ready" : "none",
    sameVolume: status.location === "same",
    lastBackup: latest?.createdAt ?? null,
  };
}

export function createAssistant(userData: string, dist: string, host: Host) {
  const { backups, kaoyan } = host;
  const command = mcpCommand(process.execPath, dist, userData);
  const codexFile = join(process.env.CODEX_HOME || join(app.getPath("home"), ".codex"), "config.toml");
  const channel = new AgentChannel(command.args[1], () => {
    const active = host.current();
    return active && { dataDir: active.dataDir, workspaceId: active.runtime.workspaceId };
  }, (name, paths) => run(name, true, paths));

  // 备份服务自己排队创建快照，不能在工作区切换队列中等它。
  let settingUp = false;
  async function run(name: ToolName, fromAgent: boolean, paths?: SuggestedPaths): Promise<ToolResult> {
    const active = host.current();
    const valid = () => active && active.runtime === host.current()?.runtime && (!fromAgent || channel.enabled);
    const changed = { error: "当前资料库或授权已变更，请重新检查。" };
    if (!active || !valid()) return changed;
    const { runtime, dataDir } = active;
    const setup = name === "workbench_setup";
    if (setup && settingUp) return { error: "正在配置，请稍后检查状态。" };
    if (setup) settingUp = true;
    try {
      const result = await host.enqueue(async (): Promise<ToolResult> => {
        if (!valid()) return changed;
        if (name === "workbench_diagnostics") {
          const { lines } = await readRecentRecoveryLog(userData, 10);
          return { records: lines.map((line) => {
            const { at, phase, status, code } = JSON.parse(line);
            return { at, phase, status, code };
          }) };
        }
        if (name === "workbench_study_summary") {
          const state = await kaoyan.status();
          if (state.state !== "ready") return { error: "考研数据尚不可用，请检查工作台设置。" };
          const { as_of, enabled_subjects, counts, weekly_sheets } = state.inspect;
          return { as_of, enabled_subjects, counts, weekly_sheets };
        }
        const status = await backups.status();
        const report = health(runtime, status);
        if (!setup) return { ...report, kaoyan: kaoyan.config.state.kind };
        const connection = await connectKaoyan(kaoyan, {
          dataDir, appDir: dirname(process.execPath), home: app.getPath("home"),
          documents: app.getPath("documents"), env: process.env,
        }, !!status.restored?.pending.includes("kaoyan"), async (config) => {
          const win = host.window();
          if (!win || win.isDestroyed()) return false;
          const choice = await dialog.showMessageBox(win, {
            type: "question", title: "连接考研题库",
            message: (fromAgent ? "Agent 请求连接" : "找到") + "以下考研题库，信任并连接吗？",
            detail: "题库\n" + config.profilePath + "\n\n脚本目录\n" + config.skillsRoot +
              "\n\n工作台会用本机 Python 运行这里的脚本。请确认来源可信。连接后只读，评分写回仍需单独核验。",
            buttons: ["信任并连接", "暂不连接"], defaultId: 1, cancelId: 1,
          });
          return choice.response === 0 && !!valid();
        }, paths).catch(() => "failed");
        return { ...report, kaoyan: connection };
      });
      if (setup && !result.error) {
        if (!valid()) return changed;
        if (result.lastBackup === null && result.backup !== "busy") {
          await backups.create("daily", runtime);
          const status = await backups.status();
          if (!valid()) return changed;
          Object.assign(result, health(runtime, status));
        }
        const win = host.window();
        if (win && !win.isDestroyed()) win.webContents.send(DESKTOP_CHANNELS.setupChanged, result);
      }
      return result;
    } catch {
      return { error: "工作台未完成检查，请核对资料库和备份位置后重试。" };
    } finally {
      if (setup) settingUp = false;
    }
  }

  async function access(action: unknown): Promise<AgentState> {
    const state = (message?: string, error?: string) => ({ enabled: channel.enabled, message, error });
    if (action === "status") return state();
    if (action === "prompt") {
      await clipboard.writeText(prompt);
      return state("已复制。把这段话发给连接了工作台的 Agent。");
    }
    if (action === "disable") {
      try {
        await channel.disable();
      } catch {
        return state(undefined, "本次连接已断开，但授权文件未能删除。请检查目录权限并重试。");
      }
      try {
        await updateCodex(codexFile, command, true);
        return state("已关闭 MCP。其他客户端中手动粘贴的配置可自行移除。");
      } catch {
        return state("已关闭 MCP。请在 Codex 中手动移除 learning_workbench。");
      }
    }
    if (action !== "codex" && action !== "copy") return state(undefined, "未知操作");
    const enabled = channel.enabled;
    try {
      await channel.enable();
      if (action === "copy") {
        await clipboard.writeText(JSON.stringify({ mcpServers: { learning_workbench: command } }, null, 2));
        return state("已复制本机 MCP 配置。请添加到客户端，保留已有的其他服务。");
      }
      await updateCodex(codexFile, command);
      return state("已写入 Codex 配置。点击「复制配置指令」，重启 Codex 后粘贴发送。");
    } catch {
      if (!enabled && channel.enabled) await channel.disable();
      return state(undefined, action === "codex"
        ? "未能连接 Codex，请检查 config.toml 的格式、写入权限或同名服务，也可以复制 MCP 配置。"
        : "未能启用 MCP，请检查资料库权限和剪贴板。");
    }
  }

  return {
    access,
    setup: () => run("workbench_setup", false) as Promise<SetupReport | { error: string }>,
    resume: () => channel.resume().catch(() => undefined),
    stop: () => channel.stop(),
  };
}
