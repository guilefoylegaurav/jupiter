import { Component, type ReactNode } from "react";

import type { KestrelBridge } from "../ui/models.js";

/** A broken React tree must not leave an invisible agent acting on the desktop. */
export class RendererBoundary extends Component<
  { bridge: KestrelBridge; children: ReactNode },
  { failed: boolean }
> {
  override state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  override componentDidCatch(): void {
    closeAfterRendererFailure(this.props.bridge);
  }

  override render(): ReactNode {
    if (!this.state.failed) return this.props.children;
    return (
      <div className="bridge-notice" role="alert">
        <strong>Kestrel’s interface could not continue.</strong>
        <p>Stopping and closing Kestrel. Check the app for any input already delivered.</p>
      </div>
    );
  }
}

export function closeAfterRendererFailure(bridge: KestrelBridge): void {
  void bridge.command({ type: "quit" }).catch(() => {
    console.error("Could not request shutdown after a renderer failure. Quit Kestrel manually.");
  });
}
