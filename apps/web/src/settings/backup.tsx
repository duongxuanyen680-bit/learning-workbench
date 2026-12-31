import type {
  BackupActionResult, BackupKind, BackupStatus, CoverageItem, CoverageStatus, DesktopBridge, ExternalKind, PickDataDirResult, RestoreReport,
} from "@workbench/desktop-contract";
import { useCallback, useEffect, useState } from "react";

const KINDS: Record<BackupKind, string> = { manual: "手动", daily: "每日", upgrade: "升级前" };
const COVERAGE: Record<CoverageStatus, string> = {
  included: "已包含", rebuild: "恢复后重建", reference: "仅记录路径", unsupported: "不支持", failed: "失败",
};
const EXTERNAL: Record<ExternalKind, { title: string; note: string }> = {
  html: { title: "网页登记", note: "启用后会重新读取原来登记的网页路径，原文件需自行保留。" },
  kaoyan: { title: "考研题库", note: "启用后会连接原题库，写回会改动原文件。只是测试恢复的话选「不启用」。" },
};
const SHOWN = 5;

function time(value: string | undefined): string {
  return value ? new Date(value).toLocaleString("zh-CN", { dateStyle: "medium", timeStyle: "short" }) : "时间未知";
}

function size(bytes: number | undefined): string {
  if (bytes === undefined) return "大小未知";
  return bytes < 1024 * 1024 ? Math.max(1, Math.round(bytes / 1024)) + " KB" : (bytes / 1024 / 1024).toFixed(1) + " MB";
}

function CoverageList({ items }: { items: CoverageItem[] }) {
  return (
    <ul className="backup-coverage">
      {items.map((item, index) => (
        <li key={index} data-coverage={item.status}>
          <span className="badge">{COVERAGE[item.status]}</span>
          <div>
            <strong>{item.label}</strong>
            <p className="note">{item.detail}</p>
            {item.path ? <p className="note data-dir-path">{item.path}</p> : null}
          </div>
        </li>
      ))}
    </ul>
  );
}

function ReportView({ report }: { report: RestoreReport }) {
  const missing = report.coverage.filter((item) => item.status === "failed").length;
  return (
    <div data-restore-report>
      <p className="note ky-num">
        已恢复到 {time(report.backup.createdAt)} 的备份，用时 {(report.durationMs / 1000).toFixed(1)} 秒。
        核对了 {report.files} 个文件、{report.attachments.checked} 个附件和{" "}
        {report.tables.reduce((sum, table) => sum + table.rows, 0)} 条记录，已试开确认能用。
      </p>
      {missing || report.foreignKeyIssues ? (
        <p className="note ky-num">
          有 {missing} 项内容在备份时已缺失或损坏，{report.foreignKeyIssues} 条关联异常，展开下方「覆盖范围」查看。
        </p>
      ) : null}
      <p className="note data-dir-path">{report.targetDir}</p>
      <details>
        <summary>覆盖范围</summary>
        <CoverageList items={report.coverage} />
      </details>
    </div>
  );
}

export function BackupPanel({ bridge, recovery = false, onOpened }: {
  bridge: DesktopBridge;
  recovery?: boolean;
  onOpened?: () => void | Promise<void>;
}) {
  const [status, setStatus] = useState<BackupStatus | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [report, setReport] = useState<RestoreReport | null>(null);
  const [showAll, setShowAll] = useState(false);

  const refresh = useCallback(() => bridge.getBackupStatus().then(
    (next) => { setStatus(next); setLoadFailed(false); },
    () => setLoadFailed(true),
  ), [bridge]);

  useEffect(() => bridge.onSetupChange(() => { void refresh(); }), [bridge, refresh]);

  const working = busy || !!status?.job;
  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), working ? 800 : 30_000);
    return () => window.clearInterval(timer);
  }, [refresh, working]);

  async function run(action: () => Promise<BackupActionResult | PickDataDirResult>) {
    if (busy) return;
    setBusy(true);
    setFailed(null);
    setNotice(null);
    try {
      const result = await action();
      if (result.status === "rejected") setFailed(result.message);
      else if (result.status === "created") setNotice("备份完成，文件已逐个核对。");
      else if (result.status === "restored") {
        setReport(result.report);
        setNotice("已恢复到新目录，当前资料库未改动。核对无误后再点「改用恢复后的资料库」。");
      } else if (result.status === "switched") await onOpened?.();
      await refresh();
    } catch {
      setFailed("操作没完成，检查磁盘空间和权限后重试。");
    } finally {
      setBusy(false);
    }
  }

  if (status === null) {
    return loadFailed ? (
      <>
        <p role="alert">没能读取备份状态，点重试再查一次。</p>
        <button type="button" className="ghost hit" onClick={() => void refresh()}>重试</button>
      </>
    ) : <p role="status" className="loading">正在读取备份</p>;
  }

  const own = status.backups.filter((item) => item.state === "ok" && (recovery || item.workspaceId === status.workspaceId));
  const latest = own[0];
  const shown = showAll ? status.backups : status.backups.slice(0, SHOWN);
  const job = status.job;
  const disabled = working;

  return (
    <div className="backup-panel" data-backup-panel>
      {latest ? (
        <div>
          <p data-backup-usable>
            <strong>{latest.problems ? "备份可用，但不完整" : "备份可用"}</strong>
          </p>
          <p className="note ky-num">
            最近一次备份：{time(latest.createdAt)}，含 {latest.attachments ?? 0} 个附件，写入后已逐个核对。
            {latest.problems ? `其中 ${latest.problems} 个附件在备份前已缺失或损坏。` : ""}
          </p>
          {latest.coverage ? (
            <details>
              <summary>覆盖范围</summary>
              <CoverageList items={latest.coverage} />
            </details>
          ) : null}
        </div>
      ) : <p>{status.listFailed ? "备份位置暂时读不到，检查硬盘连接或权限后重试。" : "还没有可用的备份。"}</p>}
      {job ? (
        <p role="status" className="ky-num">
          {job.kind === "backup" ? "正在备份" : "正在恢复"}
          {job.total ? `，${job.done} / ${job.total} 个文件` : ""}
        </p>
      ) : null}
      {notice ? <p role="status" className="note">{notice}</p> : null}
      {failed ?? status.lastError ? <p role="alert">{failed ?? status.lastError}</p> : null}

      {recovery ? null : (
        <button type="button" className="ghost hit" disabled={disabled} onClick={() => void run(() => bridge.createBackup())}>
          立即备份
        </button>
      )}
      <details className="settings-more backup-more" open={recovery || undefined}>
        <summary>备份位置和恢复记录</summary>
        <div className="backup-panel">
          <p className="note ky-num" data-last-restore>
            {status.lastRestore ? `最近一次恢复：${time(status.lastRestore.at)}` : "还没有恢复过。建议先恢复到一个空文件夹试一次，确认备份能用（不改当前资料库）。"}
          </p>

          <div>
            <p className="note">备份位置</p>
            <p className="data-dir-path" data-backup-root>{status.root}</p>
            {status.location === "same" ? (
              <p className="note">与资料库在同一分区，硬盘坏了会一起丢，建议改存到移动硬盘或 U 盘。</p>
            ) : status.location === "other" ? (
              <p className="note">与资料库不在同一分区。如果还在同一块硬盘上，建议另存一份到移动硬盘或 U 盘。</p>
            ) : null}
          </div>

          <div className="ky-settings-actions">
            <button type="button" className="ghost hit" disabled={disabled} onClick={() => void run(() => bridge.pickBackupDir())}>
              更改备份位置
            </button>
            <button type="button" className="ghost hit" onClick={() => void run(() => bridge.openBackupDir())}>
              打开备份位置
            </button>
            <button type="button" className="ghost hit" disabled={disabled} onClick={() => void run(() => bridge.restoreBackup(null))}>
              从其他位置恢复
            </button>
          </div>

          {shown.length ? (
            <ul className="backup-list" aria-label="备份列表">
              {shown.map((item) => (
                <li key={item.id} data-backup-state={item.state}>
                  <div>
                    <strong className="ky-num">{item.createdAt ? time(item.createdAt) : item.id}</strong>
                    <p className="note ky-num">
                      {item.state === "damaged" ? "已损坏或不完整，无法恢复" : `${KINDS[item.kind ?? "manual"]}备份，${size(item.bytes)}`}
                      {item.state === "ok" && status.workspaceId && item.workspaceId !== status.workspaceId ? "，来自其他资料库" : ""}
                    </p>
                  </div>
                  {item.state === "ok" ? (
                    <button type="button" className="ghost hit" disabled={disabled} onClick={() => void run(() => bridge.restoreBackup(item.id))}>
                      恢复到新目录
                    </button>
                  ) : null}
                </li>
              ))}
            </ul>
          ) : null}
          {status.backups.length > SHOWN ? (
            <button type="button" className="ghost hit" aria-expanded={showAll} onClick={() => setShowAll((value) => !value)}>
              {showAll ? "收起" : `显示全部 ${status.backups.length} 份`}
            </button>
          ) : null}
        </div>
      </details>
      {report ? (
        <section aria-label="恢复结果">
          <h3>恢复结果</h3>
          <ReportView report={report} />
          <div className="ky-settings-actions">
            <button type="button" className="ghost hit" disabled={disabled} onClick={() => void run(() => bridge.openRestored())}>
              改用恢复后的资料库
            </button>
          </div>
        </section>
      ) : status.restored ? (
        <details>
          <summary>当前资料库的恢复报告</summary>
          <ReportView report={status.restored.report} />
        </details>
      ) : null}

      {status.restored?.pending.map((kind) => (
        <section key={kind} aria-label={"确认" + EXTERNAL[kind].title} data-restored-external={kind}>
          <h3>{EXTERNAL[kind].title}尚未连接</h3>
          <p className="note">{EXTERNAL[kind].note}</p>
          <div className="ky-settings-actions">
            <button type="button" className="ghost hit" disabled={disabled} onClick={() => void run(() => bridge.confirmRestoredExternal(kind, true))}>
              启用原路径
            </button>
            <button type="button" className="ghost hit" disabled={disabled} onClick={() => void run(() => bridge.confirmRestoredExternal(kind, false))}>
              不启用
            </button>
          </div>
        </section>
      ))}
    </div>
  );
}
