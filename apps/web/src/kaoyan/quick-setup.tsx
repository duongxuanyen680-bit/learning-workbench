import type { AgentAction, AgentState, DesktopBridge, KaoyanConnection, SetupReport } from "@workbench/desktop-contract";
import { useEffect, useState } from "react";
import { Icon } from "../ui/icon";

const connections: Record<KaoyanConnection, string> = {
  connected: "考研题库已连接，目前只读浏览。",
  existing: "已保留当前考研题库连接。",
  "missing-profile": "没找到考研题库。可以让 AI 助手帮你准备，或在下方「手动配置」里选择。",
  "missing-skills": "找到题库，还缺考研脚本目录（kaoyan-skills）。可以让 AI 助手准备，或在「手动配置」里选择。",
  "python-missing": "没找到 Python 3.10 或更高版本。安装后重试，或在「手动配置」里指定路径。",
  ambiguous: "找到多份题库或脚本，未自动选择。在「手动配置」里指定一份。",
  invalid: "题库路径或文件无法验证。在「手动配置」里检查原路径。",
  pending: "考研题库有待核对的写回或待确认的恢复项，先到设置里处理。",
  cancelled: "已跳过考研题库连接，笔记和文件库照常使用。",
  failed: "考研题库没能连接，检查文件夹权限后重试。",
};

function SetupResult({ report }: { report: SetupReport }) {
  const linked = report.kaoyan === "connected" || report.kaoyan === "existing";
  return (
    <div className="setup-result" role="status" data-setup-result>
      <p><Icon id="tick" />资料库正常，保存位置未变</p>
      <p><Icon id={report.backup === "ready" ? "tick" : "uncertain"} />
        {report.backup === "ready" ? "已有可用备份" + (report.sameVolume ? "，但与资料库在同一分区，建议改到其他硬盘" : "") : report.backup === "busy" ? "备份或恢复正在进行" : "备份需要检查，到「备份与恢复」查看"}
      </p>
      <p><Icon id={report.mirror === "ready" ? "tick" : "uncertain"} />
        {report.mirror === "ready" ? "笔记镜像正常" : report.mirror === "pending" ? "笔记镜像正在更新" : "笔记镜像需要检查，到「数据目录」查看，原文件已保留"}
      </p>
      <p><Icon id={linked ? "tick" : "uncertain"} /><span>{connections[report.kaoyan]} {linked && <a href="#/today">查看今天</a>}</span></p>
    </div>
  );
}

export function QuickSetup({ bridge }: { bridge: DesktopBridge }) {
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<SetupReport | null>(null);
  const [failed, setFailed] = useState("");
  const [agent, setAgent] = useState<AgentState | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let alive = true;
    bridge.agentAccess("status").then((value) => {
      if (alive) setAgent(value);
    }, () => { if (alive) setFailed("没能读取 AI 助手连接状态，重新打开设置页再试。"); });
    const unsubscribe = bridge.onSetupChange((value) => {
      setReport(value);
      setFailed("");
    });
    return () => { alive = false; unsubscribe(); };
  }, [bridge]);

  async function run(action: AgentAction | "setup") {
    setBusy(true);
    setFailed("");
    try {
      if (action === "setup") {
        setReport(null);
        const value = await bridge.quickSetup();
        if ("error" in value) setFailed(value.error);
        else setReport(value);
      } else {
        const value = await bridge.agentAccess(action);
        setAgent(value);
        setFailed(value.error ?? "");
      }
    } catch {
      setFailed("操作没完成，检查当前资料库后重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card quick-setup" data-quick-setup aria-busy={busy}>
      <div className="setup-intro">
        <div>
          <h2>快速设置</h2>
          <p className="note">检查备份、笔记镜像和考研题库。没有备份会先建一份，不改已有设置。</p>
        </div>
        <button type="button" className="primary hit" disabled={busy} onClick={() => void run("setup")}>
          {busy ? "处理中…" : "一键配置"}
        </button>
      </div>
      {report && <SetupResult report={report} />}
      <button type="button" className="agent-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon id="sliders" size={18} />
        <span>连接 AI 助手</span>
        <span className="note">{agent?.enabled ? "MCP 已开启" : "让 AI 帮你配置"}</span>
        <Icon id="right" />
      </button>
      {expanded && (
        <div className="agent-options">
          <p className="note">让这台电脑上的 AI 软件（如 Codex）通过 MCP 帮你配置工作台，只对当前资料库有效。</p>
          <p className="note">AI 能运行一键配置，查看备份、镜像、题库的状态和题量。MCP 不提供笔记和题目正文。连接题库前会弹窗让你确认。</p>
          <div className="ky-settings-actions">
            <button type="button" className="ghost hit" disabled={busy} onClick={() => void run("codex")}>一键接入 Codex</button>
            <button type="button" className="ghost hit" disabled={busy} onClick={() => void run("copy")}>开启并复制 MCP 配置</button>
          </div>
          <p className="note">接入 Codex（会修改它的配置文件 config.toml）：</p>
          <ol className="note">
            <li>点「一键接入 Codex」开启 MCP。</li>
            <li>点下方出现的「复制配置指令」。</li>
            <li>重启 Codex，把指令粘贴发给它。使用期间保持工作台打开。</li>
          </ol>
          <p className="note">其他 AI 软件：点「开启并复制 MCP 配置」，粘贴到它的 MCP 设置里。</p>
          {agent?.enabled && (
            <div className="ky-settings-actions">
              <button type="button" className="ghost hit" disabled={busy} onClick={() => void run("prompt")}>复制配置指令</button>
              <button type="button" className="ghost hit" disabled={busy} onClick={() => void run("disable")}>关闭 MCP</button>
            </div>
          )}
          {agent?.message && <p className="note" role="status">{agent.message}</p>}
        </div>
      )}
      {failed && <p role="alert">{failed}</p>}
    </section>
  );
}
