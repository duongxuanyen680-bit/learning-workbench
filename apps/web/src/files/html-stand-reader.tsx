import type { HtmlBlockedSummary, HtmlBlockReason, HtmlStandEntry } from "@workbench/desktop-contract";
import { useEffect, useState } from "react";
import { desktopBridge } from "../platform/desktop";
import { authBadgeLabel, type Stand } from "./html-stand-data";

const BLOCK_REASON_LABELS: Record<HtmlBlockReason, string> = {
  "external-network": "外网或 CDN 请求",
  "unauthorized-sibling": "同目录未授权文件",
  "disallowed-extension": "受限后缀资源",
  "path-escape": "越界路径请求",
  "method-not-allowed": "不支持的请求方法",
};

const BLOCK_REASON_ADVICE: Record<HtmlBlockReason, string> = {
  "external-network": "建议将外链脚本、字体或图片下载到本地后，通过“授权附加文件”或“登记目录”离线加载。",
  "unauthorized-sibling": "若页面确实需要同目录的脚本、样式或图片，请点击“授权附加文件”或“授权资源目录”。",
  "disallowed-extension": "若需要读取本地 JSON 或 CSV 数据，请在授权设置中开启“允许 JSON/CSV”或单独授权该文件。",
  "path-escape": "展台禁止访问授权目录之外的路径或符号链接。",
  "method-not-allowed": "展台仅支持本地只读 GET 或 HEAD 请求。",
};

function encodePathSegments(relPath: string): string {
  return relPath
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

function iframeUrlFor(entryId: string, relPath: string): string {
  const root = desktopBridge()?.standUrl?.(entryId) ?? `local-html://${entryId}/`;
  return root + encodePathSegments(relPath);
}

function GrantButtons({ stand }: { stand: Stand }) {
  return (
    <>
      <button type="button" className="ghost" onClick={() => void stand.grantFiles()}>
        授权附加文件
      </button>
      <button type="button" className="ghost" onClick={() => void stand.grantFolder()}>
        授权资源目录
      </button>
    </>
  );
}

/** 旧版登记升级后，请使用者确认能读哪些文件。 */
function LegacyBanner({ stand }: { stand: Stand }) {
  return (
    <div className="html-stand-banner" data-html-legacy-banner role="status">
      <p>
        旧版单文件登记已自动收紧为“仅单文件”授权，同目录其他文件默认不可读。请确认此条目的授权范围。
      </p>
      <div className="html-stand-banner-actions">
        <button
          type="button"
          className="ghost"
          onClick={() => void stand.authorize({ mode: "file-only", confirmLegacy: true })}
        >
          确认仅单文件
        </button>
        <GrantButtons stand={stand} />
      </div>
    </div>
  );
}

function AuthorizationBar({ stand, entry }: { stand: Stand; entry: HtmlStandEntry }) {
  return (
    <div className="html-stand-auth-bar" data-html-auth-bar>
      {entry.kind === "file" ? (
        <>
          <GrantButtons stand={stand} />
          {entry.allowedFiles.length > 0 || entry.assetsDir !== null ? (
            <button
              type="button"
              className="ghost"
              onClick={() => void stand.authorize({ mode: "file-only" })}
            >
              收回附加授权
            </button>
          ) : null}
          {entry.allowedFiles.length > 0 ? (
            <span className="note ky-num">已授权 {entry.allowedFiles.length} 个附加文件</span>
          ) : null}
          {entry.assetsDir !== null ? (
            <span className="note data-dir-path">已授权资源目录 {entry.assetsDir}</span>
          ) : null}
        </>
      ) : null}
      <label className="ky-check">
        <input
          type="checkbox"
          checked={entry.allowDataAssets}
          onChange={(event) => void stand.authorize({ allowDataAssets: event.currentTarget.checked })}
        />
        允许 JSON/CSV
      </label>
      <label className="ky-check">
        <input
          type="checkbox"
          checked={entry.allowForms}
          onChange={(event) => void stand.authorize({ allowForms: event.currentTarget.checked })}
        />
        允许表单
      </label>
    </div>
  );
}

function BlockedBanner({ blocked, onRefresh }: { blocked: HtmlBlockedSummary; onRefresh: () => void }) {
  return (
    <div className="html-stand-banner" data-html-blocked-banner role="status">
      <div className="html-stand-banner-head">
        <strong className="ky-num">已拦截 {blocked.total} 个资源请求</strong>
        <button type="button" className="ghost" onClick={() => onRefresh()}>
          刷新拦截记录
        </button>
      </div>
      <ul className="html-stand-blocked-reasons">
        {(Object.entries(blocked.counts) as [HtmlBlockReason, number][])
          .filter(([, count]) => count > 0)
          .map(([reason, count]) => (
            <li key={reason} className="ky-num">
              <span>{BLOCK_REASON_LABELS[reason]} {count} 次。</span>
              <span className="note">{BLOCK_REASON_ADVICE[reason]}</span>
            </li>
          ))}
      </ul>
      {blocked.recent.length > 0 ? (
        <details className="html-stand-blocked-details">
          <summary>查看最近拦截明细</summary>
          <ul>
            {blocked.recent.slice(0, 12).map((event, idx) => (
              <li key={`${event.at}:${event.reason}:${idx}`}>
                <span>{BLOCK_REASON_LABELS[event.reason]}</span>
                <code className="data-dir-path">{event.target}</code>
              </li>
            ))}
          </ul>
        </details>
      ) : null}
    </div>
  );
}

export function StandReader({
  stand,
  entry,
  fullscreen,
  onFullscreen,
}: {
  stand: Stand;
  entry: HtmlStandEntry;
  fullscreen: boolean;
  onFullscreen: (next: boolean) => void;
}) {
  const { file, blocked } = stand;
  const [groupDraft, setGroupDraft] = useState("");
  const [move, setMove] = useState<{ entryId: string; oldPath: string; newPath: string } | null>(null);
  const sandbox = entry.allowForms
    ? "allow-scripts allow-same-origin allow-downloads allow-forms"
    : "allow-scripts allow-same-origin allow-downloads";

  useEffect(() => {
    setGroupDraft(entry.group);
    setMove((current) => (current?.entryId === entry.id ? current : null));
  }, [entry.id, entry.group]);

  async function startMove(): Promise<void> {
    const newPath = await stand.pickNewPath();
    if (newPath !== null) {
      setMove({ entryId: entry.id, oldPath: entry.path, newPath });
    }
  }

  async function confirmMove(newPath: string): Promise<void> {
    if (await stand.relocate(newPath)) {
      setMove(null);
    }
  }

  async function remove(): Promise<void> {
    if (await stand.remove()) {
      onFullscreen(false);
    }
  }

  return (
    <>
      <div className="html-stand-toolbar">
        <div className="html-stand-toolbar-info">
          <strong className="html-stand-reader-title">{entry.title}</strong>
          <span className="badge" data-html-auth-badge>{authBadgeLabel(entry)}</span>
          {file ? <span className="note">{file}</span> : null}
        </div>
        <div className="html-stand-toolbar-controls">
          <label className="html-stand-group-field">
            <span className="sr-only">分组</span>
            <input
              type="text"
              aria-label="分组名称"
              placeholder="分组"
              value={groupDraft}
              onChange={(event) => setGroupDraft(event.currentTarget.value)}
            />
          </label>
          <button
            type="button"
            className="ghost"
            onClick={() => void stand.update({ group: groupDraft })}
          >
            保存分组
          </button>
          <button
            type="button"
            className="ghost"
            aria-pressed={entry.favorite}
            onClick={() => void stand.update({ favorite: !entry.favorite })}
          >
            {entry.favorite ? "取消收藏" : "收藏"}
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => void stand.reopen()}
          >
            刷新
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => void startMove()}
          >
            重定位
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => void stand.reveal()}
          >
            在文件管理器中定位
          </button>
          <button
            type="button"
            className="ghost"
            aria-pressed={fullscreen}
            onClick={() => onFullscreen(!fullscreen)}
          >
            {fullscreen ? "退出全屏" : "全屏"}
          </button>
          <button
            type="button"
            className="ghost"
            onClick={() => void remove()}
          >
            移除登记
          </button>
        </div>
      </div>

      {entry.legacyAuthPending ? <LegacyBanner stand={stand} /> : null}
      <AuthorizationBar stand={stand} entry={entry} />

      {move?.entryId === entry.id ? (
        <div className="html-stand-relocate-confirm" data-html-relocate-confirm role="status">
          <p>重定位会保留当前条目标识、标题、分组和收藏，并重置单文件附加授权。请确认新路径内容可信。</p>
          <p className="note data-dir-path">原路径 {move.oldPath}</p>
          <p className="note data-dir-path">新路径 {move.newPath}</p>
          <div className="html-stand-banner-actions">
            <button type="button" className="ghost" onClick={() => void confirmMove(move.newPath)}>
              确认重定位
            </button>
            <button type="button" className="ghost" onClick={() => setMove(null)}>
              取消
            </button>
          </div>
        </div>
      ) : null}

      {blocked && blocked.total > 0 ? <BlockedBanner blocked={blocked} onRefresh={() => void stand.refreshBlocked()} /> : null}

      {entry.missing ? (
        <div className="html-stand-empty html-stand-missing">
          <p className="note">源文件或目录已不存在：{entry.path}</p>
          <button type="button" className="ghost hit" onClick={() => void startMove()}>
            重定位
          </button>
        </div>
      ) : file === null ? (
        <div className="html-stand-empty">
          <p className="note">这个目录里还没有找到 .html 文件。</p>
        </div>
      ) : (
        <iframe
          key={`${entry.id}:${file}:${stand.frameVersion}:${sandbox}`}
          className="html-stand-frame"
          title={entry.title}
          src={iframeUrlFor(entry.id, file)}
          sandbox={sandbox}
          onLoad={() => stand.frameLoaded(entry.id)}
        />
      )}
    </>
  );
}
