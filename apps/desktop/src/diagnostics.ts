import { appendRecoveryLog } from "./recovery-log";

type Entry = Parameters<typeof appendRecoveryLog>[1];
export type Phase = Entry["phase"];
export type Diagnostics = ReturnType<typeof createDiagnostics>;

/** 本地诊断记录。只写固定字段，不写路径和异常原文。 */
export function createDiagnostics(userDataDir: string, version: string) {
  function record(phase: Phase, status: Entry["status"], code?: string, operationId?: string): Promise<void> {
    return appendRecoveryLog(userDataDir, { version, phase, status, code, operationId });
  }

  /** 记下一次失败，返回可以显示给用户的处理办法。 */
  function failure(phase: Phase, error: unknown): string {
    const code = (error as NodeJS.ErrnoException | null)?.code ?? "WRITE_FAILED";
    void record(phase, "failed", code);
    switch (code) {
      case "ENOSPC": case "EDQUOT": return "磁盘空间不足，请释放空间后重试。";
      case "ENOENT": case "ENODEV": case "EIO": return "请检查磁盘连接和目录是否可用。";
      case "EBUSY": return "文件持续被占用，请关闭使用它的程序后重试。";
      case "EPERM": case "EACCES": case "EROFS": return "请检查写入权限、只读属性或文件占用。";
      default: return "请检查磁盘和目录后重试。";
    }
  }

  return { record, failure };
}
