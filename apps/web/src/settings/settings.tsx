// 设置页。
import type { DesktopBridge, WorkspaceStatus, MirrorStatus } from "@workbench/desktop-contract";
import { useState, useEffect, useRef } from "react";
import { loadWorkspaceStatus, rebuildMirror, switchMirrorDir } from "../api/desktop-workspace";
import { DiagnosticPreview } from "./recovery";
import { desktopBridge } from "../platform/desktop";
import { loadModules, setModuleEnabled, type ModuleView } from "../api/settings";
import { QuickSetup } from "../kaoyan/quick-setup";
import { KaoyanSettingsCard } from "../kaoyan/kaoyan-settings";
import { ACCENT_PRESETS, type Accent } from "./accent";
import { latestWriter } from "../api/latest-write";
import { GoalSettings } from "../subjects/subjects";
import { BackupPanel } from "./backup";

export function MirrorNotice({ bridge }: { bridge: DesktopBridge }) {
  const [message, setMessage] = useState("");
  useEffect(() => {
    let sequence = 0;
    async function refresh() {
      const ticket = ++sequence;
      try {
        const { mirror } = await loadWorkspaceStatus();
        if (ticket !== sequence) return;
        setMessage(mirror?.bodyPending ? "正文已保存，镜像待更新。" :
          mirror?.lastError || mirror?.conflicts.length ? "镜像待更新。" : "");
      } catch {
        // 无法读取状态时保留上一条提醒。
      }
    }
    const unsubscribe = bridge.onMirrorChange(refresh);
    void refresh();
    return () => { sequence++; unsubscribe(); };
  }, [bridge]);
  return message ? (
    <p role="alert" data-mirror-pending>
      {message}<a href="#/settings">在设置中检查镜像</a>
    </p>
  ) : null;
}

function DiagnosticsRow({ bridge }: { bridge: DesktopBridge }) {
  const [lines, setLines] = useState<string[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [failed, setFailed] = useState(false);
  async function preview() {
    setFailed(false);
    setLoading(true);
    try {
      setLines(await bridge.readDiagnostics());
    } catch {
      setFailed(true);
      setLines(null);
    } finally {
      setLoading(false);
    }
  }
  return (
    <div className="card stack" data-diagnostics>
      <details className="settings-more">
        <summary>诊断日志</summary>
        <p className="note">最近 40 条本地记录，仅包含时间、版本、操作编号、处理阶段、状态和错误码。</p>
        <div className="ky-settings-actions">
          <button className="ghost hit" type="button" disabled={loading} onClick={() => void preview()}>
            {loading ? "正在读取" : lines ? "刷新日志" : "预览日志"}
          </button>
          {lines ? <button className="ghost hit" type="button" onClick={() => setLines(null)}>收起</button> : null}
        </div>
        {failed ? <p role="alert">无法读取日志，请检查磁盘后重试。</p> : null}
        {lines ? <DiagnosticPreview lines={lines} /> : null}
      </details>
    </div>
  );
}

/** 原镜像目录里有陌生文件时改用的目录名。 */
const SPARE_MIRROR_DIR = "mirror-workbench";

function DataDirSettings() {
  const bridge = desktopBridge();
  const [dataDir, setDataDir] = useState<string | null>(null);
  const [workspaceStatus, setWorkspaceStatus] = useState<WorkspaceStatus | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  async function refreshStatus(aliveRef?: { current: boolean }): Promise<void> {
    try {
      const status = await loadWorkspaceStatus();
      if (!aliveRef || aliveRef.current) {
        setWorkspaceStatus(status);
      }
    } catch {
      // 读取失败时保留上一次的状态。
    }
  }

  useEffect(() => {
    if (!bridge) {
      return;
    }
    const aliveRef = { current: true };
    bridge.getDataDir().then(
      (state) => {
        if (aliveRef.current) setDataDir(state.dataDir);
      },
      () => {
        if (aliveRef.current) setFailed("没能读取数据目录");
      },
    );
    const unsubscribe = bridge.onMirrorChange(() => { void refreshStatus(aliveRef); });
    void refreshStatus(aliveRef);
    return () => {
      unsubscribe();
      aliveRef.current = false;
    };
  }, [bridge]);

  if (!bridge) {
    return null;
  }

  async function change(migrate: boolean) {
    if (!bridge || busy) return;
    setFailed(null);
    setNotice(null);
    setBusy(true);
    try {
      const result = migrate ? await bridge.pickDataDir({ migrate: true }) : await bridge.pickDataDir();
      if (result.status === "switched") {
        setDataDir(result.dataDir);
        void refreshStatus();
      } else if (result.status === "rejected") {
        setFailed(result.message);
      }
    } catch {
      setFailed(migrate ? "没能迁移数据目录" : "没能更换数据目录");
    } finally {
      setBusy(false);
    }
  }

  async function updateMirror(run: () => Promise<MirrorStatus | null>, text: { done: string; pending: string; failed: string }) {
    if (busy) return;
    setFailed(null);
    setNotice(null);
    setBusy(true);
    try {
      const mirror = await run();
      setWorkspaceStatus((current) => current ? { ...current, mirror } : current);
      if (!mirror || mirror.lastError || mirror.conflicts.length) setFailed(text.pending);
      else setNotice(text.done);
    } catch {
      setFailed(text.failed);
    } finally {
      setBusy(false);
    }
  }

  const mirror = workspaceStatus?.mirror ?? null;
  const hasMirrorIssues = Boolean(mirror && (mirror.conflicts.length > 0 || mirror.legacyDetected || mirror.lastError));

  return (
    <div className="card data-dir" data-desktop-data-dir>
      <h2>数据目录</h2>
      {dataDir !== null ? <p className="data-dir-path">{dataDir}</p> : null}
      <details className="settings-more" data-dir-details open={hasMirrorIssues || undefined}>
        <summary>管理目录和镜像</summary>
        {workspaceStatus ? (
          <p className="note ky-num" data-workspace-id={workspaceStatus.workspaceId}>
            工作区标识 {workspaceStatus.workspaceId}
          </p>
        ) : null}
        {mirror ? (
          <p className="note">
            当前镜像目录 {mirror.mirrorDirName}
          </p>
        ) : null}
        {hasMirrorIssues && mirror ? (
          <div className="mirror-conflicts" data-mirror-conflicts role="status">
            <p className="note">
              {mirror.lastError
                ? `镜像状态异常：${mirror.lastError}`
                : `检测到 ${mirror.conflicts.length} 处未托管或外部改动项，原文件已保留。`}
            </p>
            {mirror.legacyDetected ? (
              <p className="note">发现已有镜像目录缺少清单记录，未改动现有陌生文件。可另建纯净镜像目录。</p>
            ) : null}
            {mirror.conflicts.length > 0 ? (
              <ul className="recovery-list">
                {mirror.conflicts.slice(0, 10).map((item) => (
                  <li key={`${item.reason}:${item.relativePath}`}>
                    {item.relativePath}（{item.detail}）
                  </li>
                ))}
              </ul>
            ) : null}
            {mirror.conflicts.length > 10 ? (
              <p className="note">其余 {mirror.conflicts.length - 10} 项已同样保留。</p>
            ) : null}
          </div>
        ) : null}
        {notice ? <p role="status" className="note">{notice}</p> : null}
        {failed ? <p role="alert">{failed}</p> : null}
        <div className="ky-settings-actions">
          <button type="button" className="ghost hit" disabled={busy} onClick={() => void change(false)}>
            更换目录
          </button>
          <button type="button" className="ghost hit" disabled={busy} onClick={() => void change(true)}>
            迁移并更换目录
          </button>
          <button type="button" className="ghost hit" disabled={busy} onClick={() => void updateMirror(rebuildMirror, {
            done: "已完成镜像检查与更新。",
            pending: "镜像仍待更新。请检查目录或被保留的文件后重试。",
            failed: "没能重建镜像",
          })}>
            重建镜像
          </button>
          {hasMirrorIssues && mirror?.mirrorDirName !== SPARE_MIRROR_DIR ? (
            <button type="button" className="ghost hit" disabled={busy} onClick={() => void updateMirror(() => switchMirrorDir(SPARE_MIRROR_DIR), {
              done: `已切换到新的镜像目录 ${SPARE_MIRROR_DIR}，原有目录内容已保留。`,
              pending: "已切换目录，镜像仍待更新。请检查新目录后重试。",
              failed: "没能另建镜像目录",
            })}>
              另建镜像目录
            </button>
          ) : null}
        </div>
      </details>
    </div>
  );
}

export function Settings({ label, accent }: { label: string; accent: Accent }) {
  const [modules, setModules] = useState<ModuleView[] | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [saveFailed, setSaveFailed] = useState(false);
  const [accentSaveFailed, setAccentSaveFailed] = useState(false);
  const toggles = useRef(new Map<string, (enabled: boolean) => Promise<void>>());

  useEffect(() => {
    let alive = true;
    loadModules().then(
      (rows) => {
        if (alive) setModules(rows);
      },
      () => {
        if (alive) setLoadFailed(true);
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  async function pick(hex: string | null) {
    if (accent.phase !== "ready") {
      return;
    }
    setAccentSaveFailed(false);
    try {
      await accent.choose(hex);
    } catch {
      setAccentSaveFailed(true);
    }
  }

  async function onToggle(mod: ModuleView, next: boolean) {
    let write = toggles.current.get(mod.id);
    if (!write) {
      write = latestWriter(mod.enabled, (enabled) => setModuleEnabled(mod.id, enabled), (enabled) =>
        setModules((current) => current?.map((item) => (item.id === mod.id ? { ...item, enabled } : item)) ?? current),
      );
      toggles.current.set(mod.id, write);
    }
    setSaveFailed(false);
    try {
      await write(next);
    } catch {
      setSaveFailed(true);
    }
  }

  const bridge = desktopBridge();
  return (
    <div className="sheet settings-sheet">
      <h1>{label}</h1>
      <div className="stack">
      {bridge ? <QuickSetup bridge={bridge} /> : null}
      {bridge ? <KaoyanSettingsCard /> : null}
      {modules === null && !loadFailed ? <p role="status" className="loading">正在读取</p> : null}
      {loadFailed ? <p role="alert">没能读取模块</p> : null}
      {saveFailed ? <p role="alert">没能保存开关</p> : null}
      {accent.phase === "failed" ? <p role="alert">没能读取重点色</p> : null}
      {accentSaveFailed ? <p role="alert">没能保存重点色</p> : null}
      {modules !== null && modules.length === 0 ? <p className="card">这里还没有内容</p> : null}
      {modules !== null && modules.length > 0 ? (
        <div className="settings">
          <ul>
            {modules.map((mod) => (
              <li key={mod.id}>
                <label className="switch">
                  <span>{mod.title}</span>
                  <input
                    type="checkbox"
                    checked={mod.enabled}
                    onChange={(event) => {
                      onToggle(mod, event.currentTarget.checked);
                    }}
                  />
                </label>
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      {accent.phase === "ready" ? (
        <div className="card">
          <fieldset className="accent-picker">
          <legend>重点色</legend>
          {ACCENT_PRESETS.map((item) => (
            <label key={item.hex}>
              <input
                type="radio"
                name="accent"
                value={item.hex}
                checked={accent.value === item.hex}
                onChange={() => {
                  void pick(item.hex);
                }}
              />
              <span className="chip" style={{ backgroundColor: item.hex }} aria-hidden="true" />
              {item.name}
            </label>
          ))}
          <label>
            <input
              type="radio"
              name="accent"
              value="default"
              checked={accent.value === null}
              onChange={() => {
                void pick(null);
              }}
            />
            <span className="chip chip-default" aria-hidden="true" />
            恢复默认（黑白）
          </label>
          <label>
            自定义
            <input
              type="color"
              value={accent.value ?? "#000000"}
              onChange={(event) => {
                void pick(event.currentTarget.value);
              }}
            />
          </label>
          </fieldset>
        </div>
      ) : null}
      <GoalSettings />
      <DataDirSettings />
      {bridge ? (
        <div className="card" data-backup-settings>
          <h2>备份与恢复</h2>
          <BackupPanel bridge={bridge} />
        </div>
      ) : null}
      {bridge ? <DiagnosticsRow bridge={bridge} /> : null}
      </div>
    </div>
  );
}
