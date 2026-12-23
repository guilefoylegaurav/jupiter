/**
 * The action runner for one window through the helper. It owns that window's snapshots:
 * `latest` (the newest read) and `planned` (what the current reply was planned from, the
 * source of every `expect`). It assesses input, applies permissions, and never resends it.
 */

import { randomUUID } from "node:crypto";

import type { ActionResult, ActionRunner, ToolCall } from "../agent/models.js";
import { wrapScreen } from "../agent/prompt.js";
import type { Parsed } from "../agent/tools.js";
import {
  HelperError,
  type ActInput,
  type ActResult,
  type WindowSnapshot,
} from "../helper/models.js";
import type { HelperProcess } from "../helper/process.js";
import { diffSnapshots, openedBy, renderChanges } from "../observation/diff.js";
import { renderSnapshot } from "../observation/render.js";
import { assess } from "../policy/assess.js";
import { isTextEntry, webAncestor } from "../policy/context.js";
import { decide } from "../policy/decide.js";
import type { PermissionMode, RunPermissions } from "../policy/models.js";
import { traceAsker } from "../trace/instrument.js";
import type { TraceSink } from "../trace/models.js";
import type { Activity } from "../ui/models.js";
import { parseAction, type InputAction } from "./action.js";
import { bindApproval, changedParts, type BoundPart } from "./approval-binding.js";
import { approvalRequest } from "./approval.js";
import { prepareInput } from "./input.js";
import { DISABLED, prepareMenu, renderMenus } from "./menus.js";
import type { AskUser, Target } from "./models.js";
import {
  changesText,
  dispatchActivity,
  expectText,
  receipt,
  scrollText,
  windowText,
} from "./report.js";
import { contentMoved, observeOutcome, type Settling } from "./outcome.js";
import { pause } from "./pause.js";

export type { Approval, ApprovalRequest, AskUser, Target } from "./models.js";

/** Waits before looking again at a menu item that is disabled. */
const MENU_WAITS_MS = [150, 300];
/** Smaller windows are helpers like the Writing Tools bubble, not something a command opened. */
const MIN_WINDOW_POINTS = 100;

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
  /** Texts typed so far in this run, shared by its windows; tells old drafts from new text. */
  typed?: string[];
  /** Desktop selections namespace model-visible IDs; the helper still receives native IDs. */
  referencePrefix?: string;
  /** Real execution boundaries, never inferred from animation or model prose. */
  onProgress?: (progress: { stage: "reading" | "dispatch"; activity: Activity }) => void;
  trace?: TraceSink;
  /** Checked right before input is sent; once sent, an action always finishes. */
  isPaused?: () => boolean;
};

/** Whether the user was asked, or why nothing may be sent. */
type Permission = Parsed<boolean> | { ok: false; paused: true };

export class HelperRunner implements ActionRunner {
  private latest: WindowSnapshot | null = null;
  private planned: WindowSnapshot | null = null;
  /** The window as the model last saw it, so a refusal can report only what is new. */
  private shown: WindowSnapshot | null = null;
  private readonly permissions: RunPermissions;
  private readonly typed: string[];

  constructor(private readonly deps: RunnerDeps) {
    this.permissions = deps.permissions ?? { allowChanges: new Set() };
    this.typed = deps.typed ?? [];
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
    return wrapScreen(renderSnapshot(snapshot));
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
    if (action.tool === "read") return this.read();
    if (action.tool === "menus") return this.listMenus(action.menu);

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
    const windows = input.op === "menu" ? await this.windowIds() : null;
    signal.throwIfAborted();
    if (this.deps.isPaused?.()) return PAUSED;
    const node = current.nodes.find((item) => item.id !== null && item.id === input.id) ?? null;
    this.deps.onProgress?.({ stage: "dispatch", activity: dispatchActivity(action, node) });
    signal.throwIfAborted();
    const dispatchStarted = performance.now();
    this.deps.trace?.({
      type: "input.dispatch",
      data: {
        op: input.op,
        id: input.id,
        pid: this.deps.target.pid,
        window: this.deps.target.window,
      },
    });
    const result = await this.deps.helper.act({
      pid: this.deps.target.pid,
      window: this.deps.target.window,
      session: planned.session,
      nonce: randomUUID(),
      input: nativeInput(input, this.deps.referencePrefix ?? ""),
    });
    this.deps.trace?.({
      type: "input.receipt",
      data: {
        ms: Math.round(performance.now() - dispatchStarted),
        kind: result.kind,
        ...(result.kind === "rejected" ? { reason: result.reason } : {}),
        ...(result.kind === "sent"
          ? { performed: result.performed, afterRead: result.after !== null }
          : {}),
      },
      content:
        result.kind === "rejected" ? { reason: result.reason, message: result.message } : undefined,
    });
    if (input.op === "type" && result.kind !== "rejected") this.typed.push(input.text);
    const outcome = await this.interpret(action, {
      input,
      result,
      waitedForUser: permission.value,
      signal,
    });
    return windows === null ? outcome : this.withNewWindow(outcome, windows);
  }

  private async prepare(
    action: InputAction,
    evidence: { planned: WindowSnapshot; latest: WindowSnapshot; current: WindowSnapshot },
    signal: AbortSignal,
  ): Promise<Parsed<ActInput>> {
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

  /** The app's windows, or null when they cannot be listed; only used as extra evidence. */
  private async windowIds(): Promise<Set<number> | null> {
    try {
      const windows = await this.deps.helper.windows(this.deps.target.pid);
      const shown = windows.filter(({ frame }) => Math.min(frame.w, frame.h) >= MIN_WINDOW_POINTS);
      return new Set(shown.map(({ id }) => id));
    } catch (error) {
      if (!(error instanceof HelperError)) throw error;
      return null;
    }
  }

  /** A menu command often opens another window, which this window's own changes cannot show. */
  private async withNewWindow(result: ActionResult, before: Set<number>): Promise<ActionResult> {
    if (result.kind !== "sent" || result.delivery !== "delivered") return result;
    const now = await this.windowIds();
    if (now === null || ![...now].some((id) => !before.has(id))) return result;
    return {
      ...result,
      effect: "changed",
      opened: "a new window",
      text: `${result.text}\nThe app opened a new window. Your tools still act on the earlier one.`,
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
      node,
      snapshot,
      app,
      assessment,
      canAllowApp: decision.canAllowApp,
      typed: this.typed,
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
    const target =
      action.tool === "key"
        ? null
        : action.tool === "menu"
          ? `menu ${action.path.join(" > ")}`
          : action.id;
    if (result.kind === "rejected") return this.rejected(result);

    const sent = { kind: "sent", target, opened: null, waitedForUser } as const;
    if (result.kind === "uncertain") {
      const restart = result.transport ? await this.restartHelper() : "";
      const text = `${receipt(action)} may or may not have happened (${result.message}). Do not repeat it: call read to see the window.${restart}`;
      return { ...sent, text, delivery: "uncertain", effect: "unknown" };
    }

    const before = this.latest;
    if (result.after === null || before === null) {
      const why = result.afterError ?? "no earlier read";
      const text = `${receipt(action)} (${result.performed}), but the window could not be read afterwards (${why}). Call read to see it.`;
      return { ...sent, text, delivery: "delivered", effect: "unknown" };
    }
    this.latest = this.scopedSnapshot(result.after);
    const caret = movesCaret(input, before);
    const { after, changes, textShown, moved } = await observeOutcome({
      before,
      first: this.latest,
      typed: input.op === "type" && input.id !== null ? { id: input.id, text: input.text } : null,
      scrolled: input.op === "scroll" ? input : null,
      settling: settlingOf(input, before),
      caret,
      read: () => this.readAgain(),
      signal,
    });
    this.deps.trace?.({
      type: "input.observed",
      data: { changes: changes.length, textShown, caret, moved },
      content: { changes: renderChanges(changes) },
    });
    this.shown = after;
    const done = `${receipt(action)} (${result.performed}).`;
    if (textShown === false) {
      const text = `${done} The field does not show the typed text, so it may not have arrived. Do not type it again before checking with read. ${changesText(changes, after)}`;
      return { ...sent, text, delivery: "delivered", effect: "unknown", opened: openedBy(changes) };
    }
    const quiet = caret && changes.length === 0;
    const selectsOnly = input.op === "click_point" && input.count === 1 && changes.length === 0;
    if (moved !== null) {
      const what = moved ? "The content moved." : "Nothing moved: it may be at its end already.";
      const effect = moved || changes.length > 0 ? "changed" : "none";
      const text = `${done} ${what} ${scrollText(changes, before, after)}`;
      return { ...sent, text, delivery: "delivered", effect, opened: openedBy(changes) };
    }
    const note = quiet
      ? " That is normal: the caret is not visible here. Carry on."
      : selectsOnly
        ? " Do not click it again: if you meant to open it, use double_click."
        : input.op === "menu" && changes.length === 0
          ? " Some commands, such as Copy, never show anything."
          : "";
    const what =
      input.op === "show" ? scrollText(changes, before, after) : changesText(changes, after);
    const text = `${done} ${what}${note}`;
    const effect = changes.length > 0 ? "changed" : "none";
    return { ...sent, text, delivery: "delivered", effect, quiet, opened: openedBy(changes) };
  }

  /** Nothing was sent. A stale target comes with a fresh read, so the model can replan at once. */
  private async rejected(result: Extract<ActResult, { kind: "rejected" }>): Promise<ActionResult> {
    if (result.reason === "wrong_session") {
      return refused(
        "refused: the helper was restarted, so IDs from earlier reads no longer work. Call read. Nothing was sent.",
      );
    }
    if (result.reason !== "changed" && result.reason !== "retired") {
      return refused(`refused: ${result.reason}: ${result.message}. Nothing was sent.`);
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
      return { kind: "observed", text: `The window now:\n${wrapScreen(renderSnapshot(snapshot))}` };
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
    return this.captureRead("fresh");
  }

  /** A further look at an input already delivered: a failed read must not hide that it was sent. */
  private async readAgain(): Promise<WindowSnapshot | null> {
    try {
      return await this.captureRead("settle");
    } catch (error) {
      if (!(error instanceof HelperError)) throw error;
      return null;
    }
  }

  private async captureRead(purpose: "fresh" | "settle"): Promise<WindowSnapshot> {
    const { pid, window } = this.deps.target;
    const started = performance.now();
    this.deps.trace?.({ type: "read.start", data: { purpose, pid, window } });
    try {
      const snapshot = this.scopedSnapshot(await this.deps.helper.read(pid, window));
      this.latest = snapshot;
      this.deps.trace?.({
        type: "read.end",
        data: {
          purpose,
          ms: Math.round(performance.now() - started),
          nodes: snapshot.nodes.length,
        },
        content: { screen: renderSnapshot(snapshot) },
      });
      return snapshot;
    } catch (error) {
      this.deps.trace?.({
        type: "read.error",
        data: { purpose, ms: Math.round(performance.now() - started) },
      });
      throw error;
    }
  }

  private scopedSnapshot(snapshot: WindowSnapshot): WindowSnapshot {
    const { pid, window } = this.deps.target;
    if (snapshot.pid !== pid || snapshot.window !== window) {
      throw new Error("The helper returned a different target window.");
    }
    const prefix = this.deps.referencePrefix;
    if (!prefix) return snapshot;
    return {
      ...snapshot,
      nodes: snapshot.nodes.map((node) => ({
        ...node,
        id: node.id === null ? null : `${prefix}${node.id}`,
      })),
      retired: snapshot.retired.map((id) => `${prefix}${id}`),
    };
  }

  private get permissionKey(): string {
    return this.deps.target.appId ?? `${String(this.deps.target.pid)}:${this.deps.target.app}`;
  }

  /** After an act timed out the helper's state is unknown; a new process starts clean. */
  private async restartHelper(): Promise<string> {
    try {
      await this.deps.helper.restart();
      this.permissions.allowChanges.clear();
      return " The helper was restarted, so IDs from earlier reads no longer work until you call read.";
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return ` The helper could not be restarted (${error.message}); further actions will fail.`;
    }
  }
}

const PAUSED: ActionResult = {
  kind: "paused",
  text: "not sent: the user paused the run before this action. Nothing was sent.",
};

const SETTLE_MS = [100, 150, 250];
/** Chrome reports where a scroll ended about 0.5 s after its first movement (2026-12-23). */
const WEB_SCROLL_SETTLE_MS = [500, 300];

/** How to tell that this input's visible effect has finished; see `observeOutcome`. */
function settlingOf(input: ActInput, before: WindowSnapshot): Settling | null {
  const target = before.nodes.find((node) => node.id !== null && node.id === input.id);
  if (input.op === "scroll") {
    const web = target && (target.role === "web" || webAncestor(before, target) !== null);
    return {
      waitsMs: web ? WEB_SCROLL_SETTLE_MS : SETTLE_MS,
      done: (earlier, later) => !contentMoved(earlier, later, input),
    };
  }
  if (target?.role === "menuitem") {
    return {
      waitsMs: SETTLE_MS,
      done: (_, later) => !later.nodes.some((node) => node.id === target.id),
    };
  }
  return ["click_point", "right_click", "show"].includes(input.op)
    ? { waitsMs: SETTLE_MS, done: () => true }
    : null;
}

/** Clicking into a text field, or a navigation key in one; Return is not navigation. */
function movesCaret(input: ActInput, before: WindowSnapshot): boolean {
  const target = before.nodes.find((node) => node.id === input.id);
  if (!target || !isTextEntry(target)) return false;
  if (input.op === "key") return input.combo !== "return";
  return input.op === "press" || input.op === "click" || input.op === "click_point";
}

function nativeInput(input: ActInput, prefix: string): ActInput {
  if (input.id === null || prefix === "") return input;
  if (!input.id.startsWith(prefix)) throw new Error("The action has a different window reference.");
  return { ...input, id: input.id.slice(prefix.length) };
}

function refused(text: string): ActionResult {
  return { kind: "refused", text };
}
