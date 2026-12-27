/**
 * The action runner for one window through the helper. It owns that window's snapshots:
 * `latest` (the newest read) and `planned` (what the current reply was planned from, the
 * source of every `expect`). It assesses input, applies permissions, and never resends it.
 */

import type { ActionResult, ActionRunner, ToolCall } from "../agent/models.js";
import { wrapScreen } from "../agent/prompt.js";
import type { Parsed } from "../agent/tools.js";
import {
  HelperError,
  type ActInput,
  type ActResult,
  type WindowPicture,
  type WindowSnapshot,
} from "../helper/models.js";
import type { HelperProcess } from "../helper/process.js";
import { diffSnapshots, renderChanges } from "../observation/diff.js";
import { renderSnapshot } from "../observation/render.js";
import { assess } from "../policy/assess.js";
import { decide } from "../policy/decide.js";
import type { PermissionMode, RunPermissions } from "../policy/models.js";
import { traceAsker } from "../trace/instrument.js";
import type { TraceSink } from "../trace/models.js";
import type { Activity } from "../ui/models.js";
import { isPointAction, parseAction, type Action, type InputAction } from "./action.js";
import { bindApproval, changedParts, type BoundPart } from "./approval-binding.js";
import { approvalRequest } from "./approval.js";
import { runRecording, runScript, type DirectDeps } from "./direct.js";
import {
  clickMark,
  describeEffect,
  movesCaret,
  settlingOf,
  typedInto,
  writtenText,
} from "./effects.js";
import { prepareInput } from "./input.js";
import { pictureRegion, takePicture, waitForWindow } from "./look.js";
import { DISABLED, prepareMenu, renderMenus } from "./menus.js";
import type { AskUser, Target } from "./models.js";
import { showsNewPage, waitForPage } from "./navigation.js";
import { observeOutcome, outcomeOf } from "./outcome.js";
import { pause } from "./pause.js";
import { isPlacing, recordPlace } from "./placing.js";
import { preparePoint } from "./pointing.js";
import {
  changesText,
  dispatchActivity,
  expectText,
  receipt,
  targetKey,
  windowText,
} from "./report.js";
import { forgetHelperState, newRunState, type RunState } from "./run-state.js";
import { TargetWindow } from "./target-window.js";

export type { Approval, ApprovalRequest, AskUser, Target } from "./models.js";

/** Waits before looking again at a menu item that is disabled. */
const MENU_WAITS_MS = [150, 300];

/** What changed under an approval, for the model. */
const PART_WORDS: Record<BoundPart, string> = {
  session: "the helper session",
  page: "the page",
  target: "the control itself",
  region: "the content around the control",
  fields: "the text in a field",
  overlays: "a dialog or menu",
  selection: "the selected item or tab",
};

export type RunnerDeps = {
  helper: HelperProcess;
  target: Target;
  ask: AskUser;
  mode?: PermissionMode;
  permissions?: RunPermissions;
  /** Shared by the run's windows. Whoever creates it must call `finishRun` with it. */
  run?: RunState;
  /** Desktop selections namespace model-visible IDs; the helper still receives native IDs. */
  referencePrefix?: string;
  /** Real execution boundaries, never inferred from animation or model prose. */
  onProgress?: (progress: { stage: "reading" | "dispatch"; activity: Activity }) => void;
  trace?: TraceSink;
  /** Checked right before input is sent; once sent, an action always finishes. */
  isPaused?: () => boolean;
};

const PLACE_OPS = { aside: "lane", back: "unlane", user: "hand_over" } as const;

type Evidence = { planned: WindowSnapshot; latest: WindowSnapshot; current: WindowSnapshot };

/** Whether the user was asked, or why nothing may be sent. */
type Permission = Parsed<boolean> | { ok: false; paused: true };

export class HelperRunner implements ActionRunner {
  private latest: WindowSnapshot | null = null;
  private planned: WindowSnapshot | null = null;
  /** The window as the model last saw it, so a refusal can report only what is new. */
  private shown: WindowSnapshot | null = null;
  /** The newest picture of this window: positions the model gives refer to it. */
  private picture: WindowPicture | null = null;
  private readonly permissions: RunPermissions;
  private readonly state: RunState;
  private readonly window: TargetWindow;

  constructor(private readonly deps: RunnerDeps) {
    this.permissions = deps.permissions ?? { allowChanges: new Set() };
    this.state = deps.run ?? newRunState();
    this.window = new TargetWindow(
      deps.helper,
      deps.target,
      deps.referencePrefix ?? "",
      deps.trace,
    );
  }

  get windowTitle(): string | null {
    return this.latest?.title ?? null;
  }

  async initialContext(signal: AbortSignal): Promise<string> {
    signal.throwIfAborted();
    const snapshot = await this.readWindow();
    signal.throwIfAborted();
    this.planned = snapshot;
    this.shown = snapshot;
    return wrapScreen(renderSnapshot(snapshot), "window");
  }

  async refresh(signal: AbortSignal): Promise<string> {
    const window = await this.windowNow();
    signal.throwIfAborted();
    return window;
  }

  beginReply(): void {
    this.planned = this.latest;
  }

  async run(call: ToolCall, signal: AbortSignal): Promise<ActionResult> {
    const parsed = parseAction(call);
    if (!parsed.ok) return refused(`error: ${parsed.message}`);
    signal.throwIfAborted();
    const action = parsed.value;
    switch (action.tool) {
      case "read":
        return this.read();
      case "menus":
        return this.listMenus(action.menu);
      case "see":
        return this.see(action.id, signal);
      case "wait":
        return this.wait(action, signal);
      case "script":
        return runScript(action, this.directDeps(signal));
      case "record":
        return runRecording(action, this.directDeps(signal));
      default:
        return this.act(action, signal);
    }
  }

  /** One input: checked against a fresh read, approved if needed, sent once, then observed. */
  private async act(action: InputAction, signal: AbortSignal): Promise<ActionResult> {
    const planned = this.planned;
    if (planned === null) throw new Error("run() before initialContext()");
    const latest = this.latest ?? planned;
    const current = await this.readWindow();
    signal.throwIfAborted();
    const evidence = { planned, latest, current };
    const prepared = await this.prepare(action, evidence, signal);
    signal.throwIfAborted();
    if (!prepared.ok) {
      this.deps.trace?.({
        type: "input.refused",
        data: {
          stage: "prepare",
          focusedRoles: current.nodes
            .filter((item) => !item.dup && item.states.includes("focused"))
            .map((item) => item.role),
        },
        content: prepared.message,
      });
      return refused(
        `refused: ${prepared.message} Nothing was sent. ${this.newSinceShown(current)}`,
      );
    }
    const input = prepared.value;
    const permission = await this.authorize(action, input, current, signal);
    if (!permission.ok) {
      return "paused" in permission ? PAUSED : refused(`refused: ${permission.message}`);
    }
    // The menus can change while the user decides; the window itself was checked again above.
    if (permission.value && action.tool === "menu") {
      const again = await this.prepare(action, evidence, signal);
      signal.throwIfAborted();
      if (!again.ok) return refused(`refused: ${again.message} Nothing was sent.`);
    }
    // Moving a window aside can open another one for the agent instead (Hush's lane).
    const opensWindows = input.op === "menu" || input.op === "lane";
    const windows = opensWindows ? await this.window.siblings() : null;
    signal.throwIfAborted();
    if (this.deps.isPaused?.()) return PAUSED;
    const node = current.nodes.find((item) => item.id !== null && item.id === input.id) ?? null;
    this.deps.onProgress?.({ stage: "dispatch", activity: dispatchActivity(action, node) });
    signal.throwIfAborted();
    const result = await this.send(input, planned.session);
    const outcome = await this.interpret(action, {
      input,
      result,
      waitedForUser: permission.value,
      signal,
    });
    return windows === null ? outcome : this.withNewWindow(outcome, input, windows);
  }

  /** Sends the input and records what the run has to remember about it. */
  private async send(input: ActInput, session: string): Promise<ActResult> {
    const started = performance.now();
    const result = await this.window.send(input, session);
    if (result.kind === "rejected") return result;
    const text = writtenText(input);
    if (text !== null) this.state.typed.push(text);
    const { recording } = this.state;
    if (recording?.window === this.deps.target.window && this.latest) {
      const mark = clickMark(input, this.latest, Math.round(started - recording.started));
      if (mark) recording.marks.push(mark);
    }
    return result;
  }

  private async prepare(
    action: InputAction,
    evidence: Evidence,
    signal: AbortSignal,
  ): Promise<Parsed<ActInput>> {
    if (isPointAction(action)) return preparePoint(action, this.picture, evidence.current);
    if (action.tool === "place_window") {
      return { ok: true, value: { op: PLACE_OPS[action.where], id: null } };
    }
    if (action.tool !== "menu") return prepareInput(action, evidence);
    try {
      const look = async (): Promise<Parsed<ActInput>> =>
        prepareMenu(action.path, await this.deps.helper.menus(this.deps.target.pid), evidence);
      let prepared = await look();
      for (const wait of MENU_WAITS_MS) {
        if (prepared.ok || prepared.message !== DISABLED || signal.aborted) break;
        await pause(wait, signal);
        prepared = await look();
      }
      return prepared;
    } catch (error) {
      if (!(error instanceof HelperError)) throw error;
      return { ok: false, message: `The app's menus could not be read (${error.message}).` };
    }
  }

  /** Metadata, like the desktop inventory: it says nothing about an earlier action's outcome. */
  private async listMenus(menu: string | null): Promise<ActionResult> {
    this.deps.onProgress?.({ stage: "reading", activity: { kind: "reading-menus" } });
    try {
      const entries = await this.deps.helper.menus(this.deps.target.pid);
      // Coming to the front can move the focus, which a menu command depends on.
      const current = await this.readWindow();
      return {
        kind: "context",
        text: `Menu bar (nothing was opened):\n${wrapScreen(renderMenus(entries, menu))}\n${this.newSinceShown(current)}`,
      };
    } catch (error) {
      if (!(error instanceof HelperError)) throw error;
      return refused(`error: the menus could not be read: ${error.message}`);
    }
  }

  /** Another window opened, which this window's own changes cannot show. */
  private async withNewWindow(
    result: ActionResult,
    input: ActInput,
    before: Set<number>,
  ): Promise<ActionResult> {
    if (result.kind !== "sent" || result.delivery !== "delivered") return result;
    const now = await this.window.siblings();
    const added = [...(now ?? [])].filter((id) => !before.has(id));
    const session = this.latest?.session;
    if (added.length === 0 || session === undefined) return result;
    let note = "The app opened a new window. Your tools still act on the earlier one.";
    if (input.op === "lane") {
      // Left there, it would stay out of the user's reach after the run.
      for (const id of added) {
        this.state.aside.set(id, { pid: this.deps.target.pid, session });
      }
      note =
        "The app opened a separate window for you off the user's screen. Your tools still act on the earlier one: select the new window to work there.";
    }
    return {
      ...result,
      effect: "changed",
      opened: "a new window",
      text: `${result.text}\n${note}`,
    };
  }

  /** The window text is read first, so the model knows both as of the same moment. */
  private async see(id: string | null, signal: AbortSignal): Promise<ActionResult> {
    try {
      const current = await this.readWindow();
      signal.throwIfAborted();
      const region = id === null ? null : pictureRegion(current, id);
      if (id !== null && region === null) {
        return refused(
          `refused: ${id} is not in view, so there is nothing to take a picture of. Use show first. ${this.newSinceShown(current)}`,
        );
      }
      this.deps.onProgress?.({ stage: "reading", activity: { kind: "seeing" } });
      const taken = await takePicture(this.deps.helper, this.deps.target, region);
      const news = this.newSinceShown(current);
      if (!taken.ok) return refused(`error: ${taken.message} ${news}`);
      this.picture = taken.value.picture;
      const { result } = taken.value;
      return { ...result, text: `${result.text}\n${news}` };
    } catch (error) {
      if (!(error instanceof HelperError) || error.failure.source !== "helper") throw error;
      return refused(`error: the window could not be read: ${error.message}`);
    }
  }

  private async wait(
    action: Extract<Action, { tool: "wait" }>,
    signal: AbortSignal,
  ): Promise<ActionResult> {
    this.deps.onProgress?.({ stage: "reading", activity: { kind: "waiting" } });
    try {
      const ended = await waitForWindow(action, {
        before: this.shown ?? (await this.capture("fresh")),
        read: () => this.capture("fresh"),
        isPaused: () => this.deps.isPaused?.() ?? false,
        signal,
      });
      if (ended === "paused") {
        return { kind: "paused", text: "stopped waiting: the user paused the run." };
      }
      const wanted = action.text === null ? "a change" : JSON.stringify(action.text);
      const met = action.gone ? `${wanted} is gone.` : `${wanted} showed.`;
      const missed = `${String(action.seconds)} seconds passed without ${action.gone ? `${wanted} going away` : wanted}.`;
      return {
        kind: "observed",
        text: `${ended === "met" ? met : missed} ${this.latest ? this.newSinceShown(this.latest) : ""}`,
      };
    } catch (error) {
      if (!(error instanceof HelperError) || error.failure.source !== "helper") throw error;
      return refused(`error: the window could not be read: ${error.message}`);
    }
  }

  private directDeps(signal: AbortSignal): DirectDeps {
    return {
      helper: this.deps.helper,
      target: this.deps.target,
      windowTitle: this.windowTitle ?? "",
      mode: this.deps.mode ?? "ask",
      ask: traceAsker(this.deps.ask, this.deps.trace),
      run: this.state,
      isPaused: () => this.deps.isPaused?.() ?? false,
      onDispatch: (activity) => {
        this.deps.onProgress?.({ stage: "dispatch", activity });
      },
      restartHelper: () => this.restartHelper(),
      signal,
    };
  }

  /** Approval is tied to observed semantic contents, not just the control's label. */
  private async authorize(
    action: InputAction,
    input: ActInput,
    snapshot: WindowSnapshot,
    signal: AbortSignal,
  ): Promise<Permission> {
    const { app } = this.deps.target;
    const assessment = assess(input, snapshot, app);
    const decision = decide(assessment, {
      mode: this.deps.mode ?? "ask",
      allowChangesForRun: this.permissions.allowChanges.has(this.permissionKey),
    });
    this.deps.trace?.({
      type: "permission.assessed",
      data: {
        assessment: assessment.kind,
        decision: decision.kind,
        mode: this.deps.mode ?? "ask",
        runAllowance: this.permissions.allowChanges.has(this.permissionKey),
        ...(assessment.kind === "change" ? { effect: assessment.effect } : {}),
        id: input.id,
      },
      content: { reason: assessment.reason },
    });
    if (decision.kind === "handover") {
      return {
        ok: false,
        message: `${assessment.reason} Hand this step to the user; do not try another route. Nothing was sent.`,
      };
    }
    if (decision.kind === "allow") return { ok: true, value: false };
    const node = snapshot.nodes.find((item) => item.id === input.id) ?? null;
    const request = approvalRequest({
      action,
      input,
      node,
      snapshot,
      app,
      assessment,
      canAllowApp: decision.canAllowApp,
      typed: this.state.typed,
    });
    const binding = bindApproval(snapshot, input);
    const answer = await traceAsker(this.deps.ask, this.deps.trace)(request, signal);
    signal.throwIfAborted();
    if (answer === "steered") return { ok: false, paused: true };
    if (answer !== "yes" && answer !== "app")
      return { ok: false, message: "The user said no. Nothing was sent." };
    if (answer === "app" && !decision.canAllowApp) {
      return {
        ok: false,
        message: "This action requires explicit one-time approval. Nothing was sent.",
      };
    }
    const current = await this.readWindow();
    signal.throwIfAborted();
    const changed = changedParts(binding, current);
    if (changed.length > 0) {
      this.deps.trace?.({
        type: "input.refused",
        data: { stage: "approval_revalidation", changed: changed.map(({ part }) => part) },
        content: changed,
      });
      const what = changed.map(({ part }) => PART_WORDS[part]).join(", ");
      return {
        ok: false,
        message: `The user said yes, but ${what} changed before it could be sent, so the approval no longer applies. Nothing was sent. Check the window, then ask again if the action is still right. ${this.newSinceShown(current)}`,
      };
    }
    if (answer === "app" && decision.canAllowApp) {
      this.permissions.allowChanges.add(this.permissionKey);
    }
    return { ok: true, value: true };
  }

  private async interpret(
    action: InputAction,
    delivery: { input: ActInput; result: ActResult; waitedForUser: boolean; signal: AbortSignal },
  ): Promise<ActionResult> {
    const { input, result, waitedForUser, signal } = delivery;
    if (result.kind === "rejected") return this.rejected(result);

    const sent = { kind: "sent", target: targetKey(action), opened: null, waitedForUser } as const;
    const before = this.latest;
    const after = result.kind === "sent" ? result.after : null;
    const place =
      isPlacing(input) && before ? recordPlace(this.state, input, before, result) : null;
    if (result.kind === "uncertain") {
      const restart = result.transport ? await this.restartHelper() : "";
      const text = `${receipt(action)} may or may not have happened. Do not repeat it: call read to see the window.${restart}\n${wrapScreen(result.message)}`;
      return { ...sent, text, delivery: "uncertain", effect: "unknown" };
    }

    if (after === null || before === null) {
      const why = result.afterError ?? "no earlier read";
      const text = `${receipt(action)} (${result.performed}), but the window could not be read afterwards (${why}). Call read to see it.`;
      return { ...sent, text, delivery: "delivered", effect: "unknown" };
    }
    this.latest = after;
    if (place) {
      this.shown = after;
      const changes = diffSnapshots(before, after);
      const text = `${receipt(action)}: ${place.text} ${changesText(changes, after)}`;
      const effect = place.moved || changes.length > 0 ? "changed" : "none";
      return { ...sent, text, delivery: "delivered", effect };
    }
    const caret = movesCaret(input, before);
    const typed = typedInto(input);
    const scrolled = input.op === "scroll" ? input : null;
    let outcome = await observeOutcome({
      before,
      first: after,
      typed,
      scrolled,
      settling: settlingOf(input, before),
      caret,
      read: () => this.readAgain(),
      signal,
    });
    // Delivered input may have opened a page; this waits for it and sends nothing.
    const page = await waitForPage({
      helper: this.deps.helper,
      target: this.deps.target,
      input,
      before,
      after: outcome.after,
      signal,
      isPaused: () => this.deps.isPaused?.() ?? false,
      trace: this.deps.trace,
    });
    let pageKind = page.kind;
    if (page.readAgain && !signal.aborted && !(this.deps.isPaused?.() ?? false)) {
      const fresh = await this.readAgain();
      if (fresh) outcome = outcomeOf(before, fresh, typed, scrolled);
      // A load is confirmed only by a window, read afterwards, that shows another page: an
      // area that went missing and came back is the old page, not a loaded new one.
      if (pageKind === "loaded" && !(fresh && showsNewPage(before, fresh))) pageKind = "unsettled";
      else if (!fresh && pageKind !== "none") pageKind = "unsettled";
    } else if (pageKind === "loaded") {
      pageKind = "unsettled";
    }
    const { changes, textShown, moved } = outcome;
    this.deps.trace?.({
      type: "input.observed",
      data: { changes: changes.length, textShown, caret, moved },
      content: { changes: renderChanges(changes) },
    });
    this.shown = outcome.after;
    return describeEffect({
      action,
      input,
      result,
      before,
      outcome,
      caret,
      waitedForUser,
      page: pageKind,
    });
  }

  /** Nothing was sent. A stale target comes with a fresh read, so the model can replan at once. */
  private async rejected(result: Extract<ActResult, { kind: "rejected" }>): Promise<ActionResult> {
    if (result.reason === "wrong_session") {
      return refused(
        "refused: the helper was restarted, so IDs from earlier reads no longer work. Call read. Nothing was sent.",
      );
    }
    if (result.reason === "picture_changed" || result.reason === "guard") {
      return refused(
        `refused: ${result.message}. Positions in your last picture no longer hold: call see again.`,
      );
    }
    if (result.reason !== "changed" && result.reason !== "retired") {
      // The helper's own words can name a window or a control.
      return refused(`refused: ${result.reason}. Nothing was sent.\n${wrapScreen(result.message)}`);
    }
    const why =
      result.reason === "changed"
        ? "the item changed since you planned"
        : "the item is no longer in the window";
    const evidence =
      result.planned && result.current
        ? `\n${wrapScreen(`was: ${expectText(result.planned)}\nnow: ${expectText(result.current)}`)}`
        : "";
    return refused(`refused: ${why}. Nothing was sent.${evidence}\n${await this.windowNow()}`);
  }

  private async read(): Promise<ActionResult> {
    try {
      const snapshot = await this.readWindow();
      this.shown = snapshot;
      return { kind: "observed", text: windowText(snapshot) };
    } catch (error) {
      if (!(error instanceof HelperError)) throw error;
      return refused(`error: the window could not be read: ${error.message}`);
    }
  }

  /** What is new after a fresh read, or why there is none. */
  private async windowNow(): Promise<string> {
    try {
      return this.newSinceShown(await this.readWindow());
    } catch (error) {
      if (!(error instanceof HelperError)) throw error;
      return `The window could not be read: ${error.message}`;
    }
  }

  /** After a refusal the model already has the window; repeating it all only fills its context. */
  private newSinceShown(current: WindowSnapshot): string {
    const shown = this.shown;
    this.shown = current;
    if (shown === null || shown.session !== current.session) return windowText(current);
    const changes = diffSnapshots(shown, current);
    if (changes.length === 0) return "The window is as you last saw it.";
    return changesText(changes, current);
  }

  private async readWindow(): Promise<WindowSnapshot> {
    this.deps.onProgress?.({ stage: "reading", activity: { kind: "reading" } });
    return this.capture("fresh");
  }

  /** A further look at an input already delivered: a failed read must not hide that it was sent. */
  private async readAgain(): Promise<WindowSnapshot | null> {
    try {
      return await this.capture("settle");
    } catch (error) {
      if (!(error instanceof HelperError)) throw error;
      return null;
    }
  }

  private async capture(purpose: "fresh" | "settle"): Promise<WindowSnapshot> {
    this.latest = await this.window.read(purpose);
    return this.latest;
  }

  private get permissionKey(): string {
    return this.deps.target.appId ?? `${String(this.deps.target.pid)}:${this.deps.target.app}`;
  }

  /** After an act timed out the helper's state is unknown; a new process starts clean. */
  private async restartHelper(): Promise<string> {
    this.picture = null;
    const lost = forgetHelperState(this.state) ? " The recording was lost." : "";
    try {
      await this.deps.helper.restart();
      this.permissions.allowChanges.clear();
      return ` The helper was restarted, so IDs from earlier reads no longer work until you call read.${lost}`;
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return ` The helper could not be restarted (${error.message}); further actions will fail.${lost}`;
    }
  }
}

const PAUSED: ActionResult = {
  kind: "paused",
  text: "not sent: the user paused the run before this action. Nothing was sent.",
};

function refused(text: string): ActionResult {
  return { kind: "refused", text };
}
