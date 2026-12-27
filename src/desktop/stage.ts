/** Brings selected windows to the front, and remembers apps that would not come forward. */
import type { TraceSink } from "../trace/models.js";
import type { DesktopWindow } from "./models.js";
import { raiseWindow, type Raised } from "./raise.js";

/** Bringing a window forward sends no input, so it can be tried again. */
const ATTEMPTS = 2;
const RETRYABLE = new Set(["not_active", "not_on_screen"]);

export class WindowStage {
  /** Apps that would not come forward, told to the user when the run ends. */
  private readonly hidden = new Set<string>();

  constructor(private readonly trace: TraceSink | undefined) {}

  /** Moves to the desktop that holds the window and raises it, at its current size. */
  async show(target: DesktopWindow, signal: AbortSignal): Promise<Raised> {
    const { pid, window, app } = target;
    for (let attempt = 1; ; attempt++) {
      const raised = await raiseWindow(target);
      this.trace?.({ type: "window.raise", data: { pid, window, attempt, ...raised } });
      signal.throwIfAborted();
      if (raised.front) {
        this.hidden.delete(app);
        return raised;
      }
      if (attempt < ATTEMPTS && RETRYABLE.has(raised.reason)) continue;
      this.hidden.add(app);
      return raised;
    }
  }

  /** The window was found in front without raising it, so its app is no longer in the background. */
  inFront(target: DesktopWindow): void {
    this.hidden.delete(target.app);
  }

  /** Call once however the run ended. */
  finish(): string[] {
    return [...this.hidden].map(
      (app) =>
        `${app} could not be brought to the front, so Jupiter worked in it in the background.`,
    );
  }
}
