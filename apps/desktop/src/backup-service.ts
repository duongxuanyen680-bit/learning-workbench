import {
  BackupDamagedError, configFingerprint, hasDailyBackupOn, isInside, listBackups, pruneDailyBackups, readRestoreRecord,
  restoreWorkspace, sameVolume, SchemaVersionTooNewError, writeRestoreRecord,
  type BackupKind, type BackupProgress, type BackupSummary, type ExternalKind, type LocalRuntime, type RestoreReport,
} from "@workbench/local-runtime";
import { replaceFile } from "@workbench/local-runtime/workspace-files";
import { access, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { htmlRegistryPath, normalizeComparePath, readHtmlRegistry, writeHtmlRegistry } from "./html-registry";
import { kaoyanConfigPath } from "./kaoyan-config";

export const BACKUP_SETTINGS_FILE = "backup-settings.json";

const CHECK_DELAY_MS = 60_000;
const CHECK_INTERVAL_MS = 60 * 60 * 1000;

export interface LastRestore {
  at: string;
  backupId: string;
  targetDir: string;
}

interface BackupSettings {
  root?: string;
  lastRestore?: LastRestore;
}

export interface BackupStatus {
  root: string;
  isDefault: boolean;
  location: "same" | "other" | "unknown";
  workspaceId: string | null;
  backups: BackupSummary[];
  listFailed: boolean;
  lastRestore: LastRestore | null;
  lastError: string | null;
  job: (BackupProgress & { kind: "backup" | "restore" }) | null;
  restored: { report: RestoreReport; pending: ExternalKind[] } | null;
}

export type BackupActionResult =
  | { status: "created" | "unchanged"; backup: BackupSummary }
  | { status: "restored"; report: RestoreReport }
  | { status: "done" }
  | { status: "cancelled" }
  | { status: "rejected"; message: string };

export interface BackupHost {
  userDataDir(): string;
  /** 当前工作区。恢复模式下为 null。 */
  active(): { runtime: LocalRuntime; dataDir: string } | null;
  paths(): { assetsDir: string; migrationsDir: string };
  appVersion: string;
  enqueue<T>(task: () => Promise<T>): Promise<T>;
  /** 记录诊断日志并返回可显示的原因。 */
  failure(phase: "backup" | "restore", error: unknown): string;
  reloadHtml(dataDir: string): Promise<void>;
  reloadKaoyan(dataDir: string): Promise<void>;
  hasKaoyanConfig(): boolean;
}

function rejected(message: string): BackupActionResult {
  return { status: "rejected", message };
}

export class BackupService {
  private job: BackupStatus["job"] = null;
  private running: Promise<unknown> = Promise.resolve();
  private stopping = new AbortController();
  private lastError: string | null = null;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private checked: { runtime: LocalRuntime; root: string; writes: number; config: string } | null = null;

  constructor(private readonly host: BackupHost, private readonly checkDelayMs = CHECK_DELAY_MS) {}

  defaultRoot(): string {
    return join(this.host.userDataDir(), "backups");
  }

  private async settings(): Promise<BackupSettings> {
    try {
      const value = JSON.parse(await readFile(join(this.host.userDataDir(), BACKUP_SETTINGS_FILE), "utf8"));
      const last = value?.lastRestore;
      return {
        ...(typeof value?.root === "string" && isAbsolute(value.root) ? { root: value.root } : {}),
        ...(typeof last?.at === "string" && typeof last.backupId === "string" && typeof last.targetDir === "string"
          ? { lastRestore: last } : {}),
      };
    } catch {
      return {};
    }
  }

  private async saveSettings(patch: BackupSettings): Promise<void> {
    await replaceFile(join(this.host.userDataDir(), BACKUP_SETTINGS_FILE),
      JSON.stringify({ ...await this.settings(), ...patch }, null, 2) + "\n");
  }

  async root(): Promise<string> {
    return (await this.settings()).root ?? this.defaultRoot();
  }

  /** 选定的备份盘离线时改用默认目录，升级不会因此缺少备份或无法进行。 */
  async upgradeRoot(): Promise<string> {
    const root = await this.root();
    return access(root).then(() => root, () => this.defaultRoot());
  }

  async status(): Promise<BackupStatus> {
    const settings = await this.settings();
    const root = settings.root ?? this.defaultRoot();
    const active = this.host.active();
    let listFailed = false;
    const backups = await listBackups(root).catch(() => { listFailed = true; return []; });
    if (settings.root) await access(root).catch(() => { listFailed = true; });
    const same = active ? await sameVolume(active.dataDir, await access(root).then(() => root, () => this.host.userDataDir())) : null;
    const record = active ? await readRestoreRecord(active.dataDir) : null;
    return {
      root, isDefault: !settings.root, location: listFailed || same === null ? "unknown" : same ? "same" : "other",
      workspaceId: active?.runtime.workspaceId ?? null, backups, listFailed,
      lastRestore: settings.lastRestore ?? null, lastError: this.lastError, job: this.job,
      restored: record && { report: record.report, pending: (["html", "kaoyan"] as const).filter((kind) => record.pending[kind] !== undefined) },
    };
  }

  async setRoot(chosen: string): Promise<BackupActionResult> {
    try {
      const root = await realpath(chosen);
      const active = this.host.active();
      if (active && isInside(active.dataDir, root) && !isInside(this.defaultRoot(), root)) {
        return rejected("备份不能保存在数据目录里面，请选择其他位置");
      }
      await this.saveSettings({ root });
      return { status: "done" };
    } catch (error) {
      return rejected("无法使用所选的备份位置。" + this.host.failure("backup", error));
    }
  }

  private explain(phase: "backup" | "restore", error: unknown): string {
    const reason = this.host.failure(phase, error);
    const code = (error as { code?: unknown } | null)?.code;
    const known = error instanceof BackupDamagedError || error instanceof SchemaVersionTooNewError ||
      code === "INVALID_TARGET" || code === "LOCKED" || code === "EEXIST" || code === "VERSION_TOO_NEW";
    return known ? (error as Error).message : reason;
  }

  /** 同一时间只做一次备份或恢复，避免互相占用磁盘和进度显示。 */
  private async exclusive(kind: "backup" | "restore", task: () => Promise<BackupActionResult>): Promise<BackupActionResult> {
    if (this.job) return rejected("已有备份或恢复正在进行，请等待完成");
    if (this.stopping.signal.aborted) return rejected("程序正在退出");
    this.job = { kind, done: 0, total: 0 };
    const work = task().catch((error: unknown) =>
      this.stopping.signal.aborted || (error as { code?: unknown } | null)?.code === "CANCELLED"
        ? { status: "cancelled" as const }
        : rejected((kind === "backup" ? "备份未完成。" : "恢复未完成，原资料没有改动。") + this.explain(kind, error)));
    this.running = work;
    try {
      return await work;
    } finally {
      this.job = null;
    }
  }

  private progress(kind: "backup" | "restore") {
    return (value: BackupProgress) => { this.job = { kind, ...value }; };
  }

  async create(kind: BackupKind, expected?: LocalRuntime): Promise<BackupActionResult> {
    const result = await this.exclusive("backup", async () => {
      const root = await this.root();
      if ((await this.settings()).root) await access(root);
      // 排队只等到快照完成，附件复制期间仍可切换页面和保存。
      const { active, backup } = await this.host.enqueue(async () => {
        const active = this.host.active();
        if (!active || (expected && expected !== active.runtime)) throw Object.assign(new Error("当前工作区不可用"), { code: "ENOENT" });
        const backup = active.runtime.createBackup({
          root, kind, appVersion: this.host.appVersion, skipUnchanged: kind !== "manual", onProgress: this.progress("backup"),
        });
        await backup.snapshot;
        return { active, backup };
      });
      const done = await backup.done;
      if (kind === "daily" && done.status === "created") {
        await pruneDailyBackups(root, active.runtime.workspaceId).catch((error: unknown) => { this.host.failure("backup", error); });
      }
      return done;
    });
    if (result.status === "rejected") this.lastError = result.message;
    else if (result.status !== "cancelled") this.lastError = null;
    return result;
  }

  async findBackup(id: unknown): Promise<string | null> {
    return (await listBackups(await this.root())).find((item) => item.id === id)?.path ?? null;
  }

  restore(backupDir: string, targetDir: string): Promise<BackupActionResult> {
    return this.exclusive("restore", async () => {
      const target = await realpath(targetDir);
      const active = this.host.active();
      if ((active && isInside(active.dataDir, target)) || isInside(await this.root(), target)) {
        throw Object.assign(new Error("请选择当前数据目录和备份位置之外的空目录"), { code: "INVALID_TARGET" });
      }
      const { report } = await restoreWorkspace({
        backupDir, targetDir: target, ...this.host.paths(), signal: this.stopping.signal, onProgress: this.progress("restore"),
      });
      await this.saveSettings({ lastRestore: { at: report.restoredAt, backupId: report.backup.id, targetDir: report.targetDir } })
        .catch((error: unknown) => { this.host.failure("restore", error); });
      return { status: "restored", report };
    });
  }

  /** 只打开由本程序恢复并通过试打开的目录。 */
  async restoredDir(): Promise<string | null> {
    const target = (await this.settings()).lastRestore?.targetDir;
    return target && (await readRestoreRecord(target))?.report.opened ? target : null;
  }

  /** 恢复后的外部连接须逐项确认。启用时合并网页登记，不覆盖恢复后新建的内容。 */
  confirmExternal(kind: ExternalKind, enable: boolean): Promise<BackupActionResult> {
    return this.host.enqueue(async () => {
      const active = this.host.active();
      const record = active && await readRestoreRecord(active.dataDir);
      if (!active || record?.pending[kind] === undefined) return rejected("没有待确认的外部资料");
      try {
        if (enable && kind === "html") {
          const message = await this.mergeHtml(active.dataDir, record.pending.html!);
          if (message) return rejected(message);
          await this.host.reloadHtml(active.dataDir);
        }
        if (enable && kind === "kaoyan") {
          if (this.host.hasKaoyanConfig()) return rejected("当前已有考研配置，请先清除，或选择不启用");
          const { config, pending } = record.pending.kaoyan!;
          if (pending !== undefined) await replaceFile(join(active.dataDir, "kaoyan-pending.json"), pending);
          if (config !== undefined) await replaceFile(kaoyanConfigPath(active.dataDir), config);
          await this.host.reloadKaoyan(active.dataDir);
        }
        delete record.pending[kind];
        await writeRestoreRecord(active.dataDir, record);
        return { status: "done" };
      } catch (error) {
        return rejected("没有完成设置。" + this.host.failure("restore", error));
      }
    });
  }

  private async mergeHtml(dataDir: string, original: string): Promise<string | null> {
    const temp = await mkdtemp(join(tmpdir(), "workbench-registry-"));
    try {
      await replaceFile(htmlRegistryPath(temp), original);
      const [restored, current] = await Promise.all([readHtmlRegistry(temp), readHtmlRegistry(dataDir)]);
      if (restored.error || current.error) return restored.error ? "备份中的网页登记已损坏，无法启用" : current.error;
      const ids = new Set(current.entries.map((entry) => entry.id));
      const paths = new Set(current.entries.map((entry) => normalizeComparePath(entry.path)));
      await writeHtmlRegistry(dataDir, [
        ...current.entries,
        ...restored.entries.filter((entry) => !ids.has(entry.id) && !paths.has(normalizeComparePath(entry.path))),
      ]);
      return null;
    } finally {
      await rm(temp, { recursive: true, force: true }).catch(() => undefined);
    }
  }

  startSchedule(): void {
    this.stopSchedule();
    const check = () => { void this.checkDaily().catch((error: unknown) => { this.host.failure("backup", error); }); };
    this.timers = [setTimeout(check, this.checkDelayMs), setInterval(check, CHECK_INTERVAL_MS)];
    for (const timer of this.timers) timer.unref();
  }

  stopSchedule(): void {
    for (const timer of this.timers) clearTimeout(timer);
    this.timers = [];
  }

  /** 每天首次检查时与最近备份比较，之后仅在数据库、配置文件或备份位置有变化时再查。 */
  async checkDaily(now = new Date()): Promise<void> {
    const active = this.host.active();
    if (!active || this.job) return;
    const writes = active.runtime.writeCount;
    const config = await configFingerprint(active.dataDir);
    const root = await this.root();
    if (this.checked?.runtime === active.runtime && this.checked.root === root &&
        this.checked.writes === writes && this.checked.config === config) return;
    const backups = await listBackups(root).catch(() => []);
    if (hasDailyBackupOn(backups, active.runtime.workspaceId, now)) return;
    const result = await this.create("daily", active.runtime);
    if (result.status === "created" || result.status === "unchanged") this.checked = { runtime: active.runtime, root, writes, config };
  }

  /** 退出前取消未完成的备份或恢复，并等待它们清理自己的文件。 */
  stop(): void {
    this.stopSchedule();
    this.stopping.abort(new Error("程序正在退出"));
  }

  async settled(): Promise<void> {
    await this.running;
  }
}
