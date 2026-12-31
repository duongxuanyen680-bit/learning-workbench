import type { DataDirState, PickDataDirResult, RecoveryState, StartupState } from "@workbench/desktop-contract";
import {
  acquireWorkspaceLock,
  canonicalDataDir,
  createAssetsFetcher,
  DatabaseCorruptError,
  isBackupData,
  openLocalRuntime,
  SchemaVersionTooNewError,
  UpgradeBackupError,
  WorkspaceVersionTooNewError,
  type LocalRuntime,
  type WorkspaceLockHandle,
} from "@workbench/local-runtime";
import { DATABASE_FILE } from "@workbench/local-runtime/data-files";
import { normalizeCompareKey } from "@workbench/local-runtime/paths";
import { randomUUID } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import type { BackupService } from "./backup-service";
import { inspectDataDir, migrateDataDir, writeDataDir } from "./data-dir";
import type { Diagnostics, Phase } from "./diagnostics";
import type { HtmlRegistryStore } from "./html-registry";
import type { KaoyanService } from "./kaoyan-api";
import { readRecentRecoveryLog } from "./recovery-log";

const PURGE_DELAY_MS = 10_000;
const PURGE_INTERVAL_MS = 24 * 60 * 60 * 1000;

export const UNAVAILABLE = "当前工作区不可用";
const BACKUP_DATA_MESSAGE = "这是备份内的数据，直接打开会改动备份。请使用“从备份恢复”";

type Failure = Pick<RecoveryState, "reason" | "title" | "message" | "lockHolder" | "unknownMigrations" | "foundVersion">;

interface WorkspaceHost {
  userDataDir: string;
  appVersion: string;
  assetsDir: string;
  migrationsDir: string;
  diagnostics: Diagnostics;
  backups: Pick<BackupService, "upgradeRoot" | "startSchedule" | "stopSchedule">;
  /** 跟着数据目录一起换的配套资料。 */
  html: Pick<HtmlRegistryStore, "load">;
  kaoyan: Pick<KaoyanService, "reload" | "close">;
  quitting(): boolean;
  /** 离开当前工作区前保存编辑内容。false 表示还有没处理的更改，不能离开。 */
  saveEdits(): Promise<boolean>;
  /** 没有离开成，让编辑器继续接受输入。 */
  resumeEdits(): void;
  mirrorChanged(): void;
  /** 切换失败，原来的工作区也打不开了。 */
  lost(): void;
}

/**
 * 当前打开的工作区：数据目录、目录锁、数据库和启动状态，以及更换它们的唯一途径。
 *
 * 打开和更换都要放进 `enqueue`，否则两次更换会交错关闭或打开数据库。
 */
export class Workspace {
  private runtime: LocalRuntime | null = null;
  private lock: WorkspaceLockHandle | null = null;
  private state: StartupState | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  /** 同一次恢复过程的诊断记录共用一个编号。 */
  private recoveryId: string | undefined;
  private stopPurge = () => {};
  private readonly assets: ReturnType<typeof createAssetsFetcher>;

  constructor(private readonly host: WorkspaceHost) {
    this.assets = createAssetsFetcher(host.assetsDir);
  }

  /** 恢复模式下和更换途中为 null。 */
  get current(): { runtime: LocalRuntime; dataDir: string } | null {
    return this.runtime && { runtime: this.runtime, dataDir: this.location.dataDir };
  }

  get startup(): StartupState | null {
    return this.state;
  }

  get location(): DataDirState {
    return this.state?.mode === "ready"
      ? { dataDir: this.state.dataDir, configured: this.state.configured }
      : { dataDir: "", configured: false };
  }

  enqueue<T>(task: () => Promise<T>): Promise<T> {
    if (this.host.quitting()) return Promise.reject(new Error("程序正在退出"));
    const next = this.queue.then(task, task);
    this.queue = next.catch(() => undefined);
    return next;
  }

  /** 排队执行只对现在这个工作区有意义的操作。轮到时已经换了工作区，就改为执行 `changed`。 */
  enqueueCurrent<T>(task: (runtime: LocalRuntime) => T | Promise<T>, changed: () => T): Promise<T> {
    const asked = this.runtime;
    return this.enqueue(async () => asked !== null && asked === this.runtime ? task(asked) : changed());
  }

  /** 等已经排队的操作全部结束。 */
  async settled(): Promise<void> {
    await this.queue;
  }

  /** 协议在启动时只安装一次，请求总是转给当前数据库。 */
  async fetch(request: Request): Promise<Response> {
    if (this.runtime === null) {
      const { pathname } = new URL(request.url);
      return pathname === "/api" || pathname.startsWith("/api/")
        ? new Response("Service Unavailable", { status: 503 })
        : this.assets.fetch(request);
    }
    try {
      const response = await this.runtime.fetch(request);
      if (response.status >= 500) void this.host.diagnostics.record("database", "failed", "WRITE_FAILED");
      return response;
    } catch (error) {
      this.host.diagnostics.failure("database", error);
      return new Response("Workspace unavailable", { status: 500 });
    }
  }

  /** 按保存的设置打开工作区。打不开时进入恢复模式，原设置不动。 */
  async open(): Promise<StartupState> {
    const found = await inspectDataDir(this.host.userDataDir);
    if (found.dataDir === null) {
      const titles = {
        "corrupt-settings": "数据目录设置损坏",
        "missing-offline": "工作区目录离线或缺失",
        "permission-denied": "没有目录读写权限",
      };
      this.state = await this.recovery("inspect", found.configuredPath, {
        reason: found.status, title: titles[found.status], message: found.message,
      });
    } else {
      this.state = await this.tryOpen(found.dataDir, found.configured, found.configuredPath);
    }
    if (this.state.mode === "ready") this.recovered();
    return this.state;
  }

  /** 恢复模式下改用另一个目录。打不开时原来的恢复状态不变。`existing` 要求目录里已有数据库。 */
  async openInstead(dataDir: string, options?: { existing?: boolean }): Promise<PickDataDirResult> {
    const configuredPath = this.state?.mode === "recovery" ? this.state.configuredPath : null;
    if (options?.existing) {
      let database;
      try {
        database = await lstat(join(dataDir, DATABASE_FILE));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") {
          return { status: "rejected", message: openFailure(error, this.host.diagnostics).message };
        }
      }
      if (!database?.isFile()) {
        return {
          status: "rejected",
          message: `所选目录不包含已有工作台数据库（${DATABASE_FILE}）。如需新建或改用其他目录，请使用“选择或新建其他目录”。`,
        };
      }
    }
    if (await isBackupData(dataDir)) return { status: "rejected", message: BACKUP_DATA_MESSAGE };
    const state = await this.tryOpen(dataDir, true, dataDir);
    if (state.mode === "recovery") {
      return { status: "rejected", message: state.title + "。" + state.message };
    }
    try {
      await writeDataDir(this.host.userDataDir, dataDir);
    } catch (error) {
      await this.close().catch(() => undefined);
      await this.release();
      const failed = await this.recovery("write-settings", configuredPath, {
        reason: "open-failed", title: "无法保存数据目录设置", message: this.host.diagnostics.failure("write-settings", error),
      });
      this.state = failed;
      return { status: "rejected", message: failed.title + "。" + failed.message };
    }
    this.recovered();
    return { status: "switched", dataDir };
  }

  /** 换到另一个数据目录。返回 false 表示本来就是这个目录，只把它记成用户的选择。 */
  async switchTo(nextDir: string, options?: { migrate?: boolean }): Promise<boolean> {
    const { userDataDir, diagnostics } = this.host;
    const oldLock = this.lock;
    if (!oldLock || this.state?.mode !== "ready" || this.runtime === null) {
      throw new Error(UNAVAILABLE);
    }
    const previous = this.location;
    if (await isBackupData(nextDir)) throw new Error(BACKUP_DATA_MESSAGE);
    const next = await canonicalDataDir(nextDir);
    if (normalizeCompareKey(next) === normalizeCompareKey(previous.dataDir)) {
      if (options?.migrate) {
        throw new Error("目标目录与当前数据目录相同");
      }
      try {
        await writeDataDir(userDataDir, next);
      } catch (error) {
        throw new Error("无法保存数据目录设置。" + diagnostics.failure("write-settings", error));
      }
      this.state = { ...this.state, dataDir: next, configured: true };
      return false;
    }

    const nextLock = await acquireWorkspaceLock(next, { userDataDir });
    if (!nextLock.ok) {
      throw new Error("目标目录已被另一实例占用，请先关闭对应实例");
    }

    if (!await this.host.saveEdits()) {
      await nextLock.handle.release();
      throw new Error("请先处理未保存的更改，工作区没有切换。");
    }

    // 新设置落盘前保留旧锁。任何一步失败都在原锁下重新打开旧库。
    let nextRuntime: LocalRuntime | undefined;
    let migrationError: Error | undefined;
    try {
      await this.close();
      if (options?.migrate) {
        const migrated = await migrateDataDir(previous.dataDir, next);
        if (!migrated.ok) {
          migrationError = new Error(migrated.message);
          throw migrationError;
        }
      }
      nextRuntime = await this.openRuntime(nextLock.handle);
      await writeDataDir(userDataDir, next);
    } catch (error) {
      await nextRuntime?.close().catch(() => undefined);
      await nextLock.handle.release().catch(() => undefined);
      await this.reopen(previous, oldLock);
      this.host.resumeEdits();
      if (migrationError) throw migrationError;
      const message = nextRuntime
        ? "无法保存数据目录设置。" + diagnostics.failure("write-settings", error)
        : openFailure(error, diagnostics).title;
      throw new Error(message, { cause: error });
    }

    this.activate(nextRuntime, nextLock.handle, true);
    await oldLock.release().catch(() => undefined);
    return true;
  }

  /** 关闭数据库和配套服务，目录锁继续持有。 */
  async close(): Promise<void> {
    this.stopPurge();
    this.host.backups.stopSchedule();
    const active = this.runtime;
    this.runtime = null;
    try {
      await active?.close();
    } finally {
      await this.host.kaoyan.close();
    }
  }

  async release(): Promise<void> {
    const lock = this.lock;
    this.lock = null;
    await lock?.release().catch((error) => { this.host.diagnostics.failure("lock", error); });
  }

  private async openRuntime(lock: WorkspaceLockHandle): Promise<LocalRuntime> {
    const { diagnostics } = this.host;
    const dataDir = lock.canonicalDir;
    let mirrorIssue: string | undefined;
    const opened = await openLocalRuntime({
      dataDir,
      assetsDir: this.host.assetsDir,
      migrationsDir: this.host.migrationsDir,
      upgradeBackup: { root: await this.host.backups.upgradeRoot(), appVersion: this.host.appVersion },
      onMirrorStatus: (status) => {
        const code = status.errorCode ?? (status.conflicts.length ? "MIRROR_CONFLICT" : undefined);
        if (code && !mirrorIssue) {
          mirrorIssue = randomUUID();
          void diagnostics.record("mirror", "pending", code, mirrorIssue);
        } else if (!code && mirrorIssue) {
          void diagnostics.record("mirror", "recovered", undefined, mirrorIssue);
          mirrorIssue = undefined;
        }
        if (this.lock === lock) this.host.mirrorChanged();
      },
      lock,
    });
    // 配套资料也必须能加载，之后才能保存新设置并对外提供工作区。
    try {
      await this.host.html.load(dataDir);
      await this.host.kaoyan.reload(dataDir);
      return opened;
    } catch (error) {
      await opened.close().catch(() => undefined);
      throw error;
    }
  }

  private activate(opened: LocalRuntime, lock: WorkspaceLockHandle, configured: boolean): StartupState {
    this.runtime = opened;
    this.lock = lock;
    this.stopPurge();
    this.stopPurge = startPurge(opened, (error) => { this.host.diagnostics.failure("purge", error); });
    this.host.backups.startSchedule();
    this.state = {
      mode: "ready", dataDir: lock.canonicalDir, configured,
      workspaceId: opened.workspaceId, directoryOwnership: opened.directoryOwnership,
    };
    return this.state;
  }

  private async tryOpen(dataDir: string, configured: boolean, configuredPath: string | null): Promise<StartupState> {
    const { userDataDir, diagnostics } = this.host;
    let lock;
    try {
      if (!configured) await mkdir(dataDir, { recursive: true });
      lock = await acquireWorkspaceLock(dataDir, { userDataDir });
    } catch (error) {
      return this.recovery("lock", configuredPath, openFailure(error, diagnostics));
    }
    if (!lock.ok) {
      return this.recovery("lock", configuredPath, {
        reason: "locked", title: "当前目录已被另一实例占用",
        message: "检测到另一进程正在使用此工作区目录。请先关闭对应实例，再点击重试打开。",
        lockHolder: lock.holder,
      });
    }
    let opened: LocalRuntime;
    try {
      opened = await this.openRuntime(lock.handle);
    } catch (error) {
      await lock.handle.release().catch(() => undefined);
      return this.recovery("open", configuredPath, openFailure(error, diagnostics));
    }
    return this.activate(opened, lock.handle, configured);
  }

  /** 切换失败后回到原来的工作区。 */
  private async reopen(previous: DataDirState, lock: WorkspaceLockHandle): Promise<void> {
    try {
      this.activate(await this.openRuntime(lock), lock, previous.configured);
    } catch (error) {
      await this.release();
      const failed = await this.recovery(
        "rollback", previous.configured ? previous.dataDir : null, openFailure(error, this.host.diagnostics));
      this.state = failed;
      this.host.lost();
      throw new Error(failed.title);
    }
  }

  private async recovery(phase: Phase, configuredPath: string | null, failure: Failure): Promise<RecoveryState> {
    this.recoveryId ??= randomUUID();
    await this.host.diagnostics.record(phase, "failed", failure.reason.toUpperCase().replaceAll("-", "_"), this.recoveryId);
    const { logPath, lines } = await readRecentRecoveryLog(this.host.userDataDir);
    return { mode: "recovery", ...failure, configuredPath, pointerPreserved: true, logPath, recentLogLines: lines };
  }

  private recovered(): void {
    if (this.recoveryId) void this.host.diagnostics.record("open", "recovered", undefined, this.recoveryId);
    this.recoveryId = undefined;
  }
}

/** 打不开工作区时，给用户的原因和下一步。 */
function openFailure(error: unknown, diagnostics: Diagnostics): Failure {
  if (error instanceof SchemaVersionTooNewError) {
    return {
      reason: "version-too-new", title: "数据库版本高于当前程序", message: "请使用更新版本的程序打开此数据库。",
      unknownMigrations: error.unknownMigrations, foundVersion: error.userVersion,
    };
  }
  if (error instanceof WorkspaceVersionTooNewError) {
    return {
      reason: "version-too-new", title: "工作区版本高于当前程序", message: "请使用更新版本的程序打开此工作区。",
      foundVersion: error.foundVersion,
    };
  }
  if (error instanceof UpgradeBackupError) {
    return {
      reason: "open-failed", title: "升级前备份失败",
      message: "数据库尚未升级，原资料没有改动。" + diagnostics.failure("backup", error),
    };
  }
  if (error instanceof DatabaseCorruptError) {
    return { reason: "corrupt-db", title: "数据库文件损坏", message: "数据库未通过完整性检查，请选择可用的备份目录。" };
  }
  switch ((error as NodeJS.ErrnoException | null)?.code) {
    case "ENOSPC": case "EDQUOT":
      return { reason: "open-failed", title: "磁盘空间不足", message: "请释放空间后重试打开原库。" };
    case "EBUSY":
      return { reason: "locked", title: "工作区文件正在使用中", message: "请关闭占用文件的程序后重试。" };
    case "ENOENT": case "ENOTDIR": case "ENODEV": case "EIO":
      return { reason: "missing-offline", title: "工作区目录离线或缺失", message: "数据目录不存在或所在磁盘离线" };
    case "EACCES": case "EPERM": case "EROFS":
      return { reason: "permission-denied", title: "没有目录读写权限", message: "没有该数据目录的读写权限" };
    default:
      return { reason: "open-failed", title: "无法打开工作区", message: "请检查工作区目录和磁盘状态后重试。" };
  }
}

/** 定期清空回收站里过期的内容。返回停止函数。 */
function startPurge(runtime: LocalRuntime, failed: (error: unknown) => void): () => void {
  const run = () => { void runtime.runScheduled().catch(failed); };
  const first = setTimeout(run, PURGE_DELAY_MS);
  const loop = setInterval(run, PURGE_INTERVAL_MS);
  first.unref();
  loop.unref();
  return () => {
    clearTimeout(first);
    clearInterval(loop);
  };
}
