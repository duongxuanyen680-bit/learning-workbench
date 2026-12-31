import { Component, type ReactNode } from "react";

/** 里面的内容出错时只坏这一块，其余照常能用。 */
export class ErrorBoundary extends Component<{ children: ReactNode; label?: string }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  render() {
    if (this.state.failed) {
      return <p role="alert">{this.props.label ?? "这一页出错了"}</p>;
    }
    return this.props.children;
  }
}
