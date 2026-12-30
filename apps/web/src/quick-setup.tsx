import { useEffect, useState } from "react";
import { Icon } from "./icon";

const connections = {
  connected: "考研题库已连接。现在可以只读浏览。",
  existing: "已保留当前考研连接。",
  "missing-profile": "没找到个人题库。可以让 Agent 帮你准备，或手动选择已有题库。",
  "missing-skills": "已有题库，还缺 kaoyan-skills。请让 Agent 帮你准备，或手动选择脚本目录。",
  "python-missing": "请安装 Python 3.10 或更高版本，或手动选择解释器。",
  ambiguous: "发现多份题库或脚本，未自动选择。请展开「手动配置」指定一份。",
  invalid: "考研路径或内容无法核实。请展开「手动配置」检查原来的连接。",
  pending: "有待核对或恢复的考研数据，请先在设置中处理。",
  cancelled: "已跳过考研连接，笔记和文件库可以照常使用。",
  failed: "考研配置未完成。请检查目录权限后重试。",
};

type SetupReport = {
  backup: "ready" | "busy" | "attention" | "none";
  mirror: "ready" | "pending" | "attention";
  kaoyan: keyof typeof connections;
  sameVolume: boolean;
};
type AgentAction = "status" | "copy" | "codex" | "prompt" | "disable";
type AgentState = { enabled: boolean; message?: string; error?: string };

export interface SetupBridge {
  quickSetup(): Promise<SetupReport | { error: string }>;
  agentAccess(action: AgentAction): Promise<AgentState>;
  onSetupChange(callback: (report: SetupReport) => void): () => void;
}

function SetupResult({ report }: { report: SetupReport }) {
  const linked = report.kaoyan === "connected" || report.kaoyan === "existing";
  return (
    <div className="setup-result" role="status" data-setup-result>
      <p><Icon id="tick" />资料库可用，保存位置未变</p>
      <p><Icon id={report.backup === "ready" ? "tick" : "uncertain"} />
        {report.backup === "ready" ? "已有可用备份" + (report.sameVolume ? "，建议另存一份到其他硬盘" : "") : report.backup === "busy" ? "备份或恢复正在进行" : "请在「备份与恢复」检查备份位置"}
      </p>
      <p><Icon id={report.mirror === "ready" ? "tick" : "uncertain"} />
        {report.mirror === "ready" ? "笔记镜像正常" : report.mirror === "pending" ? "笔记镜像正在更新" : "请在「数据目录」检查镜像，原文件已保留"}
      </p>
      <p><Icon id={linked ? "tick" : "uncertain"} /><span>{connections[report.kaoyan]} {linked && <a href="#/today">查看今天</a>}</span></p>
    </div>
  );
}

export function QuickSetup({ bridge }: { bridge: SetupBridge }) {
  const [busy, setBusy] = useState(false);
  const [report, setReport] = useState<SetupReport | null>(null);
  const [failed, setFailed] = useState("");
  const [agent, setAgent] = useState<AgentState | null>(null);
  const [expanded, setExpanded] = useState(false);

  useEffect(() => {
    let alive = true;
    bridge.agentAccess("status").then((value) => {
      if (alive) setAgent(value);
    }, () => { if (alive) setFailed("未能读取 Agent 状态，请重试。"); });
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
      setFailed("操作未完成，请检查当前资料库后重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card quick-setup" data-quick-setup aria-busy={busy}>
      <div className="setup-intro">
        <div>
          <h2>快速设置</h2>
          <p className="note">检查本地备份和笔记镜像，自动查找考研题库。保留已有设置。</p>
        </div>
        <button type="button" className="primary hit" disabled={busy} onClick={() => void run("setup")}>
          {busy ? "处理中…" : "一键配置"}
        </button>
      </div>
      {report && <SetupResult report={report} />}
      <button type="button" className="agent-toggle" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
        <Icon id="sliders" size={18} />
        <span>连接 Agent</span>
        <span className="note">{agent?.enabled ? "MCP 已启用" : "让 AI 帮我配置"}</span>
        <Icon id="right" />
      </button>
      {expanded && (
        <div className="agent-options">
          <p className="note">仅授权当前资料库。Agent 可建议题库路径，检查备份、题量和诊断码。运行脚本前需要你确认。MCP 不提供笔记或题目正文。</p>
          <div className="ky-settings-actions">
            <button type="button" className="ghost hit" disabled={busy} onClick={() => void run("codex")}>一键接入 Codex</button>
            <button type="button" className="ghost hit" disabled={busy} onClick={() => void run("copy")}>启用并复制 MCP 配置</button>
          </div>
          <p className="ky-path">接入 Codex 会更新本机 config.toml。其他客户端可粘贴 MCP 配置。使用时请保持工作台打开。</p>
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
