/**
 * 连续改同一个值，例如快速点几次开关。界面马上显示新值，请求一个接一个发，轮到时只发最后那次。
 * 没写成就显示服务器最后认可的值，并让发出那次请求的调用失败；失败时已有更新的改动在等，就不报错，接着发新的。
 */
export function latestWriter<T>(stored: T, save: (value: T) => Promise<T>, show: (value: T) => void): (value: T) => Promise<void> {
  let acknowledged = stored;
  let wanted = stored;
  let queue: Promise<void> = Promise.resolve();

  function settle() {
    wanted = acknowledged;
    show(acknowledged);
  }

  return (value) => {
    wanted = value;
    show(value);
    const run = queue.then(async () => {
      const sent = wanted;
      if (sent === acknowledged) {
        return;
      }
      try {
        acknowledged = await save(sent);
      } catch (error) {
        if (wanted !== sent) {
          return;
        }
        settle();
        throw error;
      }
      if (wanted === sent) {
        settle();
      }
    });
    queue = run.catch(() => undefined);
    return run;
  };
}
