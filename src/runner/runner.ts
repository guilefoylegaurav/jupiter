/**
 * The action runner for one window through the helper. It owns that window's snapshots:
 * `latest` (the newest read) and `planned` (what the current reply was planned from, the
 * source of every `expect`). It asks the user before input and never resends anything.
 */

import { randomUUID } from "node:crypto";

import type { ActionResult, ActionRunner, ToolCall } from "../agent/models.js";
import { wrapScreen } from "../agent/prompt.js";
import type { Parsed } from "../agent/tools.js";
import {
  HelperError,
  type ActInput,
  type ActResult,
  type Expect,
  type SnapshotNode,
  type WindowSnapshot,
} from "../helper/models.js";
import type { HelperProcess } from "../helper/process.js";
import { diffSnapshots, openedBy, renderChanges } from "../observation/diff.js";
import { renderSnapshot } from "../observation/render.js";
import { decide } from "../policy/decide.js";
import { parseAction, type Action } from "./action.js";

/** Above this many changed lines, or half the window, the model gets the whole window. */
const MAX_DIFF_LINES = 40;

export type Target = { pid: number; window: number; app: string };

/** "app" means: allow this app for the rest of the run. */
export type Approval = "yes" | "no" | "app";
/** Rejects when `signal` aborts (Stop), so a pending question ends the run. */
export type AskUser = (question: string, signal: AbortSignal) => Promise<Approval>;

export type RunnerDeps = { helper: HelperProcess; target: Target; ask: AskUser };

export class HelperRunner implements ActionRunner {
  private latest: WindowSnapshot | null = null;
  private planned: WindowSnapshot | null = null;
  private readonly allowedForRun = new Set<string>();

  constructor(private readonly deps: RunnerDeps) {}

  async initialWindow(): Promise<string> {
    const snapshot = await this.readWindow();
    this.planned = snapshot;
    return wrapScreen(renderSnapshot(snapshot));
  }

  beginReply(): void {
    this.planned = this.latest;
  }

  async run(call: ToolCall, signal: AbortSignal): Promise<ActionResult> {
    const parsed = parseAction(call);
    if (!parsed.ok) return refused(`error: ${parsed.message}`);
    const action = parsed.value;
    if (action.tool === "read") return this.read();

    const planned = this.planned;
    if (planned === null) throw new Error("run() before initialWindow()");
    const target = action.tool === "key" ? null : findTarget(planned, action.id);
    if (target !== null && !target.ok)
      return refused(`refused: ${target.message} Nothing was sent.`);
    const node = target?.value ?? null;

    let waitedForUser = false;
    const { app } = this.deps.target;
    if (decide(app, this.allowedForRun) === "ask") {
      const answer = await this.deps.ask(`${question(action, node)} in ${app}?`, signal);
      if (answer === "no") return refused("refused: the user said no. Nothing was sent.");
      if (answer === "app") this.allowedForRun.add(app);
      waitedForUser = true;
    }
    if (signal.aborted) return refused("skipped: the user stopped the run. Nothing was sent.");

    const result = await this.deps.helper.act({
      pid: this.deps.target.pid,
      window: this.deps.target.window,
      session: planned.session,
      nonce: randomUUID(),
      input: actInput(action, node),
    });
    return this.interpret(action, result, waitedForUser);
  }

  private async interpret(
    action: Exclude<Action, { tool: "read" }>,
    result: ActResult,
    waitedForUser: boolean,
  ): Promise<ActionResult> {
    const target = action.tool === "key" ? null : action.id;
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
    this.latest = result.after;
    const changes = diffSnapshots(before, result.after);
    const text = `${receipt(action)} (${result.performed}). ${changesText(changes, result.after)}`;
    const effect = changes.length > 0 ? "changed" : "none";
    return { ...sent, text, delivery: "delivered", effect, opened: openedBy(changes) };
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
      return { kind: "observed", text: `The window now:\n${wrapScreen(renderSnapshot(snapshot))}` };
    } catch (error) {
      if (!(error instanceof HelperError)) throw error;
      return refused(`error: the window could not be read: ${error.message}`);
    }
  }

  /** The window text after a fresh read, or why there is none. */
  private async windowNow(): Promise<string> {
    const result = await this.read();
    return result.kind === "observed" ? result.text : result.text.replace(/^error: /, "");
  }

  private async readWindow(): Promise<WindowSnapshot> {
    const { pid, window } = this.deps.target;
    const snapshot = await this.deps.helper.read(pid, window);
    this.latest = snapshot;
    return snapshot;
  }

  /** After an act timed out the helper's state is unknown; a new process starts clean. */
  private async restartHelper(): Promise<string> {
    try {
      await this.deps.helper.restart();
      return " The helper was restarted, so IDs from earlier reads no longer work until you call read.";
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      return ` The helper could not be restarted (${error.message}); further actions will fail.`;
    }
  }
}

function findTarget(snapshot: WindowSnapshot, id: string | null): Parsed<SnapshotNode> | null {
  if (id === null) return null;
  const node = snapshot.nodes.find((n) => n.id === id);
  if (node === undefined)
    return { ok: false, message: `${id} is not in the window you planned from.` };
  if (node.ctx === null) return { ok: false, message: `${id} cannot be checked before acting.` };
  return { ok: true, value: node };
}

/** The helper input; `node` is the planned item for click and targeted type. */
function actInput(action: Exclude<Action, { tool: "read" }>, node: SnapshotNode | null): ActInput {
  if (action.tool === "key") return { op: "key", combo: action.combo, repeat: action.repeat };
  if (node === null || action.id === null) {
    if (action.tool === "click") throw new Error("click without a target");
    return { op: "type", text: action.text, id: null, expect: null };
  }
  const expect: Expect = { role: node.role, name: node.name ?? "", ctx: node.ctx ?? "" };
  if (action.tool === "click") return { op: clickOp(node), id: action.id, expect };
  return { op: "type", text: action.text, id: action.id, expect };
}

/**
 * Sleight's measured rule (engine/Sources/HushDriver/HushSteps.swift): the item's own press when
 * it lists one; a Chromium button scrolled out of the page ignores press, so the helper's
 * `click` (focus, then Space); otherwise one validated pointer click. Not Hush's own routing:
 * for a chat row it chose Select, which reported success while the page saw nothing (0/10).
 */
function clickOp(node: SnapshotNode): "press" | "click" | "click_point" {
  if (!node.actions.includes("press")) return "click_point";
  return node.role === "button" && node.states.includes("scrolled") ? "click" : "press";
}

/** For the user, in the terminal: names from the screen help them decide. */
function question(action: Exclude<Action, { tool: "read" }>, node: SnapshotNode | null): string {
  const item = node ? `${node.role} ${JSON.stringify(node.name ?? "")} (${node.id ?? "--"})` : "";
  if (action.tool === "click") return `Click ${item}`;
  if (action.tool === "type")
    return `Type ${JSON.stringify(action.text)}${item ? ` into ${item}` : ""}`;
  return `Press ${action.combo}${action.repeat > 1 ? ` ×${String(action.repeat)}` : ""}`;
}

/** For the model: IDs only; screen text reaches it only inside screen boundaries. */
function receipt(action: Exclude<Action, { tool: "read" }>): string {
  if (action.tool === "click") return `clicked ${action.id}`;
  if (action.tool === "type") {
    return `typed ${JSON.stringify(action.text)}${action.id ? ` into ${action.id}` : ""}`;
  }
  return `pressed ${action.combo}${action.repeat > 1 ? ` ×${String(action.repeat)}` : ""}`;
}

function changesText(changes: ReturnType<typeof diffSnapshots>, after: WindowSnapshot): string {
  if (changes.length === 0) return "No change in the window.";
  if (changes.length > MAX_DIFF_LINES || changes.length > after.nodes.length / 2) {
    return `Most of the window changed. The window now:\n${wrapScreen(renderSnapshot(after))}`;
  }
  return `Changes:\n${wrapScreen(renderChanges(changes).join("\n"))}`;
}

function expectText(sig: Expect): string {
  return `${sig.role} ${JSON.stringify(sig.name)}`;
}

function refused(text: string): ActionResult {
  return { kind: "refused", text };
}
