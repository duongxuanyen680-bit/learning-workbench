// 对单个页面做的、可以撤销的操作。失败时把原因写进 problem。
import type { LivePage } from "@workbench/domain";
import { useState } from "react";
import { duplicatePage, trashPage, updatePage } from "../api/pages";
import { restorePage } from "../api/trash";
import { flushEditors } from "./editor-save";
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

  /** 做完以后登记撤销。run 要能重复执行，重做时再跑一次。 */
  async function record(run: () => Promise<void>, undo: () => Promise<void>): Promise<void> {
    await run();
    store.pushUndo({ undo, redo: run });
  }

  async function saveIcon(id: string, icon: string | null): Promise<void> {
    await updatePage(id, { icon });
    await store.refresh();
  }

  async function restore(id: string): Promise<void> {
    await restorePage(id);
    await store.refresh();
  }

  /** 失败时抛出，由标题的保存流程处理。 */
  async function saveTitle(id: string, from: string, to: string): Promise<void> {
    await record(() => store.rename(id, to), () => store.rename(id, from));
  }

  return {
    problem,
    setProblem,
    saveTitle,
    rename: (page: LivePage, title: string) => attempt("没能保存标题", () => saveTitle(page.id, page.title, title)),
    changeIcon: (page: LivePage, icon: string | null) =>
      attempt("没能保存图标", () => record(() => saveIcon(page.id, icon), () => saveIcon(page.id, page.icon))),
    toggleFavorite: (page: LivePage) => attempt("没能保存收藏", () => store.setFavorite(page.id, !page.isFavorite)),
    /** 移到垃圾箱后调用 onGone，重做时也会调用。 */
    trash: (page: LivePage, onGone: () => void) =>
      attempt("没能移到垃圾箱", () =>
        store.undoable(
          async () => {
            await store.trash(page.id);
            onGone();
          },
          () => restore(page.id),
        ),
      ),
    /** 放到 parentId 下面、beforeId 前面。beforeId 省略时放在最后，撤销时回到原来的位置。 */
    move(page: LivePage, parentId: string | null, beforeId: string | null = null): Promise<void> {
      const back = siblingAfter(store.index, page.id);
      return attempt("没能移动页面", () =>
        store.undoable(
          async () => {
            if ((await store.move(page.id, parentId, beforeId)) === "cycle") {
              throw new Error(CYCLE);
            }
          },
          async () => {
            await store.move(page.id, page.parentId, back);
          },
        ),
      );
    },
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
