import { useThumb } from "./motion";
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  checkKaoyanWorkspace,
  fetchKaoyanModel,
  fetchKaoyanStatus,
  postKaoyanAction,
  refreshKaoyanModelIfChanged,
  type KaoyanItem,
  type KaoyanLoad,
  type KaoyanModel,
  type KaoyanStatus,
  type KaoyanTask,
} from "./kaoyan-api";
import { entryFromItem, KaoyanDrawer, type KaoyanDrawerEntry, type KaoyanWriteContext } from "./kaoyan-drawer";

type Picked = { status: "picked"; path: string } | { status: "cancelled" };
interface KaoyanConfigPayload {
  profilePath: string;
  skillsRoot: string;
  pythonPath?: string;
}
type ConfigLoad =
  | { kind: "unconfigured" }
  | { kind: "invalid"; message: string }
  | { kind: "configured"; config: KaoyanConfigPayload };
type SaveResult = { status: "saved"; config: KaoyanConfigPayload } | { status: "rejected"; message: string };

interface KaoyanDesktopBridge {
  pickKaoyanProfile(): Promise<Picked>;
  pickKaoyanSkillsRoot(): Promise<Picked>;
  pickKaoyanPython(): Promise<Picked>;
  getKaoyanConfig(): Promise<ConfigLoad>;
  previewKaoyanConfig(config: KaoyanConfigPayload): Promise<{ paths: Record<string, string> } | { message: string }>;
  saveKaoyanConfig(config: KaoyanConfigPayload): Promise<SaveResult>;
  clearKaoyanConfig(): Promise<{ status: "cleared" }>;
}

function kaoyanBridge(): KaoyanDesktopBridge | null {
  const bridge = window.workbenchDesktop as unknown;
  if (typeof bridge !== "object" || bridge === null || !("pickKaoyanProfile" in bridge)) return null;
  return bridge as KaoyanDesktopBridge;
}

const SUBJECTS: Record<string, string> = {
  vocab: "难词", reading: "阅读", writing: "写作", math: "数学", politics: "政治", major: "专业课", weekly: "周练",
};

const TONES = ["brown", "blue", "green", "orange", "yellow", "red"] as const;

function toneOf(model: KaoyanModel, subject: string): string {
  const index = model.enabled_subjects.indexOf(subject);
  return "ky-tone-" + TONES[(index < 0 ? 0 : index) % TONES.length];
}

function labelOf(model: KaoyanModel, subject: string): string {
  return model.subjectLabels[subject] ?? subject;
}

function skillsHref(members: string[] | null, label?: string): string {
  if (members === null) return "#/skills";
  const params = new URLSearchParams();
  params.set("members", members.join(","));
  if (label) params.set("label", label);
  return "#/skills?" + params.toString();
}

function membersFromHash(hash: string): { members: string[]; label: string } | null {
  const query = hash.indexOf("?");
  if (query === -1) return null;
  const params = new URLSearchParams(hash.slice(query + 1));
  const raw = params.get("members");
  if (raw === null) return null;
  return { members: raw.split(",").filter((id) => id !== ""), label: params.get("label") ?? "" };
}

// ---------- 数据加载与窗口聚焦时的静默刷新 ----------

type KaoyanData = {
  load: KaoyanLoad | null;
  refreshNotice: string | null;
  reload: () => Promise<void>;
  /** 写回成功后直接用响应里的完整 model 替换当前视图数据。 */
  applyModel: (model: KaoyanModel) => void;
};

let changeListeners = new Set<() => void>();

function notifyKaoyanChanged(): void {
  for (const listener of changeListeners) listener();
}

const FOCUS_REFRESH_COOLDOWN_MS = 3_000;

function useKaoyanData(): KaoyanData {
  const [load, setLoad] = useState<KaoyanLoad | null>(null);
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const loadRef = useRef<KaoyanLoad | null>(null);
  const generation = useRef(0);
  const lastFetchedAt = useRef<number>(0);
  loadRef.current = load;

  const reload = useCallback(async () => {
    const sequence = ++generation.current;
    const nextLoad = await fetchKaoyanModel(false);
    if (sequence !== generation.current) return;
    lastFetchedAt.current = Date.now();
    setLoad(nextLoad);
    setRefreshNotice(null);
  }, []);

  useEffect(() => {
    void reload();
    const onChanged = () => void reload();
    changeListeners.add(onChanged);
    return () => {
      changeListeners.delete(onChanged);
    };
  }, [reload]);

  useEffect(() => {
    let busy = false;
    const onFocus = () => {
      const current = loadRef.current;
      if (busy || current?.kind !== "ready") return;
      if (Date.now() - lastFetchedAt.current < FOCUS_REFRESH_COOLDOWN_MS) return;
      busy = true;
      lastFetchedAt.current = Date.now();
      const sequence = ++generation.current;
      refreshKaoyanModelIfChanged(current.model).then(
        (next) => {
          busy = false;
          if (sequence !== generation.current) return;
          if (next.kind === "unchanged") {
            setRefreshNotice(null);
          } else if (next.kind === "ready") {
            setLoad(next);
            setRefreshNotice(null);
          } else {
            setRefreshNotice("刷新失败，仍显示上一次的数据" + (next.kind === "error" ? "：" + next.message : ""));
          }
        },
        () => {
          busy = false;
          if (sequence !== generation.current) return;
          setRefreshNotice("刷新失败，仍显示上一次的数据");
        },
      );
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  const applyModel = useCallback((model: KaoyanModel) => {
    const current = loadRef.current;
    if (current?.kind !== "ready" || current.model.binding.id !== model.binding.id) return;
    generation.current++;
    lastFetchedAt.current = Date.now();
    setLoad({ kind: "ready", model });
    setRefreshNotice(null);
  }, []);

  return { load, refreshNotice, reload, applyModel };
}

// ---------- 配置引导与设置卡片 ----------

function KaoyanConfigForm({ onSaved, primarySave }: { onSaved: () => void; primarySave: boolean }) {
  const bridge = kaoyanBridge();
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

  if (!bridge) return <p role="alert">当前环境不能选择考研目录</p>;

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
      setMessage("没能保存考研配置");
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="ky-config" data-ky-config>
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
          placeholder="留空自动探测 Python 3.10+"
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
          <p className="note">请核对将要连接的路径。确认后先以只读方式打开。</p>
          {Object.entries(candidate).map(([key, path]) => (
            <p className="ky-path" key={key}>{SUBJECTS[key] ?? key}　{path || "未配置"}</p>
          ))}
        </div>
      ) : null}
      {message ? <p role="alert">{message}</p> : null}
      <div>
        <button
          type="button"
          className={(primarySave ? "primary" : "ghost") + " hit"}
          disabled={busy || profilePath === "" || skillsRoot === ""}
          onClick={() => void save()}
        >
          {candidate ? "确认路径并保存" : changed ? "预览路径" : "保存配置"}
        </button>
      </div>
    </div>
  );
}

function SetupGuide({ load, onSaved }: { load: Exclude<KaoyanLoad, { kind: "ready" }>; onSaved: () => void }) {
  const title =
    load.kind === "unconfigured" ? "还没有连接考研数据" : load.kind === "python-missing" ? "没有找到 Python" : "没能读取考研数据";
  const detail =
    load.kind === "unconfigured"
      ? "选择考研工作区的 profile.json 和 kaoyan-skills 目录后，这里会显示只读的学习数据。笔记和展台不受影响。"
      : load.message;
  return (
    <section className="card ky-setup" data-ky-state={load.kind}>
      <h2>{title}</h2>
      <p className="note">{detail}</p>
      {load.kind !== "unconfigured" ? (
        <button type="button" className="ghost hit" onClick={onSaved}>
          重新读取
        </button>
      ) : null}
      <KaoyanConfigForm onSaved={onSaved} primarySave={load.kind === "unconfigured"} />
    </section>
  );
}

export function KaoyanSettingsCard() {
  const bridge = kaoyanBridge();
  const [status, setStatus] = useState<KaoyanStatus | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [failed, setFailed] = useState<string | null>(null);
  const [checking, setChecking] = useState(false);

  const read = useCallback(async () => {
    setStatus(await fetchKaoyanStatus());
  }, []);

  useEffect(() => {
    void read();
  }, [read]);

  if (!bridge) return null;

  async function refresh() {
    setFailed(null);
    const next = await fetchKaoyanModel(true);
    setNotice(next.kind === "ready" ? "已刷新" : "刷新失败");
    await read();
    notifyKaoyanChanged();
  }

  async function clear() {
    if (!bridge) return;
    setFailed(null);
    try {
      await bridge.clearKaoyanConfig();
      setNotice("已清除配置");
      await read();
      notifyKaoyanChanged();
    } catch {
      setFailed("没能清除考研配置");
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
      else setNotice(binding.pending ? "在原台账中查到这笔操作，未重复写入" : "副本已核验，本次连接可写回");
      await read();
      notifyKaoyanChanged();
    } catch {
      setFailed("核对失败，请检查原台账与独立副本");
    } finally {
      setChecking(false);
    }
  }

  const summary =
    status === null
      ? "正在读取"
      : status.state === "ready"
        ? "已连接 " + status.inspect.workspace + "，基准日 " + status.inspect.as_of
        : status.state === "unconfigured"
          ? "尚未配置"
          : status.message;

  return (
    <div className="card ky-settings" data-ky-settings>
      <h2>考研数据（受控写回）</h2>
      <p className="note" role={status === null ? "status" : undefined} data-ky-settings-status>
        {summary}
      </p>
      {status?.state === "ready" ? (
        <div data-ky-binding>
          <p className="ky-path">Python {status.binding.pythonVersion}　{status.binding.python}</p>
          <p className="note">看板版本 {status.binding.builderVersion}，考试日期 {status.binding.examDate || "未设置"}</p>
          {Object.entries(status.binding.paths).map(([subject, path]) => (
            <p className="ky-path" key={subject}>
              {SUBJECTS[subject] ?? subject}　{path || "未配置"}
              {status.binding.scripts[subject] ? " （脚本 " + status.binding.scripts[subject].slice(0, 8) + "）" : ""}
            </p>
          ))}
          {status.binding.writable ? <p className="note">已核验独立副本，本次连接可写回</p> : (
            <>
              <p className="ky-path">{status.binding.pending
                ? "结果待核对，已暂停写回。操作编号 " + status.binding.pending
                : "当前只读。请核对以上路径，选择独立副本中的 profile.json。重新连接后需再次核验。"}</p>
              <button type="button" className="ghost hit" disabled={checking} data-ky-verify onClick={() => void check()}>
                {checking ? "正在核对" : status.binding.pending ? "核对原台账" : "选择并核验独立副本"}
              </button>
            </>
          )}
        </div>
      ) : null}
      {failed ? <p role="alert">{failed}</p> : null}
      {notice ? <p role="status">{notice}</p> : null}
      <KaoyanConfigForm
        primarySave={false}
        onSaved={() => {
          setFailed(null);
          setNotice("已保存配置");
          void read();
          notifyKaoyanChanged();
        }}
      />
      <div className="ky-settings-actions">
        <button type="button" className="ghost hit" onClick={() => void refresh()}>
          刷新
        </button>
        <button type="button" className="ghost hit" onClick={() => void clear()}>
          清除配置
        </button>
      </div>
    </div>
  );
}

// ---------- 公共外壳 ----------

function KaoyanShell({
  title,
  data,
  children,
}: {
  title: string;
  data: KaoyanData;
  children: (model: KaoyanModel) => ReactNode;
}) {
  const { load } = data;
  return (
    <div className="sheet ky-sheet" data-ky-view={title}>
      <h1>{title}</h1>
      {data.refreshNotice ? (
        <p role="alert" className="ky-refresh-note" data-ky-refresh-note>
          {data.refreshNotice}
        </p>
      ) : null}
      {load === null ? <p role="status" className="loading">正在读取考研数据</p> : null}
      {load !== null && load.kind !== "ready" ? <SetupGuide load={load} onSaved={() => void data.reload()} /> : null}
      {load !== null && load.kind === "ready" ? (
        <>
          {load.model.quality_warnings.length > 0 ? (
            <ul className="ky-warnings" aria-label="数据质量提示">
              {load.model.quality_warnings.map((warning, index) => (
                <li key={index} className="note">{warning}</li>
              ))}
            </ul>
          ) : null}
          {children(load.model)}
        </>
      ) : null}
    </div>
  );
}

function MemberLink({ members, label, children }: { members: string[]; label: string; children: ReactNode }) {
  if (members.length === 0) return <span>{children}</span>;
  return (
    <a className="ky-member-link" href={skillsHref(members, label)} data-ky-members={members.join(",")}>
      {children}
    </a>
  );
}

function SubjectDot({ model, subject }: { model: KaoyanModel; subject: string }) {
  return <span className={"ky-dot " + toneOf(model, subject)} aria-hidden="true" />;
}

// ---------- 今日 ----------

function TaskList({ model, tasks, empty }: { model: KaoyanModel; tasks: KaoyanTask[]; empty: string }) {
  if (tasks.length === 0) return <p className="note">{empty}</p>;
  return (
    <ul className="ky-list">
      {tasks.map((task) => (
        <li key={task.id}>
          <SubjectDot model={model} subject={task.subject} />
          <MemberLink members={task.members} label={task.label}>
            {task.label}
          </MemberLink>
          {task.done === true ? <span className="badge">已完成</span> : null}
          {task.reason ? <span className="note">{task.reason}</span> : null}
        </li>
      ))}
    </ul>
  );
}

function TodayView({ model }: { model: KaoyanModel }) {
  return (
    <div className="ky-stack">
      <p className="note ky-asof">
        基准日 {model.as_of}
        {model.days_left !== null ? (
          <span className="ky-days" data-ky-days-left>
            {model.days_left >= 0 ? "距考试 " + String(model.days_left) + " 天" : "考试日期已过 " + String(-model.days_left) + " 天"}
          </span>
        ) : null}
      </p>
      <div className="board ky-board">
        <section className="card">
          <h2>今日计划</h2>
          <TaskList model={model} tasks={model.today.plan} empty="今天没有已保存的计划" />
        </section>
        <section className="card">
          <h2>今日到期</h2>
          <TaskList model={model} tasks={model.today.due} empty="今天没有到期内容" />
        </section>
        <section className="card">
          <h2>建议</h2>
          <TaskList model={model} tasks={model.today.suggested} empty="暂无建议" />
        </section>
        <section className="card">
          <h2>待办概览</h2>
          {model.today.radar.length === 0 ? (
            <p className="note">暂无待办</p>
          ) : (
            <ul className="ky-list">
              {model.today.radar.map((radar) => (
                <li key={radar.subject + radar.label}>
                  <SubjectDot model={model} subject={radar.subject} />
                  <MemberLink members={radar.members} label={radar.label}>
                    {radar.label}
                  </MemberLink>
                  <span className="ky-num">
                    {radar.count} {radar.unit}
                  </span>
                </li>
              ))}
            </ul>
          )}
        </section>
      </div>
      <h2 className="ky-section-title">各科概况</h2>
      <div className="board ky-board">
        {model.cards.map((card) => (
          <section className="card" key={card.subject} data-ky-card={card.subject}>
            <h2>
              <SubjectDot model={model} subject={card.subject} />
              {card.label}
            </h2>
            {card.status !== "ok" ? <p className="note">状态：{card.status}</p> : null}
            <p className="ky-headline">
              <span className="ky-num">{card.headline}</span> <span className="note">{card.unit}</span>
            </p>
            <p className="note">{card.sub}</p>
            {card.lines.length === 0 ? <p className="note">{card.onboard}</p> : null}
            <dl className="ky-lines">
              {card.lines.map((line) => (
                <div key={line.k}>
                  <dt>{line.k}</dt>
                  <dd>
                    <MemberLink members={line.members} label={card.label + " " + line.k}>
                      {line.v}
                    </MemberLink>
                  </dd>
                </div>
              ))}
            </dl>
          </section>
        ))}
      </div>
    </div>
  );
}

export function KaoyanTodayPage() {
  const data = useKaoyanData();
  return (
    <KaoyanShell title="今天" data={data}>
      {(model) => <TodayView model={model} />}
    </KaoyanShell>
  );
}

// ---------- 趋势 ----------

function heatLevel(count: number): number {
  if (count <= 0) return 0;
  if (count === 1) return 1;
  if (count <= 3) return 2;
  return 3;
}

function TrendsView({ model }: { model: KaoyanModel }) {
  const activity = model.trends.activity;
  return (
    <div className="ky-stack">
      <section className="card">
        <h2>学习足迹</h2>
        <dl className="ky-stats">
          <div>
            <dt>当前连续</dt>
            <dd className="ky-num">{activity.streak} 天</dd>
          </div>
          <div>
            <dt>最长连续</dt>
            <dd className="ky-num">{activity.longest_streak} 天</dd>
          </div>
          <div>
            <dt>近 7 天</dt>
            <dd className="ky-num">{activity.days_last7} 天</dd>
          </div>
          <div>
            <dt>近 30 天</dt>
            <dd className="ky-num">{activity.days_last30} 天</dd>
          </div>
        </dl>
        {activity.heatmap.length === 0 ? (
          <p className="note">还没有学习记录</p>
        ) : (
          <div className="ky-heat" role="img" aria-label="每日学习足迹" data-ky-heat>
            {activity.heatmap.map((cell) => (
              <span
                key={cell.date}
                className={"ky-heat-cell ky-heat-" + String(heatLevel(cell.count))}
                title={cell.date + "：" + String(cell.count)}
              />
            ))}
          </div>
        )}
      </section>
      <div className="board ky-board">
        {model.trends.subjects.map((trend) => {
          const max = Math.max(1, ...trend.series.map((point) => point.count));
          return (
            <section className="card" key={trend.subject} data-ky-trend={trend.subject}>
              <h2>
                <SubjectDot model={model} subject={trend.subject} />
                {trend.label}
              </h2>
              <p className="note">{trend.note}</p>
              {trend.series.length === 0 ? (
                <p className="note">暂无记录</p>
              ) : (
                <div className="ky-series" role="img" aria-label={trend.label}>
                  {trend.series.map((point) => (
                    <span
                      key={point.date}
                      className={"ky-series-bar " + toneOf(model, trend.subject)}
                      style={{ height: String(Math.round((point.count / max) * 100)) + "%" }}
                      title={point.date + "：" + String(point.count) + " " + trend.unit}
                    />
                  ))}
                </div>
              )}
              {trend.series.length > 0 ? (
                <p className="note ky-num">
                  {trend.series[0]?.date} 至 {trend.series[trend.series.length - 1]?.date}
                </p>
              ) : null}
              {trend.scores.length > 0 ? (
                <ul className="ky-list">
                  {trend.scores.map((score, index) => (
                    <li key={index}>
                      <span className="ky-num">{score.date}</span>
                      <span>{score.text}</span>
                    </li>
                  ))}
                </ul>
              ) : null}
            </section>
          );
        })}
      </div>
    </div>
  );
}

export function KaoyanTrendsPage() {
  const data = useKaoyanData();
  return (
    <KaoyanShell title="趋势" data={data}>
      {(model) => <TrendsView model={model} />}
    </KaoyanShell>
  );
}

// ---------- 薄弱点 ----------

function WeaknessView({ model }: { model: KaoyanModel }) {
  if (model.weaknesses.length === 0) return <p className="card">还没有可统计的薄弱点</p>;
  return (
    <div className="ky-stack">
      {model.weaknesses.map((weakness) => (
        <section className="card" key={weakness.subject} data-ky-weakness={weakness.subject}>
          <h2>
            <SubjectDot model={model} subject={weakness.subject} />
            {weakness.label}
          </h2>
          {weakness.groups.length === 0 ? <p className="note">暂无统计</p> : null}
          {weakness.groups.map((group) => (
            <div className="ky-weak-group" key={group.title}>
              <h3>{group.title}</h3>
              {group.note ? <p className="note">{group.note}</p> : null}
              {group.bars.length === 0 ? <p className="note">暂无统计</p> : null}
              <ul className="ky-bars">
                {group.bars.map((bar) => {
                  const width = bar.denominator > 0 ? Math.min(100, Math.round((bar.count / bar.denominator) * 100)) : 0;
                  return (
                    <li key={bar.label}>
                      <a
                        className="ky-bar"
                        href={skillsHref(bar.members, weakness.label + " / " + bar.label)}
                        data-ky-weak-bar
                        data-ky-members={bar.members.join(",")}
                      >
                        <span className="ky-bar-label">{bar.label}</span>
                        <span className="ky-bar-track" aria-hidden="true">
                          <span className={"ky-bar-fill " + toneOf(model, weakness.subject)} style={{ width: String(width) + "%" }} />
                        </span>
                        <span className="ky-num ky-bar-count">
                          {bar.count} / {bar.denominator} {bar.unit}
                        </span>
                      </a>
                    </li>
                  );
                })}
              </ul>
            </div>
          ))}
        </section>
      ))}
    </div>
  );
}

export function KaoyanWeaknessPage() {
  const data = useKaoyanData();
  return (
    <KaoyanShell title="薄弱点" data={data}>
      {(model) => <WeaknessView model={model} />}
    </KaoyanShell>
  );
}

// ---------- 技能题库 ----------

type SortKey = "default" | "date-desc" | "date-asc" | "title";

function majorPlanIdFor(model: KaoyanModel, item: KaoyanItem): string | undefined {
  if (item.subject !== "major") return undefined;
  const qid = item.fields.qid;
  if (!qid) return undefined;
  const suffix = "-" + qid;
  for (const task of model.today.plan) {
    if (task.subject !== "major" || !task.members.includes(item.id)) continue;
    if (task.id.startsWith("plan-major-") && task.id.endsWith(suffix)) {
      const extracted = task.id.slice("plan-major-".length, task.id.length - suffix.length);
      if (extracted !== "") return extracted;
    }
  }
  return undefined;
}

// 看板行号会随着外部排序变化，打开的抽屉只跟随原题及版本。
function targetKey(item: KaoyanItem): string {
  const f = item.fields;
  if (item.subject === "major") return JSON.stringify(["major", f.qid, f.version]);
  if (item.subject === "reading") return JSON.stringify(["reading", f.exam, f.year, f.module, f.unit, f.variant, f.item_no]);
  if (item.subject === "vocab") return JSON.stringify(["vocab", item.title]);
  return item.id;
}

function SkillsView({ model, hash, onModel }: { model: KaoyanModel; hash: string; onModel: (model: KaoyanModel) => void }) {
  const subjects = model.enabled_subjects;
  const memberFilter = membersFromHash(hash);
  const memberKey = memberFilter === null ? "" : memberFilter.members.join(",");
  const [tab, setTab] = useState<string>(subjects[0] ?? "");
  const [keyword, setKeyword] = useState("");
  const [statusFilter, setStatusFilter] = useState("");
  const [sort, setSort] = useState<SortKey>("default");
  // 抽屉记住条目 id，写回后 model 更新时抽屉里的状态、版本随之更新。
  const tabsRef = useRef<HTMLDivElement>(null);
  useThumb(tabsRef, ".is-active");
  const [open, setOpen] = useState<{ kind: "item"; id: string } | { kind: "entry"; entry: KaoyanDrawerEntry } | null>(null);

  const subjectOf = useMemo(() => {
    const map = new Map<string, string>();
    for (const subject of subjects) for (const item of model.tables[subject] ?? []) map.set(item.id, subject);
    return map;
  }, [model, subjects]);

  // 从薄弱点跳过来时，切到成员所属的科目 tab。
  useEffect(() => {
    if (memberFilter === null) return;
    const owner = memberFilter.members.map((id) => subjectOf.get(id)).find((subject) => subject !== undefined);
    if (owner !== undefined) setTab(owner);
    setOpen(null);
  }, [memberKey]);

  const activeTab = subjects.includes(tab) ? tab : subjects[0] ?? "";
  const rows = model.tables[activeTab] ?? [];
  const statuses = useMemo(() => [...new Set(rows.map((row) => row.status).filter((status) => status !== ""))], [rows]);

  const visible = useMemo(() => {
    const q = keyword.trim().toLowerCase();
    const members = memberFilter === null ? null : new Set(memberFilter.members);
    const filtered = rows.filter((row) => {
      if (members !== null && !members.has(row.id)) return false;
      if (statusFilter !== "" && row.status !== statusFilter) return false;
      if (q !== "" && !row.searchText.includes(q)) return false;
      return true;
    });
    if (sort === "date-desc") return [...filtered].sort((a, b) => b.date.localeCompare(a.date));
    if (sort === "date-asc") return [...filtered].sort((a, b) => a.date.localeCompare(b.date));
    if (sort === "title") return [...filtered].sort((a, b) => a.title.localeCompare(b.title, "zh-Hans-CN"));
    return filtered;
  }, [rows, keyword, statusFilter, sort, memberKey]);

  const closeDrawer = useCallback(() => setOpen(null), []);
  const openWeekly = useCallback((entry: KaoyanDrawerEntry) => setOpen({ kind: "entry", entry }), []);

  const openItem =
    open?.kind === "item"
      ? subjects.flatMap((subject) => model.tables[subject] ?? []).find((item) => targetKey(item) === open.id) ?? null
      : null;
  const entry = open?.kind === "entry" ? open.entry : openItem ? entryFromItem(openItem, labelOf(model, openItem.subject)) : null;
  const write: KaoyanWriteContext | undefined =
    openItem && ["vocab", "major", "reading"].includes(openItem.subject) && model.enabled_subjects.includes(openItem.subject)
      ? { item: openItem, model, planId: majorPlanIdFor(model, openItem), onWritten: onModel }
      : undefined;

  return (
    <div className={"ky-skills" + (entry ? " has-drawer" : "")}>
      <div className="ky-skills-main">
        {!model.binding.writable ? (
          <p className="note" role="status" data-ky-read-only>
            考研台账只读。请到<a href="#/settings">设置</a>{model.binding.pending ? "核对上一次写回" : "核对路径和独立副本"}。
          </p>
        ) : null}
        {subjects.length === 0 ? <p className="card">没有启用的科目</p> : null}
        <div ref={tabsRef} className="ky-tabs seg" role="tablist" aria-label="科目" data-ky-tabs>
          {subjects.map((subject) => (
            <button
              key={subject}
              type="button"
              role="tab"
              className={"ky-tab " + toneOf(model, subject) + (subject === activeTab ? " is-active" : "")}
              aria-selected={subject === activeTab}
              data-ky-subject={subject}
              onClick={() => {
                setTab(subject);
                setStatusFilter("");
              }}
            >
              {labelOf(model, subject)}
            </button>
          ))}
        </div>
        {memberFilter !== null ? (
          <p className="ky-chip" data-ky-member-chip>
            <span>
              薄弱点筛选{memberFilter.label ? "：" + memberFilter.label : ""}（{visible.length} 条）
            </span>
            <a href="#/skills" aria-label="清除薄弱点筛选">
              清除
            </a>
          </p>
        ) : null}
        <div className="ky-filters">
          <input
            type="search"
            aria-label="搜索题库"
            placeholder="搜索标题、章节或内容"
            value={keyword}
            onChange={(event) => setKeyword(event.currentTarget.value)}
          />
          <select aria-label="按状态筛选" value={statusFilter} onChange={(event) => setStatusFilter(event.currentTarget.value)}>
            <option value="">全部状态</option>
            {statuses.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
          <select aria-label="排序" value={sort} onChange={(event) => setSort(event.currentTarget.value as SortKey)}>
            <option value="default">默认顺序</option>
            <option value="date-desc">日期从新到旧</option>
            <option value="date-asc">日期从旧到新</option>
            <option value="title">按标题</option>
          </select>
        </div>
        <div className="ky-table-wrap">
          <table className="ky-table" data-ky-table>
            <thead>
              <tr>
                <th scope="col">标题</th>
                <th scope="col">状态</th>
                <th scope="col">日期</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row: KaoyanItem) => (
                <tr key={row.id} data-ky-row={row.id}>
                  <td>
                    <button
                      type="button"
                      className="ky-row-button"
                      onClick={() => setOpen({ kind: "item", id: targetKey(row) })}
                    >
                      {row.title}
                    </button>
                    {row.flags.length > 0 ? <span className="note"> {row.flags.join("、")}</span> : null}
                  </td>
                  <td>{row.status}</td>
                  <td className="ky-num">{row.date}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {visible.length === 0 ? <p className="note ky-empty">没有符合条件的条目</p> : null}
        </div>
        {activeTab === "politics" ? <PoliticsUpsertForm model={model} onModel={onModel} /> : null}
        {activeTab === "math" ? <MathManifestForm model={model} onModel={onModel} /> : null}
        <WeeklySection model={model} onOpen={openWeekly} onModel={onModel} />
      </div>
      {entry ? <KaoyanDrawer key={openItem ? targetKey(openItem) : entry.key} entry={entry} onClose={closeDrawer} write={write} /> : null}
    </div>
  );
}

type FormWriteState = { kind: "idle" } | { kind: "busy" } | { kind: "done"; text: string } | { kind: "failed"; text: string };

function WriteFeedback({ state }: { state: FormWriteState }) {
  if (state.kind === "busy") return <p role="status">正在写回</p>;
  if (state.kind === "done") {
    return (
      <p role="status" data-ky-write-done>
        {state.text}
      </p>
    );
  }
  if (state.kind === "failed") {
    return (
      <p role="alert" data-ky-write-error>
        {state.text}
      </p>
    );
  }
  return null;
}

function WeeklySection({
  model,
  onOpen,
  onModel,
}: {
  model: KaoyanModel;
  onOpen: (entry: KaoyanDrawerEntry) => void;
  onModel: (model: KaoyanModel) => void;
}) {
  const weekly = model.weekly;
  const [state, setState] = useState<FormWriteState>({ kind: "idle" });

  async function build() {
    setState({ kind: "busy" });
    const result = await postKaoyanAction(model, "weekly-build", {});
    if (result.ok) {
      onModel(result.model);
      setState({ kind: "done", text: result.already ? "此前已处理" : "已生成本周练习" });
    } else {
      if (result.code === "UNCERTAIN") onModel({ ...model, binding: { ...model.binding, writable: false } });
      setState({ kind: "failed", text: result.message });
    }
  }

  return (
    <section className="card ky-weekly" data-ky-weekly>
      <h2>周复盘</h2>
      <div className="ky-write-actions">
        <button type="button" className="ghost hit" disabled={state.kind === "busy" || !model.binding.writable} data-ky-weekly-build onClick={() => void build()}>
          生成本周练习
        </button>
        <WriteFeedback state={state} />
      </div>
      <p className="note">
        冷却期 {weekly.cooldown_days} 天{weekly.status !== "ok" ? "，状态：" + weekly.status : ""}
      </p>
      {weekly.sheets.length === 0 ? <p className="note">还没有周复盘卷</p> : null}
      {weekly.sheets.map((sheet) => (
        <details key={sheet.id} className="ky-weekly-sheet">
          <summary>
            <span className="ky-num">{sheet.date}</span> 共 {sheet.total} 题{sheet.status !== "valid" ? "（有提示）" : ""}
          </summary>
          {sheet.issues.length > 0 ? <p className="note">{sheet.issues.join("；")}</p> : null}
          <ul className="ky-list">
            {sheet.practice_items.map((item, index) => (
              <li key={item.uid || index}>
                <button
                  type="button"
                  className="ky-row-button"
                  onClick={() =>
                    onOpen({
                      key: sheet.id + ":" + (item.uid || String(index)),
                      title: item.title || "周复盘题",
                      subjectLabel: "周复盘 " + sheet.date + (item.section ? " / " + item.section : ""),
                      meta: [],
                      stem: item.prompt,
                      body: item.answer_note,
                      bodyLabel: "答案",
                    })
                  }
                >
                  {item.title || item.uid}
                </button>
              </li>
            ))}
          </ul>
        </details>
      ))}
      <h3>冷却中的题</h3>
      {weekly.cooldown.length === 0 ? (
        <p className="note">当前没有处于冷却期的题</p>
      ) : (
        <ul className="ky-list" data-ky-cooldown>
          {weekly.cooldown.map((row) => (
            <li key={row.uid}>
              <span>{row.uid}</span>
              <span className="note ky-num">
                {row.generated_date} 入选，{row.release_date} 释放
              </span>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

export function KaoyanSkillsPage({ hash }: { hash: string }) {
  const data = useKaoyanData();
  return (
    <KaoyanShell title="技能题库" data={data}>
      {(model) => <SkillsView key={model.binding.id + model.as_of} model={model} hash={hash} onModel={data.applyModel} />}
    </KaoyanShell>
  );
}


// ---------- 技能题库内的受控写回表单 ----------

const POLITICS_FIELDS: { key: string; label: string; options?: string[]; type?: "date" | "number" }[] = [
  { key: "batch_id", label: "批次（留空自动生成）" },
  { key: "source_version", label: "资料版本 source_version" },
  { key: "source", label: "来源 source" },
  { key: "source_chapter", label: "章节 source_chapter" },
  { key: "subject", label: "科目 subject", options: ["马原", "毛中特", "新思想", "史纲", "思修法基", "时政"] },
  { key: "qtype", label: "题型 qtype", options: ["单选", "多选"] },
  { key: "question_no", label: "题号 question_no", type: "number" },
  { key: "mapped_unit", label: "对应单元 mapped_unit" },
  { key: "confirmed_concept", label: "确认考点 confirmed_concept" },
  {
    key: "performance",
    label: "作答表现 performance",
    options: ["单选误选", "多选漏选", "多选错选", "多选漏且错", "蒙对", "犹豫后对", "确定做对"],
  },
  { key: "root_cause", label: "根因 root_cause" },
  { key: "my_answer", label: "我的答案 my_answer" },
  { key: "correct_answer", label: "正确答案 correct_answer" },
  { key: "lesson", label: "教训 lesson" },
  { key: "seen_date", label: "作答日期 seen_date", type: "date" },
  { key: "attempt_type", label: "作答类型 attempt_type", options: ["initial", "redo"] },
  { key: "redo_status", label: "重做结果 redo_status（仅 redo）", options: ["", "重做已对", "重做仍错"] },
  { key: "evidence_paths", label: "证据路径 evidence_paths" },
];

function PoliticsUpsertForm({ model, onModel }: { model: KaoyanModel; onModel: (model: KaoyanModel) => void }) {
  // 下拉框显示的默认值就是提交值。
  const [values, setValues] = useState<Record<string, string>>(() =>
    Object.fromEntries(POLITICS_FIELDS.filter((field) => field.options).map((field) => [field.key, field.options?.[0] ?? ""])),
  );
  const [confirmed, setConfirmed] = useState(false);
  const [state, setState] = useState<FormWriteState>({ kind: "idle" });

  async function submit(event: { preventDefault: () => void }) {
    event.preventDefault();
    if (!confirmed) {
      setState({ kind: "failed", text: "未确认的诊断不能写入" });
      return;
    }
    const record: Record<string, unknown> = { confirmed: true, batch_id: crypto.randomUUID() };
    for (const field of POLITICS_FIELDS) {
      const value = (values[field.key] ?? "").trim();
      if (value === "") continue;
      record[field.key] = field.type === "number" && /^\d+$/.test(value) ? Number(value) : value;
    }
    setState({ kind: "busy" });
    const result = await postKaoyanAction(model, "politics-upsert", { records: [record] });
    if (result.ok) {
      onModel(result.model);
      setValues((prev) => ({ ...prev, batch_id: "", question_no: "" }));
      setConfirmed(false);
      setState({ kind: "done", text: result.already ? "此前已处理" : "已写入政治记录" });
    } else {
      // 失败保留用户输入。
      if (result.code === "UNCERTAIN") onModel({ ...model, binding: { ...model.binding, writable: false } });
      setState({ kind: "failed", text: result.message });
    }
  }

  const busy = state.kind === "busy" || !model.binding.writable;
  return (
    <form className="card ky-write" aria-label="政治诊断入库" data-ky-politics-form onSubmit={(event) => void submit(event)}>
      <h2>政治诊断入库</h2>
      <div className="ky-write-grid">
        {POLITICS_FIELDS.map((field) => (
          <label key={field.key} className="ky-write-field">
            <span>{field.label}</span>
            {field.options ? (
              <select
                value={values[field.key] ?? field.options[0]}
                disabled={busy}
                data-ky-pol={field.key}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setValues((prev) => ({ ...prev, [field.key]: value }));
                }}
              >
                {field.options.map((option) => (
                  <option key={option} value={option}>
                    {option === "" ? "（空）" : option}
                  </option>
                ))}
              </select>
            ) : (
              <input
                type={field.type ?? "text"}
                value={values[field.key] ?? ""}
                disabled={busy}
                data-ky-pol={field.key}
                onChange={(event) => {
                  const value = event.currentTarget.value;
                  setValues((prev) => ({ ...prev, [field.key]: value }));
                }}
              />
            )}
          </label>
        ))}
      </div>
      <label className="ky-check hit">
        <input type="checkbox" checked={confirmed} disabled={busy} data-ky-pol-confirmed onChange={(event) => setConfirmed(event.currentTarget.checked)} />
        我已确认这条诊断
      </label>
      <div className="ky-write-actions">
        <button type="submit" className="ghost hit" disabled={busy} data-ky-pol-submit>
          写入政治记录
        </button>
        <WriteFeedback state={state} />
      </div>
    </form>
  );
}

function MathManifestForm({ model, onModel }: { model: KaoyanModel; onModel: (model: KaoyanModel) => void }) {
  const [manifest, setManifest] = useState<{ name: string; value: unknown } | null>(null);
  const [state, setState] = useState<FormWriteState>({ kind: "idle" });

  async function pick(file: File | undefined) {
    setManifest(null);
    if (!file) return;
    try {
      const value: unknown = JSON.parse(await file.text());
      setManifest({ name: file.name, value });
      setState({ kind: "idle" });
    } catch {
      setState({ kind: "failed", text: "所选文件不是有效的 JSON：" + file.name });
    }
  }

  async function submit() {
    if (!manifest) return;
    setState({ kind: "busy" });
    // 只发送解析后的 JSON 内容，不发送本地路径。
    const result = await postKaoyanAction(model, "math-manifest", { manifest: manifest.value });
    if (result.ok) {
      onModel(result.model);
      setState({ kind: "done", text: result.already ? "此前已处理" : "已写回数学清单" });
    } else {
      if (result.code === "UNCERTAIN") onModel({ ...model, binding: { ...model.binding, writable: false } });
      setState({ kind: "failed", text: result.message });
    }
  }

  const busy = state.kind === "busy" || !model.binding.writable;
  return (
    <section className="card ky-write" aria-label="数学清单写回" data-ky-math-form>
      <h2>数学清单写回</h2>
      <label className="ky-write-field">
        <span>选择 manifest JSON 文件</span>
        <input
          type="file"
          accept="application/json"
          disabled={busy}
          data-ky-math-file
          onChange={(event) => void pick(event.currentTarget.files?.[0])}
        />
      </label>
      {manifest ? <p className="note" data-ky-math-picked>已读取 {manifest.name}</p> : null}
      <div className="ky-write-actions">
        <button type="button" className="ghost hit" disabled={busy || manifest === null} data-ky-math-submit onClick={() => void submit()}>
          提交数学清单
        </button>
        <WriteFeedback state={state} />
      </div>
    </section>
  );
}
