// 对单个页面做的、可以撤销的操作。失败时把原因写进 problem。
import type { LivePage } from "@workbench/domain";
import { useState } from "react";
import { duplicatePage, loadPage, trashPage } from "../api/pages";
import { restorePage } from "../api/trash";
import { afterSaved, flushEditors } from "./editor-save";
import { usePages } from "./page-store";
import { CYCLE, siblingAfter } from "./page-tree";

export type PageActions = ReturnType<typeof usePageActions>;

export function usePageActions() {
  const store = usePages();
  const [problem, setProblem] = useState<string | null>(null);

  async function attempt(failure: string, run: () => Promise<void>): Promise<void> {
    setProblem(null);
    try {
      await run();
    } catch (error) {
      setProblem(error instanceof Error && error.message === CYCLE ? CYCLE : failure);
    }
  }

  async function restore(id: string): Promise<void> {
    await restorePage(id);
    await store.refresh();
  }

  /** 排到自己时，页面此刻的样子。撤销就退回到这里。模板不在页面列表里，要单独读。 */
  async function settled(id: string): Promise<LivePage> {
    const page = store.latest().byId.get(id) ?? (await loadPage(id));
    if (!page) {
      throw new Error("页面不存在");
    }
    return page;
  }

  /** 失败时抛出，由标题的保存流程处理。 */
  async function saveTitle(id: string, title: string): Promise<void> {
    await store.undoable(async () => {
      const before = await settled(id);
      await store.update(id, { title });
      return () => store.update(id, { title: before.title });
    });
  }

  return {
    problem,
    setProblem,
    saveTitle,
    rename: (page: LivePage, title: string) => attempt("没能保存标题", () => saveTitle(page.id, title)),
    changeIcon: (page: LivePage, icon: string | null) =>
      attempt("没能保存图标", () =>
        store.undoable(async () => {
          const before = await settled(page.id);
          await store.update(page.id, { icon });
          return () => store.update(page.id, { icon: before.icon });
        }),
      ),
    toggleFavorite: (page: LivePage) =>
      attempt("没能保存收藏", () =>
        store.undoable(async () => {
          const before = await settled(page.id);
          await store.setFavorite(page.id, !page.isFavorite);
          return () => store.setFavorite(page.id, before.isFavorite);
        }),
      ),
    /** 移到垃圾箱后调用 onGone，重做时也会调用。 */
    trash: (page: LivePage, onGone: () => void) =>
      attempt("没能移到垃圾箱", () =>
        afterSaved(() =>
          store.undoable(async () => {
            await store.trash(page.id);
            onGone();
            return () => restore(page.id);
          }),
        ),
      ),
    /** 放到 parentId 下面、beforeId 前面。beforeId 省略时放在最后，撤销时回到原来的位置。 */
    move: (page: LivePage, parentId: string | null, beforeId: string | null = null) =>
      attempt("没能移动页面", () =>
        store.undoable(async () => {
          const before = await settled(page.id);
          const back = siblingAfter(store.latest(), page.id);
          if ((await store.move(page.id, parentId, beforeId)) === "cycle") {
            throw new Error(CYCLE);
          }
          return async () => {
            await store.move(page.id, before.parentId, back);
          };
        }),
      ),
    duplicate: (page: LivePage) =>
      attempt("没能创建副本", async () => {
        if (!(await flushEditors())) {
          return;
        }
        const created = await duplicatePage(page.id);
        // 副本已经建好，列表没刷新成功也能撤销。
        store.pushUndo({
          undo: async () => {
            await trashPage(created.id);
            await store.refresh();
          },
          redo: () => restore(created.id),
        });
        await store.refresh();
      }),
  };
}
