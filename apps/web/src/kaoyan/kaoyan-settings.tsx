// 绑定台账和技能库的设置。
import { desktopBridge } from "../platform/desktop";
import { useState, useEffect, useCallback } from "react";
import { fetchKaoyanStatus, fetchKaoyanModel, checkKaoyanWorkspace, type KaoyanLoad } from "../api/kaoyan";
import { QuickSetup } from "./quick-setup";
import type { KaoyanStatus } from "../api/kaoyan-model";

const SUBJECTS: Record<string, string> = {
  vocab: "难词", reading: "阅读", writing: "写作", math: "数学", politics: "政治", major: "专业课", weekly: "周练",
};

// ---------- 配置引导与设置卡片 ----------

function KaoyanConfigForm({ onSaved }: { onSaved: () => void }) {
  const bridge = desktopBridge();
  const [candidate, setCandidate] = useState<Record<string, string> | null>(null);
  const [changed, setChanged] = useState(false);
  const [profilePath, setProfilePath] = useState("");
  const [skillsRoot, setSkillsRoot] = useState("");
  const [pythonPath, setPythonPath] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (!bridge) return;
    bridge.getKaoyanConfig().then(
      (loaded) => {
        if (loaded.kind === "configured") {
          setProfilePath(loaded.config.profilePath);
          setSkillsRoot(loaded.config.skillsRoot);
          setPythonPath(loaded.config.pythonPath ?? "");
        }
      },
      () => undefined,
    );
  }, [bridge]);

  if (!bridge) return <p role="alert">浏览器里不能选择本机目录，请在桌面应用中设置。</p>;

  async function pick(kind: "profile" | "root" | "python") {
    if (!bridge) return;
    setMessage(null);
    const result =
      kind === "profile"
        ? await bridge.pickKaoyanProfile()
        : kind === "python"
          ? await bridge.pickKaoyanPython()
          : await bridge.pickKaoyanSkillsRoot();
    if (result.status !== "picked") return;
    setCandidate(null);
    if (kind !== "python") setChanged(true);
    if (kind === "profile") setProfilePath(result.path);
    else if (kind === "python") setPythonPath(result.path);
    else setSkillsRoot(result.path);
  }

  async function save() {
    if (!bridge) return;
    setBusy(true);
    setMessage(null);
    try {
      const trimmedPython = pythonPath.trim();
      const config = {
        profilePath,
        skillsRoot,
        ...(trimmedPython === "" ? {} : { pythonPath: trimmedPython }),
      };
      if (changed && !candidate) {
        const preview = await bridge.previewKaoyanConfig(config);
        if ("message" in preview) setMessage(preview.message);
        else setCandidate(preview.paths);
        return;
      }
      const result = await bridge.saveKaoyanConfig(config);
      if (result.status === "rejected") {
        setMessage(result.message);
        return;
      }
      setChanged(false);
      setCandidate(null);
      setPythonPath(result.config.pythonPath ?? "");
      onSaved();
    } catch {
      setMessage("没能保存考研题库配置，检查目录权限后重试。");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ky-config" data-ky-config>
      <p className="note">分别选个人题库配置文件（profile.json）和考研脚本目录（kaoyan-skills），Python 留空会自动找。</p>
      <div className="ky-config-row">
        <button type="button" className="ghost hit" disabled={busy} onClick={() => void pick("profile")}>
          选择 profile.json
        </button>
        <span className="ky-path">{profilePath === "" ? "尚未选择" : profilePath}</span>
      </div>
      <div className="ky-config-row">
        <button type="button" className="ghost hit" disabled={busy} onClick={() => void pick("root")}>
          选择 kaoyan-skills 目录
        </button>
        <span className="ky-path">{skillsRoot === "" ? "尚未选择" : skillsRoot}</span>
      </div>
      <div className="ky-config-row">
        <button type="button" className="ghost hit" disabled={busy} onClick={() => void pick("python")}>
          选择 Python
        </button>
        <input
          type="text"
          className="ky-config-input"
          disabled={busy}
          aria-label="自定义 Python 路径"
          placeholder="留空则自动找 Python 3.10 或更高版本"
          value={pythonPath}
          onChange={(event) => {
            setMessage(null);
            setPythonPath(event.target.value);
          }}
        />
        <button
          type="button"
          className="ghost hit"
          disabled={busy || pythonPath === ""}
          onClick={() => {
            setMessage(null);
            setCandidate(null);
            setPythonPath("");
          }}
        >
          清空
        </button>
      </div>
      {candidate ? (
        <div role="status">
          <p className="note">核对下面要连接的科目路径。确认后先只读打开，不会改文件。</p>
          {Object.entries(candidate).map(([key, path]) => (
            <p className="ky-path" key={key}>{SUBJECTS[key] ?? key}　{path || "未配置"}</p>
          ))}
        </div>
      ) : null}
      {message ? <p role="alert">{message}</p> : null}
      <div>
        <button
          type="button"
          className="ghost hit"
          disabled={busy || profilePath === "" || skillsRoot === ""}
          onClick={() => void save()}
        >
          {candidate ? "确认路径并保存" : changed ? "预览路径" : "保存配置"}
        </button>
      </div>
    </div>
  );
}

export function SetupGuide({ load, onSaved }: { load: Exclude<KaoyanLoad, { kind: "ready" }>; onSaved: () => void }) {
  const title =
    load.kind === "unconfigured" ? "尚未连接考研题库" : load.kind === "python-missing" ? "没找到 Python" : "没能读取考研题库";
  const detail =
    load.kind === "unconfigured"
      ? "连接考研题库后，这里会显示今天的复习任务。连接后默认只读，不会改动原题库。"
      : load.message;
  const bridge = desktopBridge();
  return (
    <section className="ky-setup" data-ky-state={load.kind}>
      <h2>{title}</h2>
      <p className="note">{detail}</p>
      {load.kind !== "unconfigured" ? (
        <button type="button" className="ghost hit" onClick={onSaved}>
          重新读取
        </button>
      ) : null}
      {bridge && <QuickSetup bridge={bridge} />}
      <details className="settings-more">
        <summary>手动配置</summary>
        <KaoyanConfigForm onSaved={onSaved} />
      </details>
    </section>
  );
}

export function KaoyanSettingsCard() {
  const bridge = desktopBridge();
  const [status, setStatus] = useState<KaoyanStatus | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  const read = useCallback(async () => {
    setStatus(await fetchKaoyanStatus());
  }, []);

  useEffect(() => {
    void read();
    return desktopBridge()?.onSetupChange(() => { void read(); });
  }, [read]);

  if (!bridge) return null;

  async function refresh() {
    setFailed(null);
    const next = await fetchKaoyanModel(true);
    setNotice(next.kind === "ready" ? "题库数据已刷新。" : "刷新失败，检查题库路径或 Python 后重试。");
    await read();
  }

  async function clear() {
    if (!bridge) return;
    setFailed(null);
    try {
      await bridge.clearKaoyanConfig();
      setNotice("已断开考研题库连接，原题库未改动。");
      await read();
    } catch {
      setFailed("没能断开连接，检查资料库权限后重试。");
    }
  }

  async function check() {
    if (!bridge || status?.state !== "ready") return;
    const { binding } = status;
    setChecking(true);
    setFailed(null);
    setNotice(null);
    try {
      const picked = binding.pending ? null : await bridge.pickKaoyanProfile();
      if (picked?.status === "cancelled") return;
      const error = await checkKaoyanWorkspace(binding, picked?.path);
      if (error) setFailed(error);
      else setNotice(binding.pending ? "原题库已记录这笔操作，无需重复提交。" : "题库备份已核验，本次连接可写回评分（会改动原题库）。");
      await read();
    } catch {
      setFailed("核对失败，检查原题库和题库备份是否完整后重试。");
    } finally {
      setChecking(false);
    }
  }

  const summary =
    status === null
      ? "正在读取"
      : status.state === "ready"
        ? "已连接 " + status.inspect.workspace + "，统计日期 " + status.inspect.as_of
        : status.state === "unconfigured"
          ? "尚未连接考研题库。只记笔记、看 PDF 可以跳过。"
          : status.message;

  return (
    <div className="card ky-settings" data-ky-settings>
      <h2>考研题库</h2>
      <p className="note" role={status === null ? "status" : undefined} data-ky-settings-status>
        {summary}
      </p>
      {status?.state === "ready" ? (
        <div data-ky-binding>
          <details className="settings-more">
            <summary>查看连接详情</summary>
            <p className="ky-path">Python {status.binding.pythonVersion}　{status.binding.python}</p>
            <p className="note">题库看板版本 {status.binding.builderVersion}，考试日期 {status.binding.examDate || "未设置"}</p>
            {Object.entries(status.binding.paths).map(([subject, path]) => (
              <p className="ky-path" key={subject}>
                {SUBJECTS[subject] ?? subject}　{path || "未配置"}
                {status.binding.scripts[subject] ? " （脚本校验码 " + status.binding.scripts[subject].slice(0, 8) + "）" : ""}
              </p>
            ))}
          </details>
          {status.binding.writable ? <p className="note">已核验题库备份，本次连接可写回评分（会改动原题库，重连或重启后需重新核验）。</p> : (
            <>
              <p className="ky-path">{status.binding.pending
                ? "上次写回结果待核对，已暂停写回。操作编号 " + status.binding.pending
                : "当前只读。评分会直接改动原题库，要先选一份另存的题库备份来核验（工作台的备份不含题库）。"}</p>
              <button type="button" className="ghost hit" disabled={checking} data-ky-verify onClick={() => void check()}>
                {checking ? "正在核对" : status.binding.pending ? "核对原题库" : "选择并核验题库备份"}
              </button>
            </>
          )}
        </div>
      ) : null}
      {failed ? <p role="alert">{failed}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      <details className="settings-more">
        <summary>手动配置</summary>
        <KaoyanConfigForm
          key={status?.state}
          onSaved={() => {
            setFailed(null);
            setNotice("已保存配置，当前只读。");
            void read();
          }}
        />
        <div className="ky-settings-actions">
          <button type="button" className="ghost hit" onClick={() => void refresh()}>
            刷新题库
          </button>
          <button type="button" className="ghost hit" onClick={() => void clear()}>
            断开连接
          </button>
        </div>
      </details>
    </div>
  );
}
