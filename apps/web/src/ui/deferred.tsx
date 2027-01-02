import { useEffect, useState, type ComponentType, type ReactNode } from "react";

type Deferred<P> = ((props: P) => ReactNode) & { prepare(): void };

/**
 * 第一次显示时才读代码的组件，也可以用 prepare 提前读。
 * 不用 React.lazy：它显示过占位内容后，要满 300 毫秒才肯换成正文。
 */
export function deferred<P extends object>(load: () => Promise<ComponentType<P>>): Deferred<P> {
  let View: ComponentType<P> | null = null;
  let reading: Promise<void> | null = null;

  function read(): Promise<void> {
    reading ??= load().then(
      (loaded) => {
        View = loaded;
      },
      (error: unknown) => {
        reading = null;
        throw error;
      },
    );
    return reading;
  }

  function Deferred(props: P) {
    const [failure, setFailure] = useState<unknown>(null);
    const [, show] = useState(View !== null);
    useEffect(() => {
      let alive = true;
      // 代码可能在首次渲染之后、这里之前就读完了，所以不看 View，总是等一次。
      read().then(
        () => alive && show(true),
        (error: unknown) => alive && setFailure(error ?? new Error("load")),
      );
      return () => {
        alive = false;
      };
    }, []);
    if (failure !== null) {
      throw failure;
    }
    return View === null ? <p role="status" className="loading">正在读取</p> : <View {...props} />;
  }

  // 提前读失败不用报，真正打开时会再读一次。
  Deferred.prepare = () => void read().catch(() => undefined);
  return Deferred;
}
