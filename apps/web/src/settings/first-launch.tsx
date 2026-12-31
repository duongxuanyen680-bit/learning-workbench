import { useEffect, useState } from "react";
import { desktopBridge } from "../platform/desktop";
import { Dialog } from "../ui/dialog";

/** 桌面版第一次打开时，请用户确认数据目录。已经选过就不出现。 */
export function DataDirFirstLaunch() {
  const bridge = desktopBridge();
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  useEffect(() => {
    if (!bridge) {
      return;
    }
    let alive = true;
    bridge.getDataDir().then(
      (state) => {
        if (alive && !state.configured) {
          setPending(true);
        }
      },
      () => undefined,
    );
    return () => {
      alive = false;
    };
  }, [bridge]);

  if (!bridge || !pending) {
    return null;
  }

  async function useDefault() {
    if (!bridge) return;
    setFailed(null);
    try {
      await bridge.confirmDefaultDataDir();
      setPending(false);
    } catch {
      setFailed("没能保存目录设置，检查磁盘权限后重试。");
    }
  }

  async function pick() {
    if (!bridge) return;
    setFailed(null);
    try {
      const result = await bridge.pickDataDir();
      if (result.status === "switched") {
        setPending(false);
      } else if (result.status === "rejected") {
        setFailed(result.message);
      }
    } catch {
      setFailed("没能切换到所选目录，检查文件夹权限后重试。");
    }
  }

  return (
    // 选好目录之前不能关掉。
    <Dialog className="db-dialog data-dir-dialog" aria-labelledby="data-dir-first-title" onDismiss={() => undefined}>
      <h2 id="data-dir-first-title">选择数据目录</h2>
      <p className="note">保存笔记、表格和附件的位置。新用户点默认目录即可，工作台会自动备份；已有资料库选其他目录。</p>
      {failed ? <p role="alert">{failed}</p> : null}
      <div className="dialog-actions">
        <button type="button" className="ghost hit" onClick={() => void pick()}>
          选择其他目录
        </button>
        <button type="button" className="primary hit" onClick={() => void useDefault()}>
          使用默认目录
        </button>
      </div>
    </Dialog>
  );
}
