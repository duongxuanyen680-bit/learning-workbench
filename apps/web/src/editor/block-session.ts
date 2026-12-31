// 当前打开的编辑器，供菜单取用。
import { redoDepth, undoDepth } from "prosemirror-history";
import type { EditorState } from "prosemirror-state";
import { createContext } from "react";

export const EditorPageContext = createContext<{ pageId: string; times: ReadonlyMap<string, string> }>({
  pageId: "",
  times: new Map(),
});

/** 编辑器自己的撤销记录管不到的操作，例如把块移到别的页面。at 是操作时编辑器的撤销步数。 */
type RemoteStep = {
  undo: () => Promise<void>;
  redo: () => Promise<void>;
  at?: number;
};

type RemoteHistory = {
  /** 轮到这里的操作时撤销它并返回 true，否则交给编辑器。 */
  undo: () => boolean;
  redo: () => boolean;
  push: (step: RemoteStep) => void;
};

type EditorSessionApi = RemoteHistory & {
  move: (blockId: string) => void;
  copied: (message: string) => void;
};

export function remoteHistory(editor: { readonly prosemirrorState: EditorState }): RemoteHistory {
  const done: RemoteStep[] = [];
  const undone: RemoteStep[] = [];
  /** 把最近一步从 from 移到 to。失败时放回去。 */
  function shift(from: RemoteStep[], to: RemoteStep[], direction: "undo" | "redo") {
    const step = from.pop();
    if (step) {
      void step[direction]().then(() => to.push(step), () => from.push(step));
    }
    return true;
  }
  return {
    undo() {
      const step = done.at(-1);
      if (!step || (step.at !== undefined && undoDepth(editor.prosemirrorState) !== step.at)) {
        return false;
      }
      return shift(done, undone, "undo");
    },
    redo() {
      const step = undone.at(-1);
      if (!step || (step.at !== undefined && redoDepth(editor.prosemirrorState) === 0)) {
        return false;
      }
      return shift(undone, done, "redo");
    },
    push(step) {
      done.push(step);
      undone.length = 0;
    },
  };
}

const sessions = new WeakMap<object, EditorSessionApi>();

export function bindEditorSession(editor: object, api: EditorSessionApi): () => void {
  sessions.set(editor, api);
  return () => {
    if (sessions.get(editor) === api) {
      sessions.delete(editor);
    }
  };
}

export function sessionOf(editor: object): EditorSessionApi | undefined {
  return sessions.get(editor);
}
