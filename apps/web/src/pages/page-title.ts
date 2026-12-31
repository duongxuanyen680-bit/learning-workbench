// 正在编辑的页面标题：每次输入先存本机草稿，离开输入框或切页时写到服务器，下次打开时找回没写成的草稿。
import type { LivePage } from "@workbench/domain";
import { useEffect, useRef, useState } from "react";
import { draftPrefix, readDrafts, registerEditor, removeDraft, writeDraft, type Draft } from "./editor-save";

export type PageTitle = {
  /** 输入框里的文字。 */
  text: string;
  dirty: boolean;
  failed: boolean;
  /** 本机草稿已经写好，可以放心离开。 */
  kept: boolean;
  /** 上次没写成的标题。 */
  recovery: Draft<string> | null;
  edit(next: string): void;
  save(): Promise<boolean>;
  /** 把找回的标题填进输入框并保存。 */
  restore(): void;
  discardRecovery(): Promise<void>;
  /** 放弃这次修改，只留本机草稿。正在保存时不行，返回 false。 */
  setAside(): boolean;
};

/** id 在组件存活期间不能变。页面还没读到时 page 是 null。 */
export function usePageTitle(
  id: string,
  page: LivePage | null,
  rename: (page: LivePage, from: string, to: string) => Promise<void>,
): PageTitle {
  const [text, setText] = useState(page?.title ?? "");
  const [dirty, setDirty] = useState(false);
  const [failed, setFailed] = useState(false);
  const [kept, setKept] = useState(false);
  const [recovery, setRecovery] = useState<Draft<string> | null>(null);
  // 保存可能跨过几次重画，要用最新的页面和最新的 rename。
  const latest = useRef({ page, rename });
  latest.current = { page, rename };
  const pending = useRef<string | null>(null);
  const writing = useRef<Promise<boolean> | null>(null);
  // 每次输入加一，用来判断等待期间有没有又改过。
  const revision = useRef(0);
  const prefix = useRef("");
  const draftKey = useRef("");

  useEffect(() => {
    if (pending.current === null) {
      setText(page?.title ?? "");
      setFailed(false);
    }
  }, [page?.id, page?.title]);

  useEffect(() => {
    let alive = true;
    void (async () => {
      const found = await draftPrefix(id, "title");
      if (!alive) return;
      prefix.current = found;
      draftKey.current = found + crypto.randomUUID();
      if (pending.current !== null) keepDraft(pending.current);
      const drafts = await readDrafts<string>(found);
      if (!alive) return;
      for (const draft of drafts) {
        if (draft.key === draftKey.current) continue;
        if (draft.value !== latest.current.page?.title) {
          setRecovery(draft);
          break;
        }
        void removeDraft(draft.key, draft).catch(() => undefined);
      }
    })().catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [id]);

  useEffect(() => registerEditor({ pending: () => pending.current !== null, flush: save }), []);

  function keepDraft(value: string) {
    if (!draftKey.current) return;
    const written = revision.current;
    setKept(false);
    void writeDraft({
      key: draftKey.current,
      schema: 1,
      revision: written,
      persistedAt: Date.now(),
      base: latest.current.page?.title ?? "",
      value,
    }).then(
      () => {
        if (written === revision.current) setKept(true);
      },
      () => undefined,
    );
  }

  function edit(next: string) {
    revision.current += 1;
    pending.current = next;
    setText(next);
    setDirty(true);
    keepDraft(next);
  }

  function save(): Promise<boolean> {
    if (writing.current) return writing.current;
    if (pending.current === null) return Promise.resolve(true);
    writing.current = write().finally(() => {
      writing.current = null;
    });
    return writing.current;
  }

  async function write(): Promise<boolean> {
    const target = latest.current.page;
    if (!target) return false;
    let stored = target.title;
    while (pending.current !== null) {
      const next = pending.current;
      const written = revision.current;
      try {
        if (next !== stored) {
          await latest.current.rename(target, stored, next);
          stored = next;
        }
        if (written !== revision.current) continue;
        if (draftKey.current) await removeDraft(draftKey.current).catch(() => undefined);
        if (written !== revision.current) continue;
        settle();
      } catch {
        setFailed(true);
        return false;
      }
    }
    return true;
  }

  function settle() {
    pending.current = null;
    setDirty(false);
    setFailed(false);
  }

  function restore() {
    if (!recovery) return;
    draftKey.current = recovery.key;
    edit(recovery.value);
    setRecovery(null);
    void save();
  }

  async function discardRecovery() {
    if (!recovery) return;
    await removeDraft(recovery.key, recovery);
    setRecovery(null);
  }

  function setAside(): boolean {
    if (writing.current) return false;
    settle();
    setText(latest.current.page?.title ?? "");
    // 换一个键，之后的输入不会盖掉留下的草稿。
    draftKey.current = prefix.current + crypto.randomUUID();
    return true;
  }

  return { text, dirty, failed, kept, recovery, edit, save, restore, discardRecovery, setAside };
}
