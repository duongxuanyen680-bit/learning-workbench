import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { QuickSetup } from "./quick-setup";
import { Activity } from "./activity";
import { Icon } from "./icon";
import {
  checkKaoyanWorkspace,
  fetchKaoyanModel,
  fetchKaoyanStatus,
  lockKaoyanModel,
  postKaoyanAction,
  refreshKaoyanModelIfChanged,
  type KaoyanItem,
  type KaoyanLoad,
  type KaoyanModel,
  type KaoyanStatus,
} from "./kaoyan-api";
import { entryFromItem, KaoyanDrawer, type KaoyanDrawerEntry, type KaoyanWriteContext } from "./kaoyan-drawer";
import { examOf, labelOf, membersFromHash, skillsHref, toneOf } from "./kaoyan-navigation";
import { currentExamModel, ExamScopeSwitch, useExamScope } from "./kaoyan-scope";
import { StudyDate, TodayView } from "./kaoyan-today";
import { normalizeWord, parseVocabLines } from "./kaoyan-vocab-entry";
import { useThumb } from "./motion";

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

// ---------- 数据加载与窗口聚焦时的静默刷新 ----------

export type KaoyanData = {
  load: KaoyanLoad | null;
  refreshNotice: string | null;
  refreshing: boolean;
  /** force 会让后端重新构建看板，失败时保留眼前的数据。 */
  reload: (force?: boolean) => Promise<void>;
  /** 写回成功后直接用响应里的完整 model 替换当前视图数据。 */
  applyModel: (model: KaoyanModel) => void;
};

const FOCUS_REFRESH_COOLDOWN_MS = 3_000;

/** view 是当前考研页面的标识，离开考研页面时为 null。数据放在外壳里，切换几个考研页面时不闪空白。 */
export function useKaoyanData(view: string | null): KaoyanData {
  const [load, setLoad] = useState<KaoyanLoad | null>(null);
  const [refreshNotice, setRefreshNotice] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const loadRef = useRef<KaoyanLoad | null>(null);
  const generation = useRef(0);
  const lastFetchedAt = useRef<number>(0);
  loadRef.current = load;

  const reload = useCallback(async (force = false) => {
    const sequence = ++generation.current;
    setRefreshing(true);
    const nextLoad = await fetchKaoyanModel(force);
    if (sequence !== generation.current) return;
    lastFetchedAt.current = Date.now();
    setRefreshing(false);
    if (force && loadRef.current?.kind === "ready" && (nextLoad.kind === "error" || nextLoad.kind === "python-missing")) {
      setRefreshNotice("刷新失败，仍显示上一次的数据：" + nextLoad.message);
      return;
    }
    setLoad(nextLoad);
    setRefreshNotice(null);
  }, []);

  useEffect(() => {
    if (view === null) {
      // 设置页可能改掉配置或核验状态，回来时重新读。
      setLoad(null);
      setRefreshNotice(null);
      setRefreshing(false);
      return;
    }
    void reload();
    const unsubscribe = window.workbenchDesktop?.onSetupChange?.((result) => {
      if (result.kaoyan === "connected") void reload();
    });
    return () => {
      unsubscribe?.();
      generation.current++;
    };
  }, [reload, view]);

  useEffect(() => {
    let busy = false;
    const onFocus = () => {
      const current = loadRef.current;
      if (busy || current?.kind !== "ready") return;
      if (Date.now() - lastFetchedAt.current < FOCUS_REFRESH_COOLDOWN_MS) return;
      busy = true;
      lastFetchedAt.current = Date.now();
      const sequence = ++generation.current;
      setRefreshing(false);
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
    // 写回响应包含最新完整数据，较早启动的刷新不能覆盖它。
    generation.current++;
    lastFetchedAt.current = Date.now();
    setRefreshing(false);
    setLoad({ kind: "ready", model });
    setRefreshNotice(null);
  }, []);

  return { load, refreshNotice, refreshing, reload, applyModel };
}

// ---------- 配置引导与设置卡片 ----------

function KaoyanConfigForm({ onSaved }: { onSaved: () => void }) {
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

function SetupGuide({ load, onSaved }: { load: Exclude<KaoyanLoad, { kind: "ready" }>; onSaved: () => void }) {
  const title =
    load.kind === "unconfigured" ? "还没有连接考研数据" : load.kind === "python-missing" ? "没有找到 Python" : "没能读取考研数据";
  const detail =
    load.kind === "unconfigured"
      ? "连接后即可查看今天的计划和复习任务。首次连接为只读。"
      : load.message;
  return (
    <section className="ky-setup" data-ky-state={load.kind}>
      <h2>{title}</h2>
      <p className="note">{detail}</p>
      {load.kind !== "unconfigured" ? (
        <button type="button" className="ghost hit" onClick={onSaved}>
          重新读取
        </button>
      ) : null}
      {window.workbenchDesktop?.quickSetup && <QuickSetup bridge={window.workbenchDesktop} />}
      <details className="settings-more">
        <summary>手动配置</summary>
        <KaoyanConfigForm onSaved={onSaved} />
      </details>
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
    return window.workbenchDesktop?.onSetupChange?.(() => { void read(); });
  }, [read]);

  if (!bridge) return null;

  async function refresh() {
    setFailed(null);
    const next = await fetchKaoyanModel(true);
    setNotice(next.kind === "ready" ? "已刷新" : "刷新失败");
    await read();
  }

  async function clear() {
    if (!bridge) return;
    setFailed(null);
    try {
      await bridge.clearKaoyanConfig();
      setNotice("已清除配置");
      await read();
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
          ? "尚未连接。只用笔记和文件库可以跳过。"
          : status.message;

  return (
    <div className="card ky-settings" data-ky-settings>
      <h2>考研数据（受控写回）</h2>
      <p className="note" role={status === null ? "status" : undefined} data-ky-settings-status>
        {summary}
      </p>
      {status?.state === "ready" ? (
        <div data-ky-binding>
          <details className="settings-more">
            <summary>查看连接详情</summary>
            <p className="ky-path">Python {status.binding.pythonVersion}　{status.binding.python}</p>
            <p className="note">看板版本 {status.binding.builderVersion}，考试日期 {status.binding.examDate || "未设置"}</p>
            {Object.entries(status.binding.paths).map(([subject, path]) => (
              <p className="ky-path" key={subject}>
                {SUBJECTS[subject] ?? subject}　{path || "未配置"}
                {status.binding.scripts[subject] ? " （脚本 " + status.binding.scripts[subject].slice(0, 8) + "）" : ""}
              </p>
            ))}
          </details>
          {status.binding.writable ? <p className="note">已核验独立副本，本次连接可写回</p> : (
            <>
              <p className="ky-path">{status.binding.pending
                ? "结果待核对，已暂停写回。操作编号 " + status.binding.pending
                : "当前只读。如需评分，请先核对连接详情并验证独立副本。"}</p>
              <button type="button" className="ghost hit" disabled={checking} data-ky-verify onClick={() => void check()}>
                {checking ? "正在核对" : status.binding.pending ? "核对原台账" : "选择并核验独立副本"}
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
            setNotice("已保存配置");
            void read();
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
      </details>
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
  const scope = useExamScope();
  const model = useMemo(
    () => load?.kind !== "ready" ? null : scope === "current" ? currentExamModel(load.model) : load.model,
    [load, scope],
  );
  return (
    <div className="sheet ky-sheet" data-ky-view={title}>
      <div className="study-title">
        <h1>{title === "趋势" ? "学习趋势" : title}</h1>
        {title === "今天" && load?.kind === "ready" ? <StudyDate model={load.model} /> : null}
        {title === "技能题库" && load?.kind === "ready" ? (
          <button className="study-link weekly-jump" type="button" onClick={() => {
            document.getElementById("weekly-practice")?.focus();
          }}>
            <Icon id="today" />本周练习
          </button>
        ) : null}
      </div>
      {data.refreshNotice ? (
        <p role="alert" className="ky-refresh-note" data-ky-refresh-note>
          {data.refreshNotice}
          <button type="button" className="ghost hit" disabled={data.refreshing} onClick={() => void data.reload(true)}>重试</button>
        </p>
      ) : null}
      {load === null ? <p role="status" className="study-loading loading">正在读取考研数据</p> : null}
      {load !== null && load.kind !== "ready" ? <SetupGuide load={load} onSaved={() => void data.reload()} /> : null}
      {model ? (
        <>
          {model.quality_warnings.length > 0 ? (
            <ul className="ky-warnings" aria-label="数据质量提示">
              {model.quality_warnings.map((warning, index) => (
                <li key={index} className="note">{warning}</li>
              ))}
            </ul>
          ) : null}
          {children(model)}
        </>
      ) : null}
    </div>
  );
}

function SubjectDot({ model, subject }: { model: KaoyanModel; subject: string }) {
  return <span className={"ky-dot " + toneOf(model, subject)} aria-hidden="true" />;
}

// ---------- 今日 ----------

export function KaoyanTodayPage({ data }: { data: KaoyanData }) {
  return (
    <KaoyanShell title="今天" data={data}>
      {(model) => <TodayView model={model} />}
    </KaoyanShell>
  );
}

// ---------- 趋势 ----------

function SubjectTabs({ model, subjects, active, onSelect, allowAll, disabled }: {
  model: KaoyanModel;
  subjects: string[];
  active: string;
  onSelect: (subject: string) => void;
  allowAll?: boolean;
  disabled?: boolean;
}) {
  const options = allowAll ? ["", ...subjects] : subjects;
  const [cursor, setCursor] = useState<string | null>(null);
  const stop = cursor !== null && options.includes(cursor) ? cursor : active;
  const strip = useRef<HTMLDivElement>(null);
  useThumb(strip, "[aria-selected=true]");
  return (
    <div ref={strip} className="ky-tabs segments seg" role="tablist" aria-label="科目" data-ky-tabs
      onBlur={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget)) setCursor(null);
      }}
      onKeyDown={(event) => {
        if (disabled || event.altKey || event.ctrlKey || event.metaKey) return;
        const tabs = event.currentTarget.querySelectorAll<HTMLButtonElement>('[role="tab"]');
        const current = Array.from(tabs).indexOf(event.target as HTMLButtonElement);
        if (current < 0) return;
        // 手动激活，浏览标签时不会关掉正在看的题目或重置筛选。
        const positions: Record<string, number> = {
          ArrowLeft: (current + tabs.length - 1) % tabs.length,
          ArrowRight: (current + 1) % tabs.length,
          Home: 0, End: tabs.length - 1,
        };
        const target = tabs[positions[event.key]];
        if (target) {
          event.preventDefault();
          target.focus();
        }
      }}>
      {options.map((id) => (
        <button key={id} type="button" role="tab" className="ky-tab"
          id={"subject-tab-" + id} aria-controls="subject-panel" aria-selected={id === active}
          data-ky-subject={id} disabled={disabled} tabIndex={id === stop ? 0 : -1}
          onFocus={() => setCursor(id)} onClick={() => onSelect(id)}>
          {id ? <SubjectDot model={model} subject={id} /> : null}
          {id ? labelOf(model, id) : "全部"}
        </button>
      ))}
    </div>
  );
}

function TrendsView({ model }: { model: KaoyanModel }) {
  const { activity, subjects } = model.trends;
  const [tab, setTab] = useState("");
  const selected = subjects.find((row) => row.subject === tab) ?? subjects[0];
  const stats = [
    ["当前连续", activity.streak], ["最长连续", activity.longest_streak],
    ["近 7 天", activity.days_last7], ["近 30 天", activity.days_last30],
  ];
  return (
    <div className="ky-stack ky-trends">
      <dl className="card ky-stats">
        {stats.map(([label, value]) => (
          <div key={label}><dt>{label}</dt><dd><strong>{value}</strong> 天</dd></div>
        ))}
      </dl>
      <Activity model={model} />
      {selected ? <SubjectTabs model={model} subjects={subjects.map((row) => row.subject)} active={selected.subject} onSelect={setTab} /> : null}
      {subjects.map((trend) => {
        const max = Math.max(1, ...trend.series.map((point) => point.count));
        return (
          <section key={trend.subject} data-ky-trend={trend.subject} hidden={trend !== selected}
            id={trend === selected ? "subject-panel" : undefined} role="tabpanel" tabIndex={0}
            aria-labelledby={"subject-tab-" + trend.subject}>
            <div className="study-heading">
              <h2>{trend.label}</h2>
              {trend.series.length ? <small>{trend.series[0]?.date} 至 {trend.series.at(-1)?.date}</small> : null}
            </div>
            {!trend.series.length ? <p className="note">暂无记录</p> : (
              <div className="ky-series" aria-label={trend.label}>
                {trend.series.map((point) => (
                  <div key={point.date} title={point.date + " " + point.count + " " + trend.unit}>
                    <span>{point.count}</span>
                    <span className={"ky-series-bar " + toneOf(model, trend.subject)}
                      style={{ height: Math.round(point.count / max * 72) + "px" }} />
                    <span>{Number(point.date.slice(-2))}</span>
                  </div>
                ))}
              </div>
            )}
            <p className="note">{trend.note}</p>
            {trend.scores.length ? (
              <ul className="ky-list">
                {trend.scores.map((score, index) => (
                  <li key={index}><span className="ky-num">{score.date}</span><span>{score.text}</span></li>
                ))}
              </ul>
            ) : null}
          </section>
        );
      })}
    </div>
  );
}

export function KaoyanTrendsPage({ data }: { data: KaoyanData }) {
  return (
    <KaoyanShell title="趋势" data={data}>
      {(model) => <TrendsView model={model} />}
    </KaoyanShell>
  );
}

// ---------- 薄弱点 ----------

function allOf(subject: string) {
  return "#/skills?subject=" + encodeURIComponent(subject);
}

function WeaknessView({ model, hash }: { model: KaoyanModel; hash: string }) {
  const params = new URLSearchParams(hash.split("?")[1]);
  const origin = params.get("origin");
  const subject = params.get("subject") ?? "";
  const subjects = model.weaknesses.map((row) => row.subject);
  const active = subjects.includes(subject) ? subject : "";
  useEffect(() => {
    if (!origin) return;
    const row = document.getElementById("weak-" + origin);
    row?.focus({ preventScroll: true });
    row?.scrollIntoView({ block: "nearest" });
  }, [origin]);
  if (!model.weaknesses.length) return <p className="card">还没有可统计的薄弱点</p>;
  return (
    <div className="ky-stack ky-weakness">
      <ExamScopeSwitch model={model} />
      <SubjectTabs model={model} subjects={subjects} active={active} allowAll
        onSelect={(id) => { window.location.hash = id ? "#/weak?subject=" + encodeURIComponent(id) : "#/weak"; }} />
      <div className="ky-stack" role="tabpanel" id="subject-panel" aria-labelledby={"subject-tab-" + active}>
        {model.weaknesses.filter((row) => !active || row.subject === active).map((weakness) => (
          <section key={weakness.subject} data-ky-weakness={weakness.subject}>
            <h2>
              <SubjectDot model={model} subject={weakness.subject} />
              {weakness.label}
            </h2>
            {weakness.groups.length === 0 ? <p className="note">暂无统计</p> : null}
            {weakness.groups.map((group, groupIndex) => (
              <div className="ky-weak-group" key={group.title}>
                <h3>{group.title}</h3>
                {group.note ? <p className="note">{group.note}</p> : null}
                {group.bars.length === 0 ? <p className="note">暂无统计</p> : null}
                <ul className="ky-bars">
                  {group.bars.map((bar, barIndex) => {
                    const anchor = [weakness.subject, groupIndex, barIndex].join("-");
                    const selected = anchor === origin;
                    const lookup = selected ? new Set(bar.members) : null;
                    const matches = lookup ? (model.tables[weakness.subject] ?? []).filter((item) => lookup.has(item.id)) : [];
                    const bank = skillsHref(bar.members, weakness.label + " / " + bar.label, "weak", false, anchor);
                    const width = bar.denominator > 0 ? Math.min(100, Math.round((bar.count / bar.denominator) * 100)) : 0;
                    return (
                      <li key={bar.label}>
                        <a
                          id={"weak-" + anchor}
                          className="ky-bar"
                          href={bar.members.length ? "#/weak?subject=" + encodeURIComponent(weakness.subject)
                            + (selected ? "" : "&origin=" + encodeURIComponent(anchor)) : undefined}
                          aria-expanded={bar.members.length ? selected : undefined}
                          aria-disabled={bar.members.length ? undefined : true}
                          data-ky-weak-bar={bar.members.length ? true : undefined}
                          data-ky-members={bar.members.join(",")}
                        >
                          <span className="ky-bar-label">{bar.label}{!bar.members.length ? "（暂无关联条目）" : null}</span>
                          <span className="ky-bar-track" aria-hidden="true">
                            <span className={"ky-bar-fill " + toneOf(model, weakness.subject)} style={{ width: String(width) + "%" }} />
                          </span>
                          <span className="ky-num ky-bar-count">
                            {bar.count} / {bar.denominator} {bar.unit}
                          </span>
                        </a>
                        {selected && lookup?.size ? (
                          <div className="weak-list">
                            <div className="study-heading">
                              <h3>{bar.label}（{matches.length} 条）</h3>
                              <a className="study-link" href={bank}>在题库查看<Icon id="right" /></a>
                            </div>
                            {matches.map((item) => (
                              <a className="study-row" key={item.id} data-ky-row={item.id}
                                href={bank + "&item=" + encodeURIComponent(item.id)}>
                                <Icon id="page" /><span className="task-name">{item.title}</span>
                                <small>{item.status}</small><Icon id="right" />
                              </a>
                            ))}
                            {!matches.length ? <p className="note">关联条目已不在当前题库</p> : null}
                            <div className="ky-chip" data-ky-member-chip>
                              <a href={allOf(weakness.subject)}>清除筛选，查看本科目题库</a>
                            </div>
                          </div>
                        ) : null}
                      </li>
                    );
                  })}
                </ul>
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}

export function KaoyanWeaknessPage({ data, hash }: { data: KaoyanData; hash: string }) {
  return (
    <KaoyanShell title="薄弱点" data={data}>
      {(model) => <WeaknessView model={model} hash={hash} />}
    </KaoyanShell>
  );
}

// ---------- 技能题库 ----------

type SortKey = "default" | "date-desc" | "date-asc" | "title";
type DrawerSelection = { kind: "item"; id: string } | { kind: "entry"; entry: KaoyanDrawerEntry };
/** 行号会在写回后变化，题目标识可能有几行相同，两个都记。 */
type QueueEntry = { id: string; key: string };
type ResumeItem = { id: string; keyword: string; statusFilter: string; sort: SortKey; queue: QueueEntry[] | null };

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

/** 混有其他卷种时每题标出卷种，待回炉的词也在列表里看得到。 */
function rowNotes(model: KaoyanModel, row: KaoyanItem): string[] {
  const exam = model.examScope?.excluded[row.subject] ? examOf(row) : "";
  return [exam, model.repairs[row.id] ? "待回炉" : "", ...row.flags].filter((text) => text !== "");
}

function SkillsView({ model, hash, onModel }: { model: KaoyanModel; hash: string; onModel: (model: KaoyanModel) => void }) {
  const subjects = model.enabled_subjects;
  const memberFilter = useMemo(() => membersFromHash(hash), [hash]);
  const items = useMemo(() => new Map(
    subjects.flatMap((subject) => (model.tables[subject] ?? []).map((item) => [item.id, item] as const)),
  ), [model, subjects]);
  const first = memberFilter?.members.map((id) => items.get(id)).find((item) => item !== undefined);
  const requested = memberFilter?.item && memberFilter.members.includes(memberFilter.item) ? items.get(memberFilter.item) : null;
  const [resume] = useState<ResumeItem | undefined>(() => window.history.state?.reviewItem);
  const initial = (resume && [...items.values()].find((item) => targetKey(item) === resume.id)) ?? requested ?? (memberFilter?.start ? first : null);
  const [tab, setTab] = useState(() => initial?.subject ?? first?.subject ?? new URLSearchParams(hash.split("?")[1]).get("subject") ?? subjects[0] ?? "");
  const [keyword, setKeyword] = useState(resume?.keyword ?? "");
  const [statusFilter, setStatusFilter] = useState(resume?.statusFilter ?? "");
  const [sort, setSort] = useState<SortKey>(resume?.sort ?? "default");
  const [open, setOpen] = useState<DrawerSelection | null>(
    // 抽屉记住题目本身而不是行号，写回后 model 更新时抽屉里的状态、版本随之更新。
    () => initial ? { kind: "item", id: targetKey(initial) } : null,
  );
  // 评分可能让当前题不再符合筛选或换了排序位置。写回后固定原来的题目顺序，关闭题目或改筛选时再恢复。
  const [queue, setQueue] = useState<QueueEntry[] | null>(resume?.queue ?? null);
  const [focused, setFocused] = useState(false);
  const [writing, setWriting] = useState(false);
  const listRef = useRef<HTMLDivElement>(null);
  const currentRow = useRef<HTMLButtonElement | null>(null);
  const weeklyTrigger = useRef<HTMLButtonElement | null>(null);
  const restoreFocus = useRef<HTMLElement | null>(null);

  useEffect(() => {
    const row = currentRow.current;
    const table = row?.closest(".ky-table-wrap");
    if (!row || !table || table.scrollHeight <= table.clientHeight) return;
    const bounds = row.getBoundingClientRect();
    const viewport = table.getBoundingClientRect();
    if (bounds.bottom > viewport.bottom) table.scrollTop += bounds.bottom - viewport.bottom;
    if (bounds.top < viewport.top) table.scrollTop -= viewport.top - bounds.top;
  }, [open]);

  function openNote(href: string) {
    // 只在当前历史记录中记住筛选和题号，笔记副本不存题库状态。
    if (open?.kind === "item") {
      const reviewItem: ResumeItem = { id: open.id, keyword, statusFilter, sort, queue };
      window.history.replaceState({ ...window.history.state, reviewItem }, "");
    }
    window.location.hash = href;
    window.history.replaceState({ ...window.history.state, fromSkills: true }, "");
  }

  const activeTab = subjects.includes(tab) ? tab : subjects[0] ?? "";
  const rows = model.tables[activeTab] ?? [];
  const statuses = useMemo(() => [...new Set(rows.map((row) => row.status).filter((status) => status !== ""))], [rows]);

  const visible = useMemo(() => {
    if (queue) {
      const byKey = new Map([...items.values()].map((item) => [targetKey(item), item] as const));
      const kept = queue.map(({ id, key }) => {
        const same = items.get(id);
        return same && targetKey(same) === key ? same : byKey.get(key);
      });
      return [...new Set(kept)].filter((item) => item !== undefined);
    }
    const q = keyword.trim().toLowerCase();
    const candidates = memberFilter
      ? [...new Set(memberFilter.members)].map((id) => items.get(id)).filter((item): item is KaoyanItem => item?.subject === activeTab)
      : rows;
    const filtered = candidates.filter((row) => {
      if (statusFilter !== "" && row.status !== statusFilter) return false;
      if (q !== "" && !row.searchText.includes(q)) return false;
      return true;
    });
    if (sort === "date-desc") return [...filtered].sort((a, b) => b.date.localeCompare(a.date));
    if (sort === "date-asc") return [...filtered].sort((a, b) => a.date.localeCompare(b.date));
    if (sort === "title") return [...filtered].sort((a, b) => a.title.localeCompare(b.title, "zh-Hans-CN"));
    return filtered;
  }, [rows, keyword, statusFilter, sort, memberFilter, items, activeTab, queue]);

  const closeDrawer = useCallback(() => {
    if (writing) return;
    restoreFocus.current = (open?.kind === "entry" ? weeklyTrigger.current : currentRow.current) ?? listRef.current;
    setFocused(false);
    setQueue(null);
    setOpen(null);
  }, [writing, open?.kind]);

  // 抽屉卸载、列表重新可见之后才能聚焦。用户已经点到别的控件时，保留他的选择。
  useLayoutEffect(() => {
    const target = restoreFocus.current;
    restoreFocus.current = null;
    if (open || !target || document.activeElement !== document.body) return;
    (target.isConnected ? target : listRef.current)?.focus();
  }, [open]);

  const openItem =
    open?.kind === "item"
      ? [...items.values()].find((item) => targetKey(item) === open.id) ?? null
      : null;
  const entry = open?.kind === "entry" ? open.entry : openItem ? entryFromItem(openItem, labelOf(model, openItem.subject)) : null;
  const write: KaoyanWriteContext | undefined =
    openItem && ["vocab", "major", "reading"].includes(openItem.subject) && model.enabled_subjects.includes(openItem.subject)
      ? { item: openItem, model, planId: majorPlanIdFor(model, openItem), onWritten: (next) => {
          setQueue(visible.map((item) => ({ id: item.id, key: targetKey(item) })));
          onModel(next);
        } }
      : undefined;

  const position = openItem ? visible.findIndex((item) => item.id === openItem.id) : -1;
  const navigate = (offset: number) => {
    const target = visible[position + offset];
    if (target && !writing) setOpen({ kind: "item", id: targetKey(target) });
  };

  return (
    <div className={"ky-skills" + (entry ? " has-drawer" : "") + (entry && focused ? " is-focused" : "")}>
      <div className="ky-skills-head">
        {!model.binding.writable ? (
          <p className="note" role="status" data-ky-read-only>
            考研台账只读。请到<a href="#/settings">设置</a>{model.binding.pending ? "核对上一次写回" : "核对路径和独立副本"}。
          </p>
        ) : null}
        {subjects.length === 0 ? <p className="card">没有启用的科目</p> : null}
        <SubjectTabs model={model} subjects={subjects} active={activeTab} disabled={writing}
          onSelect={(subject) => {
            if (subject === activeTab) return;
            if (memberFilter) {
              window.location.hash = allOf(subject);
              return;
            }
            setQueue(null);
            setOpen(null);
            setTab(subject);
            setStatusFilter("");
            setKeyword("");
          }} />
        <ExamScopeSwitch model={model} subject={activeTab} disabled={writing} onSwitch={() => {
          setQueue(null);
          setOpen(null);
          setStatusFilter("");
        }} />
      </div>
      <div className="ky-skills-main" tabIndex={-1} ref={listRef} inert={writing}
        id="subject-panel" role={activeTab ? "tabpanel" : undefined}
        aria-labelledby={activeTab ? "subject-tab-" + activeTab : undefined}>
        {memberFilter ? (
          <div className="ky-chip" data-ky-member-chip>
            {memberFilter.back ? (
              <a className="ky-origin" href={memberFilter.back}>
                <Icon id="back" />{memberFilter.source} / {memberFilter.label || "复习清单"}
              </a>
            ) : <span>已筛选条目 {memberFilter.label}</span>}
            <a href={allOf(activeTab)} aria-label="清除来源筛选" title="清除来源筛选"><Icon id="close" /></a>
          </div>
        ) : null}
        <div className="ky-filters">
          <label className="ky-search">
            <Icon id="search" />
            <input
              type="search"
              aria-label="搜索题库"
              placeholder={memberFilter ? "搜索当前清单" : "搜索标题、章节或内容"}
              value={keyword}
              onChange={(event) => { setQueue(null); setKeyword(event.currentTarget.value); }}
            />
          </label>
          <select aria-label="按状态筛选" value={statusFilter} onChange={(event) => { setQueue(null); setStatusFilter(event.currentTarget.value); }}>
            <option value="">全部状态</option>
            {statuses.map((status) => (
              <option key={status} value={status}>
                {status}
              </option>
            ))}
          </select>
          <select aria-label="排序" value={sort} onChange={(event) => { setQueue(null); setSort(event.currentTarget.value as SortKey); }}>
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
                <th scope="col">标题（{visible.length}）</th>
                <th scope="col">状态</th>
                <th scope="col">日期</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((row: KaoyanItem) => (
                <tr key={row.id} data-ky-row={row.id} aria-current={row.id === openItem?.id || undefined}>
                  <td>
                    <button
                      type="button"
                      className="ky-row-button"
                      onClick={() => setOpen({ kind: "item", id: targetKey(row) })}
                      ref={row.id === openItem?.id ? currentRow : undefined}
                    >
                      {row.title}
                    </button>
                    {rowNotes(model, row).length > 0 ? <span className="note"> {rowNotes(model, row).join("、")}</span> : null}
                  </td>
                  <td>{row.status}</td>
                  <td className="ky-num">{row.date}</td>
                </tr>
              ))}
            </tbody>
          </table>
          {visible.length === 0 ? (
            <div className="ky-empty" role="status">
              <p className="note">没有符合条件的条目</p>
              {keyword || statusFilter ? (
                <button type="button" className="ghost hit" onClick={() => { setQueue(null); setStatusFilter(""); setKeyword(""); }}>
                  清空搜索和状态
                </button>
              ) : null}
            </div>
          ) : null}
        </div>
      </div>
      {entry ? (
        <KaoyanDrawer contentKey={openItem ? targetKey(openItem) : entry.key} entry={entry} onClose={closeDrawer} write={write}
          focused={focused} onFocusChange={setFocused}
          onOpenNote={openNote} onBusy={setWriting} busy={writing} guided={focused || !!memberFilter}
          position={position} count={visible.length} onStep={navigate} back={memberFilter?.back} />
      ) : null}
      <div className="ky-skills-extras" hidden={!!entry} inert={writing}>
        {activeTab === "vocab" ? <VocabEntryForm model={model} onModel={onModel} /> : null}
        {activeTab === "politics" ? <PoliticsUpsertForm model={model} onModel={onModel} /> : null}
        {activeTab === "math" ? <MathManifestForm model={model} onModel={onModel} /> : null}
        <WeeklySection
          model={model}
          onOpen={(entry, trigger) => {
            weeklyTrigger.current = trigger;
            setOpen({ kind: "entry", entry });
          }}
          onModel={onModel}
        />
      </div>
    </div>
  );
}

type FormWriteState = { kind: "idle" } | { kind: "busy" } | { kind: "done"; text: string } | { kind: "failed"; text: string };

function WriteFeedback({ state }: { state: FormWriteState }) {
  // 结果单独挂载，避免沿用“正在写回”的节点而跳过入场过渡。
  if (state.kind === "busy") return <p key="busy" role="status">正在写回</p>;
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
  onOpen: (entry: KaoyanDrawerEntry, trigger: HTMLButtonElement) => void;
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
      if (result.code === "UNCERTAIN") onModel(lockKaoyanModel(model));
      setState({ kind: "failed", text: result.message });
    }
  }

  return (
    <section className="card ky-weekly" id="weekly-practice" tabIndex={-1} data-ky-weekly>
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
                  onClick={(event) =>
                    onOpen({
                      key: sheet.id + ":" + (item.uid || String(index)),
                      title: item.title || "周复盘题",
                      subjectLabel: "周复盘 " + sheet.date + (item.section ? " / " + item.section : ""),
                      meta: [],
                      stem: item.prompt,
                      body: item.answer_note,
                      bodyLabel: "答案",
                    }, event.currentTarget)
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

export function KaoyanSkillsPage({ hash, data }: { hash: string; data: KaoyanData }) {
  return (
    <KaoyanShell title="技能题库" data={data}>
      {(model) => <SkillsView key={hash + model.binding.id + model.as_of} model={model} hash={hash} onModel={data.applyModel} />}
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

const VOCAB_ENTRY_LIMIT = 500;

function VocabEntryForm({ model, onModel }: { model: KaoyanModel; onModel: (model: KaoyanModel) => void }) {
  const [text, setText] = useState("");
  const [source, setSource] = useState("");
  const [state, setState] = useState<FormWriteState>({ kind: "idle" });
  const { entries, invalid } = useMemo(() => parseVocabLines(text), [text]);
  const known = new Set((model.tables.vocab ?? []).map((item) => normalizeWord(item.title)));
  const locked = state.kind === "busy" || !model.binding.writable;
  const tooMany = entries.length > VOCAB_ENTRY_LIMIT;

  async function submit(event: { preventDefault: () => void }) {
    event.preventDefault();
    setState({ kind: "busy" });
    const result = await postKaoyanAction(model, "vocab-upsert", {
      records: entries.map((entry) => ({ ...entry, source: source.trim() })),
    });
    if (result.ok) {
      onModel(result.model);
      setText("");
      setState({ kind: "done", text: result.already ? "这些词和释义已在词表中" : "已录入 " + entries.length + " 行，可以到「今天」开始复习" });
    } else {
      // 失败保留用户输入。
      if (result.code === "UNCERTAIN") onModel(lockKaoyanModel(model));
      setState({ kind: "failed", text: result.message });
    }
  }

  return (
    <form className="card ky-write" aria-label="批量录入难词" data-ky-vocab-form onSubmit={(event) => void submit(event)}>
      <h2>批量录入难词</h2>
      <label className="ky-write-field">
        <span>每行一个词，例如 yield v. 让步；产生</span>
        <textarea rows={6} value={text} disabled={locked} data-ky-vocab-lines
          onChange={(event) => { setText(event.currentTarget.value); setState({ kind: "idle" }); }} />
      </label>
      <label className="ky-write-field">
        <span>来源（可选）</span>
        <input type="text" value={source} disabled={locked} placeholder="例如 2024 Text 1" data-ky-vocab-source
          onChange={(event) => setSource(event.currentTarget.value)} />
      </label>
      {invalid.length ? (
        <p role="alert" data-ky-vocab-invalid>第 {invalid.slice(0, 10).join("、")} 行{invalid.length > 10 ? "等 " + invalid.length + " 行" : ""}没认出词和释义，改好后才能录入</p>
      ) : null}
      {tooMany ? <p role="alert">一次最多录入 {VOCAB_ENTRY_LIMIT} 个词，请分批</p> : null}
      {entries.length ? (
        <div className="ky-table-wrap ky-entry-preview">
          <table className="ky-table" data-ky-vocab-preview>
            <thead><tr><th scope="col">词</th><th scope="col">词性</th><th scope="col">释义</th></tr></thead>
            <tbody>
              {entries.map((entry, index) => (
                <tr key={index}>
                  <td>{entry.word}{known.has(entry.word) ? <span className="note"> 已有，只补充</span> : null}</td>
                  <td>{entry.pos}</td>
                  <td>{entry.meaning}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      ) : null}
      <p className="note">新词当天就会进入复习。已有的词只补充释义、词性和来源，掌握等级、次数和复习日期不变。</p>
      <div className="ky-write-actions">
        <button type="submit" className="ghost hit" disabled={locked || !entries.length || invalid.length > 0 || tooMany} data-ky-vocab-submit>
          {entries.length ? "录入 " + entries.length + " 行" : "录入"}
        </button>
        <WriteFeedback state={state} />
      </div>
    </form>
  );
}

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
      if (result.code === "UNCERTAIN") onModel(lockKaoyanModel(model));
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
      if (result.code === "UNCERTAIN") onModel(lockKaoyanModel(model));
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
