import { randomUUID } from "node:crypto";

import type { ActionResult, ActionRunner, ToolCall } from "../agent/models.js";
import { wrapScreen } from "../agent/prompt.js";
import { HelperError } from "../helper/models.js";
import type { HelperProcess } from "../helper/process.js";
import type { PermissionMode, RunPermissions } from "../policy/models.js";
import type { AskUser } from "../runner/models.js";
import { HelperRunner } from "../runner/runner.js";
import { discoverDesktop } from "./inventory.js";
import type { DesktopProgress, DesktopWindow, FocusHint } from "./models.js";
import { TargetChangedError, validateApplication, validateTarget } from "./targets.js";
import { DESKTOP_TOOLS, parseDesktopAction } from "./tools.js";

type Options = {
  helper: HelperProcess;
  focus: FocusHint | null;
  ask: AskUser;
  mode: PermissionMode;
  onProgress?: (progress: DesktopProgress) => void;
};

type Selection = { target: DesktopWindow; runner: HelperRunner; generation: number };

/** One run's inventory references, selected window, and per-app allowance state. */
export class DesktopRunner implements ActionRunner {
  readonly tools = DESKTOP_TOOLS;
  private candidates = new Map<string, DesktopWindow>();
  private active: Selection | null = null;
  private generation = 0;
  private replyGeneration = 0;
  private readonly permissions: RunPermissions = { allowChanges: new Set() };

  constructor(private readonly options: Options) {}

  get target(): DesktopWindow | null {
    const active = this.active;
    return active
      ? { ...active.target, title: active.runner.windowTitle ?? active.target.title }
      : null;
  }

  async initialContext(signal: AbortSignal): Promise<string> {
    return (await this.desktop(signal)).text;
  }

  beginReply(): void {
    this.replyGeneration = this.generation;
    this.active?.runner.beginReply();
  }

  async run(call: ToolCall, signal: AbortSignal): Promise<ActionResult> {
    signal.throwIfAborted();
    try {
      if (call.name === "desktop" || call.name === "select_window") {
        const parsed = parseDesktopAction(call);
        if (!parsed.ok) return refused(parsed.message);
        return parsed.value.tool === "desktop"
          ? await this.desktop(signal)
          : await this.select(parsed.value.ref, signal);
      }
      const active = this.active;
      if (!active)
        return refused("Select a window from the desktop inventory before reading or acting.");
      if (this.replyGeneration !== active.generation) {
        return refused("The target changed in this reply. Observe its new contents before acting.");
      }
      await validateApplication(this.options.helper, active.target, signal);
      const result = await active.runner.run(call, signal);
      if (result.kind !== "sent" && result.kind !== "observed") return result;
      return { ...result, scope: windowScope(active.target) };
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof TargetChangedError) return refused(error.message);
      if (error instanceof HelperError && error.failure.source === "helper") {
        return refused(
          `The helper could not access that target (${error.failure.kind}). Do not bypass an access refusal.`,
        );
      }
      throw error;
    }
  }

  private async desktop(signal: AbortSignal): Promise<ActionResult> {
    this.candidates.clear();
    this.progress("discovering", "Finding application windows");
    const inventory = await discoverDesktop(this.options.helper, signal);
    const windows = inventory.windows.map((target) => {
      const ref = randomUUID();
      this.candidates.set(ref, target);
      return {
        ref,
        app: target.app,
        title: target.title,
        appFrontmost: target.frontmost,
        wasFocusedAtInput: sameWindow(target, this.options.focus),
        selected: sameWindow(target, this.target),
      };
    });
    return {
      kind: "context",
      text: `Desktop inventory (metadata only). Use select_window to inspect a relevant window; listing a window does not prove it is accessible. Earlier inventory references have expired.\n${wrapScreen(JSON.stringify({ windows, unavailable: inventory.unavailable }))}`,
    };
  }

  private async select(ref: string, signal: AbortSignal): Promise<ActionResult> {
    const target = this.candidates.get(ref);
    // A failed switch leaves no action target; never fall back to the preceding window.
    this.active = null;
    this.generation++;
    if (!target) {
      this.progress("selected", "No window selected");
      return refused("That inventory reference expired or was not listed. Call desktop again.");
    }
    this.progress("selected", `Selecting ${target.app}`);
    await validateTarget(this.options.helper, target, signal);
    const runner = new HelperRunner({
      helper: this.options.helper,
      target,
      ask: this.options.ask,
      mode: this.options.mode,
      permissions: this.permissions,
      referencePrefix: `w${String(this.generation)}_`,
      onProgress: (progress) => {
        this.progress(progress.stage, progress.label);
      },
    });
    const observation = await runner.initialContext(signal);
    signal.throwIfAborted();
    if (runner.windowTitle !== target.title) {
      throw new TargetChangedError(
        "The window changed while being selected. Refresh desktop discovery.",
      );
    }
    this.active = { target, runner, generation: this.generation };
    this.progress("selected", `Selected ${target.app}`);
    return {
      kind: "observed",
      scope: windowScope(target),
      text: `Selected the window below. Element references from all earlier selections are invalid.\n${observation}`,
    };
  }

  private progress(stage: DesktopProgress["stage"], label: string): void {
    this.options.onProgress?.({ stage, label, target: this.target });
  }
}

function windowScope(target: DesktopWindow): string {
  return JSON.stringify([target.appId ?? target.app, target.pid, target.window]);
}

function sameWindow(left: FocusHint, right: FocusHint | null): boolean {
  return (
    right !== null &&
    left.pid === right.pid &&
    left.window === right.window &&
    left.app === right.app &&
    left.title === right.title
  );
}

function refused(message: string): ActionResult {
  return { kind: "refused", text: `refused: ${message} Nothing was sent.` };
}
