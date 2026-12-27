import { randomUUID } from "node:crypto";

import type { ActionResult, ActionRunner, ToolCall } from "../agent/models.js";
import { wrapScreen } from "../agent/prompt.js";
import { HelperError } from "../helper/models.js";
import type { HelperProcess } from "../helper/process.js";
import type { PermissionMode, RunPermissions } from "../policy/models.js";
import type { AskUser } from "../runner/models.js";
import { pause } from "../runner/pause.js";
import { finishRun, newRunState } from "../runner/run-state.js";
import { HelperRunner } from "../runner/runner.js";
import type { TraceSink } from "../trace/models.js";
import type { Activity } from "../ui/models.js";
import { discoverDesktop } from "./inventory.js";
import type { DesktopProgress, DesktopWindow, FocusHint, Inventory } from "./models.js";
import { openApp, type OpenedApp } from "./opener.js";
import { windowInFront } from "./raise.js";
import { WindowStage } from "./stage.js";
import { TargetChangedError, validateApplication, validateTarget } from "./targets.js";
import { DESKTOP_TOOLS, isDesktopTool, parseDesktopAction } from "./tools.js";

/** How long an opened app gets to show a window, and how often the helper is asked. */
const OPEN_WINDOW_TIMEOUT_MS = 10_000;
const OPEN_POLL_MS = 250;

type Options = {
  helper: HelperProcess;
  focus: FocusHint | null;
  ask: AskUser;
  mode: PermissionMode;
  onProgress?: (progress: DesktopProgress) => void;
  trace?: TraceSink;
  isPaused?: () => boolean;
};

type Selection = {
  target: DesktopWindow;
  runner: HelperRunner;
  generation: number;
  /** Brought to the front when selected; again after a refresh that finds it no longer in front. */
  raised: boolean;
};

/**
 * Tools that bring a window forward again once a refresh has found the user may have left it. So
 * does listing menus: apps in the background report most of their menu items as disabled.
 */
const FRONT_TOOLS = new Set([
  "click",
  "double_click",
  "right_click",
  "type",
  "key",
  "scroll",
  "show",
  "menus",
  "menu",
  "set_value",
  "select_text",
  "paste",
  "select",
  "focus",
  "hover",
  "click_at",
  "scroll_at",
  "drag",
  "timeline",
  "see",
  "script",
  "record",
]);

/** One run's inventory references, selected window, and per-app allowance state. */
export class DesktopRunner implements ActionRunner {
  readonly tools = DESKTOP_TOOLS;
  private candidates = new Map<string, DesktopWindow>();
  private active: Selection | null = null;
  private generation = 0;
  private replyGeneration = 0;
  private readonly permissions: RunPermissions = { allowChanges: new Set() };
  /** Shared by every window of the run, and put back by `finish`. */
  private readonly state = newRunState();
  private readonly stage: WindowStage;

  constructor(private readonly options: Options) {
    this.stage = new WindowStage(options.trace);
  }

  get target(): DesktopWindow | null {
    const active = this.active;
    return active
      ? { ...active.target, title: active.runner.windowTitle ?? active.target.title }
      : null;
  }

  /**
   * The inventory, plus the window that was in front when the user asked, already selected and
   * read, so the first reply can act in it without spending a turn on `select_window`.
   */
  async initialContext(signal: AbortSignal): Promise<string> {
    const unavailable = await this.discover(signal);
    const front = this.focusedRef();
    const selected = front === null ? null : await this.trySelect(front, signal);
    // Rendered after the selection, so the inventory marks it, with the same references.
    const inventory = this.inventoryText(unavailable);
    if (selected === null) return inventory;
    return `${inventory}\n\nKestrel selected the window that was in front when the user asked. If the task needs another window, select it instead.\n${selected}`;
  }

  /**
   * The user may have switched apps or closed the window, so it is checked, and raised again
   * before the next input unless it is still in front.
   */
  async refresh(signal: AbortSignal): Promise<string> {
    const active = this.active;
    if (!active) return "No window is selected.";
    active.raised = false;
    try {
      const app = await validateApplication(this.options.helper, active.target, signal);
      active.raised = app.frontmost && (await this.isFrontWindow(active.target, signal));
      if (active.raised) this.stage.inFront(active.target);
      return await active.runner.refresh(signal);
    } catch (error) {
      signal.throwIfAborted();
      const gone =
        error instanceof TargetChangedError ||
        (error instanceof HelperError && error.failure.source === "helper");
      if (!gone) throw error;
      this.active = null;
      return "The window you were using is no longer available. Call desktop to find a window.";
    }
  }

  beginReply(): void {
    this.replyGeneration = this.generation;
    this.active?.runner.beginReply();
  }

  async run(call: ToolCall, signal: AbortSignal): Promise<ActionResult> {
    signal.throwIfAborted();
    try {
      if (isDesktopTool(call.name)) {
        const parsed = parseDesktopAction(call);
        if (!parsed.ok) return refused(parsed.message);
        const action = parsed.value;
        if (action.tool === "desktop") return await this.desktop(signal);
        if (action.tool === "select_window") return await this.select(action.ref, signal);
        return await this.open(action.name, signal);
      }
      const active = this.active;
      if (!active)
        return refused("Select a window from the desktop inventory before reading or acting.");
      if (this.replyGeneration !== active.generation) {
        return refused("The target changed in this reply. Observe its new contents before acting.");
      }
      await validateApplication(this.options.helper, active.target, signal);
      // Raising a window that was moved aside would bring it back in the user's way.
      const aside = this.state.aside.has(active.target.window);
      let note: string | null = null;
      if (FRONT_TOOLS.has(call.name) && !active.raised && !aside) {
        active.raised = true;
        note = await this.bringForward(active.target, signal);
      }
      const run = await active.runner.run(call, signal);
      // Last, because the loop names an action by the first line of its result.
      const result = note === null ? run : { ...run, text: `${run.text}\n${note}` };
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

  /** Call once however the run ended; returns what the user should know, failures included. */
  async finish(): Promise<string[]> {
    const notes = await finishRun(this.options.helper, this.state);
    return [...notes, ...this.stage.finish()];
  }

  /**
   * Whether the window is still in front on the desktop showing now: its app is active and it is
   * the app's topmost window there. No answer means not known to be in front, so it is raised.
   */
  private async isFrontWindow(target: DesktopWindow, signal: AbortSignal): Promise<boolean> {
    const front = await windowInFront(target);
    signal.throwIfAborted();
    return front.front;
  }

  /**
   * Raising a window already in front changes nothing but takes 0.5 to 1 s, and it is the usual
   * case for the window selected at the start. Any doubt in the check means raising it.
   */
  private async raiseUnlessInFront(
    target: DesktopWindow,
    signal: AbortSignal,
  ): Promise<string | null> {
    if (!(await this.isFrontWindow(target, signal))) return this.bringForward(target, signal);
    this.stage.inFront(target);
    this.options.trace?.({
      type: "window.in_front",
      data: { pid: target.pid, window: target.window },
    });
    return null;
  }

  /** Returns what the model should know about it, if anything. */
  private async bringForward(target: DesktopWindow, signal: AbortSignal): Promise<string | null> {
    this.progress("selecting", { kind: "switching", app: target.app });
    const raised = await this.stage.show(target, signal);
    // The helper delivers input differently to the app in front, so it must see the change.
    await validateApplication(this.options.helper, target, signal);
    if (raised.front) return null;
    return `Kestrel could not bring this window to the front (${raised.reason}); it works on it in the background.`;
  }

  private async desktop(signal: AbortSignal): Promise<ActionResult> {
    const unavailable = await this.discover(signal);
    return { kind: "context", text: this.inventoryText(unavailable) };
  }

  /** Replaces the candidates with fresh references; earlier ones expire. */
  private async discover(signal: AbortSignal): Promise<Inventory["unavailable"]> {
    this.candidates.clear();
    this.progress("discovering", { kind: "looking" });
    const inventory = await discoverDesktop(this.options.helper, signal);
    for (const target of inventory.windows) this.candidates.set(randomUUID(), target);
    return inventory.unavailable;
  }

  /** The current candidates as the model sees them, marking the selection as it is now. */
  private inventoryText(unavailable: Inventory["unavailable"]): string {
    const windows = [...this.candidates].map(([ref, target]) => ({
      ref,
      app: target.app,
      title: target.title,
      appFrontmost: target.frontmost,
      minimized: target.minimized,
      wasFocusedAtInput: sameWindow(target, this.options.focus),
      selected: sameWindow(target, this.target),
    }));
    return `Desktop inventory (metadata only). Use select_window to inspect a relevant window; listing a window does not prove it is accessible. Earlier inventory references have expired.\n${wrapScreen(JSON.stringify({ windows, unavailable }), "desktop")}`;
  }

  private async select(ref: string, signal: AbortSignal): Promise<ActionResult> {
    const target = this.candidates.get(ref);
    // A failed switch leaves no action target; never fall back to the preceding window.
    this.active = null;
    this.generation++;
    if (!target) {
      return refused("That inventory reference expired or was not listed. Call desktop again.");
    }
    if (target.minimized) {
      return refused("That window is minimized; use open_app to bring the app back, then refresh.");
    }
    this.progress("selecting", { kind: "switching", app: target.app });
    await validateTarget(this.options.helper, target, signal);
    // Raised before the read, so the window text shows the layout that input will meet. A window
    // moved aside stays out of the user's way.
    const aside = this.state.aside.has(target.window);
    const note = aside ? null : await this.raiseUnlessInFront(target, signal);
    const runner = new HelperRunner({
      helper: this.options.helper,
      target,
      ask: this.options.ask,
      mode: this.options.mode,
      permissions: this.permissions,
      run: this.state,
      referencePrefix: `w${String(this.generation)}_`,
      ...(this.options.trace ? { trace: this.options.trace } : {}),
      ...(this.options.isPaused ? { isPaused: this.options.isPaused } : {}),
      onProgress: (progress) => {
        this.progress(progress.stage, progress.activity);
      },
    });
    const observation = await runner.initialContext(signal);
    signal.throwIfAborted();
    if (runner.windowTitle !== target.title) {
      throw new TargetChangedError(
        "The window changed while being selected. Refresh desktop discovery.",
      );
    }
    this.active = { target, runner, generation: this.generation, raised: !aside };
    this.options.trace?.({
      type: "window.selected",
      data: { pid: target.pid, window: target.window, generation: this.generation },
      content: { app: target.app, title: target.title },
    });
    return {
      kind: "observed",
      scope: windowScope(target),
      text: `Selected the window below. Element references from all earlier selections are invalid.\n${observation}${note === null ? "" : `\n${note}`}`,
    };
  }

  /**
   * Selects the app's window when it shows just one; otherwise the selection is left alone, bound
   * to a window whose identity is validated before every input. The loop ends the reply after any
   * non-sent result, so nothing planned before the open runs after it.
   */
  private async open(name: string, signal: AbortSignal): Promise<ActionResult> {
    const visible = [...this.candidates.values()].find(
      (window) => !window.minimized && window.app.toLowerCase() === name.toLowerCase(),
    );
    if (visible) {
      return refused(`${visible.app} already has an open window; select it from the inventory.`);
    }
    // The session treats this stage as dispatch: a Stop or crash from here on is uncertain.
    this.progress("opening", { kind: "opening", app: name });
    const result = await openApp(name, signal);
    switch (result.kind) {
      case "not_found":
        return refused(`No installed app named "${name}" was found.`);
      case "ambiguous": {
        // Bundle names are desktop metadata, wrapped like the inventory's app names.
        const names = wrapScreen(JSON.stringify(result.candidates.map((app) => app.name)));
        return refused(
          `"${name}" matches several installed apps. Call open_app with an exact name from this list, or ask the user.\n${names}\n`,
        );
      }
      case "failed":
        return refused(`Could not open ${name}: ${result.reason}.`);
      case "uncertain":
        return {
          kind: "context",
          launch: "uncertain",
          text: `macOS may or may not have opened ${name} (${result.reason}). Do not open it again; call desktop to check.`,
        };
      case "opened":
        return await this.afterOpen(result.app, signal);
    }
  }

  /** The open was delivered; failing to see its window afterwards must not read as "nothing sent". */
  private async afterOpen(app: OpenedApp, signal: AbortSignal): Promise<ActionResult> {
    const uncertain = `Asked macOS to open ${app.name}; no window appeared within ${String(OPEN_WINDOW_TIMEOUT_MS / 1000)} s. Do not open it again; call desktop to check.`;
    const opened = app.wasRunning
      ? `Brought ${app.name} (already running) forward (window appeared).`
      : `Opened ${app.name} (window appeared).`;
    try {
      if (!(await waitForWindow(this.options.helper, app.pid, signal))) {
        return { kind: "context", launch: "delivered", text: uncertain };
      }
      const inventory = await this.desktop(signal);
      const selected = await this.selectOnly(app.pid, signal);
      if (selected !== null) {
        return {
          kind: "context",
          launch: "delivered",
          text: `${opened} ${selected}\nCall desktop if you need another window.`,
        };
      }
      return {
        kind: "context",
        launch: "delivered",
        text: `${opened} Select its window before acting.\n${inventory.text}`,
      };
    } catch (error) {
      signal.throwIfAborted();
      if (!(error instanceof HelperError) || error.failure.source !== "helper") throw error;
      return {
        kind: "context",
        launch: "delivered",
        text: `${opened} The desktop inventory could not be refreshed (${error.failure.kind}); call desktop.`,
      };
    }
  }

  /** Null when the app shows several windows, or its window is still changing as it starts. */
  private async selectOnly(pid: number, signal: AbortSignal): Promise<string | null> {
    const refs = [...this.candidates].filter(
      ([, window]) => window.pid === pid && !window.minimized,
    );
    const only = refs.length === 1 ? refs[0] : undefined;
    return only ? await this.trySelect(only[0], signal) : null;
  }

  /** The inventory reference of the window in front at input, if it is listed and selectable. */
  private focusedRef(): string | null {
    const focus = this.options.focus;
    if (focus === null) return null;
    for (const [ref, window] of this.candidates) {
      if (!window.minimized && sameWindow(window, focus)) return ref;
    }
    return null;
  }

  /** The selection's text, or null when the window changed or could not be read. */
  private async trySelect(ref: string, signal: AbortSignal): Promise<string | null> {
    try {
      const result = await this.select(ref, signal);
      return result.kind === "observed" ? result.text : null;
    } catch (error) {
      signal.throwIfAborted();
      const changed =
        error instanceof TargetChangedError ||
        (error instanceof HelperError && error.failure.source === "helper");
      if (!changed) throw error;
      return null;
    }
  }

  private progress(stage: DesktopProgress["stage"], activity: Activity): void {
    this.options.onProgress?.({ stage, activity, target: this.target });
  }
}

/** Polls window metadata only. True once the app shows a non-minimized window. */
async function waitForWindow(
  helper: HelperProcess,
  pid: number,
  signal: AbortSignal,
): Promise<boolean> {
  const deadline = performance.now() + OPEN_WINDOW_TIMEOUT_MS;
  for (;;) {
    signal.throwIfAborted();
    try {
      if ((await helper.windows(pid)).some((window) => !window.minimized)) return true;
    } catch (error) {
      // A just-launched app may not answer accessibility queries yet; keep waiting until the deadline.
      if (!(error instanceof HelperError) || error.failure.source !== "helper") throw error;
    }
    signal.throwIfAborted();
    if (performance.now() >= deadline) return false;
    await pause(OPEN_POLL_MS, signal);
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
