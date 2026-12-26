/** Which windows Kestrel has shown the user this run, and which it has to take out of full screen. */
import type { TraceSink } from "../trace/models.js";
import type { DesktopWindow } from "./models.js";
import { leaveFullScreen, raiseWindow, type Raised } from "./raise.js";

/** Bringing a window forward sends no input, so it can be tried again. */
const ATTEMPTS = 2;
const RETRYABLE = new Set(["not_active", "not_on_screen"]);

type Shown = { app: string; pid: number; filledByKestrel: boolean };

export class WindowStage {
  /** By window ID. A window is put in full screen once; the user may take it out again. */
  private readonly shown = new Map<number, Shown>();
  /** Apps that would not come forward, told to the user when the run ends. */
  private readonly hidden = new Set<string>();
  private lastShown: number | null = null;

  constructor(private readonly trace: TraceSink | undefined) {}

  /** Moves to the window and gives it a desktop of its own, so nothing is stacked over it. */
  async show(target: DesktopWindow, signal: AbortSignal): Promise<Raised> {
    const { pid, window, app } = target;
    const how = this.shown.has(window) ? "front" : "fill";
    for (let attempt = 1; ; attempt++) {
      const raised = await raiseWindow(target, how);
      if (raised.front && how === "fill") {
        const { fullScreen } = raised;
        // A failed change may still arrive late. It was not in full screen before.
        const filledByKestrel = fullScreen === "entered" || fullScreen === "failed";
        this.shown.set(window, { app, pid, filledByKestrel });
      }
      this.trace?.({ type: "window.raise", data: { pid, window, how, attempt, ...raised } });
      signal.throwIfAborted();
      if (raised.front) {
        this.lastShown = window;
        this.hidden.delete(app);
        return raised;
      }
      if (attempt < ATTEMPTS && RETRYABLE.has(raised.reason)) continue;
      this.hidden.add(app);
      return raised;
    }
  }

  /** Moving a window off the user's screen needs it out of full screen first. */
  async release(window: number): Promise<void> {
    const shown = this.shown.get(window);
    if (!shown?.filledByKestrel) return;
    if (await leaveFullScreen({ pid: shown.pid, window })) shown.filledByKestrel = false;
  }

  /** Call once however the run ended. The last shown window leaves full screen last. */
  async finish(): Promise<string[]> {
    const notes = [...this.hidden].map(
      (app) =>
        `${app} could not be brought to the front, so Kestrel worked in it in the background.`,
    );
    const windows = [...this.shown.keys()].sort(
      (a, b) => Number(a === this.lastShown) - Number(b === this.lastShown),
    );
    for (const window of windows) {
      await this.release(window);
      const shown = this.shown.get(window);
      if (shown?.filledByKestrel) notes.push(`${shown.app} may still be in full screen.`);
    }
    return notes;
  }
}
