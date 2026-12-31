import { KeyboardSensor, type DragEndEvent, type KeyboardSensorProps } from "@dnd-kit/core";

/** 方向键之后马上按空格时，event.over 还是上一格，碰撞结果已经是眼前这一格。 */
export function dropId(event: DragEndEvent): string {
  return String(event.collisions?.[0]?.id ?? event.over?.id ?? event.active.id);
}

// dnd-kit 把 keydown 挂在定时器上，好让这次空格不要立刻放下。定时器触发前的键要先记下。
type KeySensor = {
  props: {
    event: Event;
    options?: { keyboardCodes?: { end?: readonly string[]; cancel?: readonly string[] } };
  };
  handleEnd: (event: Event) => void;
  handleCancel: (event: Event) => void;
  handleKeyDown: (event: KeyboardEvent) => void;
  listeners: {
    target: Document;
    add: (name: string, handler: (event: KeyboardEvent) => void, options?: boolean | AddEventListenerOptions) => void;
  };
};

const ARROWS = ["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"];

export class PromptKeyboardSensor extends KeyboardSensor {
  // 平滑滚动要几百毫秒才到位，这期间按空格会放回原处，再按方向键会少走一格。
  constructor(props: KeyboardSensorProps) {
    super({ ...props, options: { ...props.options, scrollBehavior: "instant" } });
  }
}

(PromptKeyboardSensor.prototype as unknown as { attach: () => void }).attach = function attach(this: KeyboardSensor) {
  const self = this as unknown as KeySensor;
  const target = self.listeners.target;
  const start = self.props.event;
  const codes = self.props.options?.keyboardCodes;
  const consumed = new Set([...(codes?.end ?? []), ...(codes?.cancel ?? []), ...ARROWS]);
  const pending: KeyboardEvent[] = [];
  let closed = false;
  const buffer = (event: Event) => {
    if (event === start || !(event instanceof KeyboardEvent)) {
      return;
    }
    if (consumed.has(event.code)) {
      event.preventDefault();
    }
    pending.push(event);
  };
  const finish = () => {
    closed = true;
    target.removeEventListener("keydown", buffer);
  };
  const end = self.handleEnd.bind(self);
  const cancel = self.handleCancel.bind(self);
  self.handleEnd = (event) => {
    finish();
    end(event);
  };
  self.handleCancel = (event) => {
    finish();
    cancel(event);
  };
  const add = self.listeners.add.bind(self.listeners);
  self.listeners.add = (name, handler, options) => {
    if (closed && name === "keydown") {
      return;
    }
    add(name, handler, options);
    if (name !== "keydown") {
      return;
    }
    target.removeEventListener("keydown", buffer);
    for (const queued of pending) {
      if (closed) {
        return;
      }
      self.handleKeyDown(queued);
    }
  };
  target.addEventListener("keydown", buffer);
  (KeyboardSensor.prototype as unknown as { attach: (this: KeyboardSensor) => void }).attach.call(this);
};
