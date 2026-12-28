import { useEffect, useState } from "react";
import { BackupPanel, type BackupDesktopBridge } from "./backup";

export type RecoveryReason =
  | "missing-offline"
  | "permission-denied"
  | "locked"
  | "corrupt-db"
  | "version-too-new"
  | "corrupt-settings"
  | "open-failed";

export interface RecoveryLockHolder {
  pid: number;
  hostname: string;
  startedAt: string;
  userDataDir?: string;
}

export type DesktopStartupState =
  | {
      mode: "ready";
      dataDir: string;
      configured: boolean;
      workspaceId: string;
      directoryOwnership: string;
    }
  | {
      mode: "recovery";
      reason: RecoveryReason;
      title: string;
      message: string;
      configuredPath: string | null;
      pointerPreserved: boolean;
      lockHolder?: RecoveryLockHolder | null;
      unknownMigrations?: string[];
      foundVersion?: number;
      logPath: string;
      recentLogLines: string[];
    };

export interface RecoveryDesktopBridge extends BackupDesktopBridge {
  getStartupState(): Promise<DesktopStartupState | null>;
  recoveryRetry(): Promise<{ status: "ready" | "recovery"; state: DesktopStartupState }>;
  recoveryRelocate(): Promise<
    | { status: "switched"; dataDir: string }
    | { status: "cancelled" }
    | { status: "rejected"; message: string }
  >;
  recoveryCreateNew(options: { confirmed: boolean }): Promise<
    | { status: "switched"; dataDir: string }
    | { status: "cancelled" }
    | { status: "rejected"; message: string }
  >;
  recoveryOpenLogDir(): Promise<{ ok: boolean; logPath: string }>;
}

export function DiagnosticPreview({ lines }: { lines: string[] }) {
  if (!lines.length) return <p className="note">暂无日志记录。</p>;
  const text = lines.join("\n") + "\n";
  return (
    <>
      <p className="note">只导出下方预览的记录。分享前请先检查内容。</p>
      <pre className="recovery-log">{text}</pre>
      <a download="workbench-diagnostics.txt" href={"data:text/plain;charset=utf-8," + encodeURIComponent(text)}>
        导出已预览的日志
      </a>
    </>
  );
}

const REASON_LABELS: Record<RecoveryReason, string> = {
  "missing-offline": "目录离线或缺失",
  "permission-denied": "权限不足",
  locked: "目录被占用",
  "corrupt-db": "数据库损坏",
  "version-too-new": "版本过高",
  "corrupt-settings": "设置损坏",
  "open-failed": "打开失败",
};

export function RecoveryScreen({
  bridge,
  initialState,
  onRecovered,
}: {
  bridge: RecoveryDesktopBridge;
  initialState: Extract<DesktopStartupState, { mode: "recovery" }>;
  onRecovered: (state: Extract<DesktopStartupState, { mode: "ready" }>) => void;
}) {
  const [state, setState] = useState(initialState);
  const [busy, setBusy] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);
  const [showLog, setShowLog] = useState(false);
  const [showBackup, setShowBackup] = useState(false);
  const [confirmNew, setConfirmNew] = useState(false);

  useEffect(() => {
    setState(initialState);
  }, [initialState]);

  useEffect(() => {
    document.title = `${state.title} 工作台`;
  }, [state.title]);

  async function runRetry(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await bridge.recoveryRetry();
      if (result.status === "ready" && result.state.mode === "ready") {
        onRecovered(result.state);
        return;
      }
      if (result.state.mode === "recovery") {
        setState(result.state);
        setFeedback("仍未能打开当前工作区，原始指针已保留。");
      }
    } catch {
      setFeedback("重试失败，请检查目录状态后再试。");
    } finally {
      setBusy(false);
    }
  }

  async function runRelocate(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await bridge.recoveryRelocate();
      if (result.status === "rejected") {
        setFeedback(result.message);
      } else if (result.status === "switched") {
        const refreshed = await bridge.getStartupState();
        if (refreshed?.mode === "ready") {
          onRecovered(refreshed);
        }
      }
    } catch {
      setFeedback("没能定位并打开所选目录。");
    } finally {
      setBusy(false);
    }
  }

  async function runCreateNew(): Promise<void> {
    if (busy) return;
    setBusy(true);
    setFeedback(null);
    try {
      const result = await bridge.recoveryCreateNew({ confirmed: true });
      if (result.status === "rejected") {
        setFeedback(result.message);
      } else if (result.status === "switched") {
        setConfirmNew(false);
        const refreshed = await bridge.getStartupState();
        if (refreshed?.mode === "ready") {
          onRecovered(refreshed);
        }
      }
    } catch {
      setFeedback("没能切换到新目录。");
    } finally {
      setBusy(false);
    }
  }

  async function toggleLog(): Promise<void> {
    if (!showLog) {
      try {
        const fresh = await bridge.getStartupState();
        if (fresh?.mode === "recovery") {
          setState(fresh);
        }
      } catch {
        // Keep current log lines if refresh fails
      }
    }
    setShowLog((open) => !open);
  }

  async function openLogDir(): Promise<void> {
    setFeedback(null);
    try {
      await bridge.recoveryOpenLogDir();
    } catch {
      setFeedback("没能打开日志所在位置。");
    }
  }

  return (
    <main className="recovery-page" data-recovery-screen data-recovery-reason={state.reason}>
      <div className="sheet recovery-sheet">
        <header className="recovery-head">
          <span className="badge">{REASON_LABELS[state.reason]}</span>
          <h1>{state.title}</h1>
          <p className="note">{state.message}</p>
        </header>

        <section className="card recovery-card" aria-label="工作区状态">
          <p className="recovery-notice">原始目录指针已保留，不会自动覆盖。</p>
          {state.configuredPath ? (
            <div className="recovery-field">
              <span className="recovery-label">当前记录的路径</span>
              <p className="data-dir-path" data-recovery-pointer>{state.configuredPath}</p>
            </div>
          ) : null}

          {state.lockHolder ? (
            <div className="recovery-field" data-recovery-lock-holder>
              <span className="recovery-label">占用进程信息</span>
              <p className="note ky-num">
                PID {state.lockHolder.pid}，主机 {state.lockHolder.hostname}，启动时间 {state.lockHolder.startedAt}
              </p>
            </div>
          ) : null}

          {state.reason === "version-too-new" ? (
            <div className="recovery-field" data-recovery-version-info>
              <span className="recovery-label">检测到的版本信息</span>
              <p className="note ky-num">
                {state.foundVersion !== undefined ? `发现版本 ${state.foundVersion}` : "存在高于当前程序支持的迁移记录"}
              </p>
              {state.unknownMigrations && state.unknownMigrations.length > 0 ? (
                <ul className="recovery-list">
                  {state.unknownMigrations.map((name) => (
                    <li key={name}>{name}</li>
                  ))}
                </ul>
              ) : null}
            </div>
          ) : null}

          {feedback ? <p role="alert" className="recovery-feedback">{feedback}</p> : null}

          <div className="recovery-actions">
            <button type="button" className="primary hit" disabled={busy} onClick={() => void runRetry()}>
              {busy ? "正在重试" : "重试打开"}
            </button>
            <button type="button" className="ghost hit" disabled={busy} onClick={() => void runRelocate()}>
              定位原库
            </button>
            <button
              type="button"
              className="ghost hit"
              disabled={busy}
              aria-expanded={confirmNew}
              onClick={() => setConfirmNew((value) => !value)}
            >
              选择或新建其他目录
            </button>
            <button
              type="button"
              className="ghost hit"
              aria-expanded={showLog}
              onClick={() => void toggleLog()}
            >
              {showLog ? "收起日志" : "查看日志"}
            </button>
            <button
              type="button"
              className="ghost hit"
              aria-expanded={showBackup}
              onClick={() => setShowBackup((value) => !value)}
            >
              从备份恢复
            </button>
          </div>
        </section>

        {confirmNew ? (
          <section className="card recovery-panel" data-recovery-create-confirm aria-label="确认切换新目录">
            <h2>确认改用其他目录</h2>
            <p className="note">确认后才会更新当前数据目录指针。原目录中的文件不会被删除或改动。</p>
            <div className="recovery-actions">
              <button type="button" className="ghost hit" disabled={busy} onClick={() => void runCreateNew()}>
                确认并选择目录
              </button>
              <button type="button" className="ghost hit" disabled={busy} onClick={() => setConfirmNew(false)}>
                取消
              </button>
            </div>
          </section>
        ) : null}

        {showBackup ? (
          <section className="card recovery-panel" data-recovery-backup aria-label="从备份恢复">
            <h2>从备份恢复</h2>
            <p className="note">
              备份会恢复到空文件夹并逐个核对，原目录不会改动。核对完成后再选择是否改用恢复后的资料库。
            </p>
            <BackupPanel
              bridge={bridge}
              recovery
              onOpened={async () => {
                const refreshed = await bridge.getStartupState();
                if (refreshed?.mode === "ready") onRecovered(refreshed);
              }}
            />
            <div className="recovery-actions">
              <button type="button" className="ghost hit" disabled={busy} onClick={() => void runRelocate()}>
                选择已恢复的目录
              </button>
            </div>
          </section>
        ) : null}

        {showLog ? (
          <section className="card recovery-panel" data-recovery-log-panel aria-label="脱敏诊断日志">
            <div className="recovery-panel-head">
              <h2>诊断日志</h2>
              <button type="button" className="ghost hit" onClick={() => void openLogDir()}>
                打开日志位置
              </button>
            </div>
            <p className="note data-dir-path">{state.logPath}</p>
            <DiagnosticPreview lines={state.recentLogLines} />
          </section>
        ) : null}
      </div>
    </main>
  );
}
