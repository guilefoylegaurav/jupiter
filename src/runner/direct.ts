/** Scripts and recordings: they act beside the window's input, so they ask in their own way. */
import { randomUUID } from "node:crypto";

import type { ActionResult } from "../agent/models.js";
import { wrapScreen } from "../agent/prompt.js";
import { HelperError } from "../helper/models.js";
import type { HelperProcess } from "../helper/process.js";
import type { PermissionMode } from "../policy/models.js";
import { picksByPosition, refusedScript } from "../policy/script.js";
import type { Activity } from "../ui/models.js";
import type { Action } from "./action.js";
import type { ApprovalRequest, ApprovalStep, AskUser, Target } from "./models.js";
import { recordingPath, stopRecording, type RunState } from "./run-state.js";

/** Enough for a result; a whole mailbox would only fill the model's context. */
const MAX_OUTPUT_CHARS = 8_000;

export type DirectDeps = {
  helper: HelperProcess;
  target: Target;
  windowTitle: string;
  mode: PermissionMode;
  ask: AskUser;
  run: RunState;
  isPaused: () => boolean;
  onDispatch: (activity: Activity) => void;
  /** After a timeout the helper's state is unknown; returns a note for the model. */
  restartHelper: () => Promise<string>;
  signal: AbortSignal;
};

export async function runScript(
  action: Extract<Action, { tool: "script" }>,
  deps: DirectDeps,
): Promise<ActionResult> {
  const why = refusedScript(action.source);
  if (why !== null) {
    return refused(
      `Kestrel does not run this script because ${why}. Do not rewrite it to get around this; use the window or hand the step to the user.`,
    );
  }
  if (picksByPosition(action.source, action.language)) {
    return refused(
      'This script picks a document or window by position (such as "front document" or "document 1"), which may be a different file of the user\'s. Name it instead, as in document "Budget", or for a new one keep the reference: set d to make new document, then tell d.',
    );
  }
  const { language, source } = action;
  const blocked = await askOnce(
    { kind: "script", language, source },
    "A script can read and change anything in the apps it names.",
    deps,
  );
  if (blocked) return blocked;
  deps.onDispatch({ kind: "scripting" });
  const result = await deps.helper.script(language, source, randomUUID());
  if (result.kind === "refused") return refused(`The script did not run: ${result.message}.`);
  const sent = {
    kind: "sent",
    target: null,
    effect: "unknown",
    opened: null,
    waitedForUser: deps.mode === "ask",
  } as const;
  if (result.kind === "uncertain") {
    const restart = result.transport ? await deps.restartHelper() : "";
    return {
      ...sent,
      delivery: "uncertain",
      text: `the script failed or did not finish, and part of it may have taken effect. Do not run it again before checking.${restart}\n${wrapScreen(result.message)}`,
    };
  }
  const { output } = result;
  const more = output.length > MAX_OUTPUT_CHARS ? "\n… (cut here)" : "";
  return {
    ...sent,
    delivery: "delivered",
    text: `ran the script. Its result:\n${wrapScreen(output.slice(0, MAX_OUTPUT_CHARS) + more, "script")}`,
  };
}

export async function runRecording(
  action: Extract<Action, { tool: "record" }>,
  deps: DirectDeps,
): Promise<ActionResult> {
  const { helper, run, target } = deps;
  try {
    if (action.action === "stop") {
      const { recording } = run;
      if (!recording) return refused("Nothing is being recorded.");
      run.recording = null;
      return {
        kind: "context",
        text: `Saved the recording to ${await stopRecording(helper, recording)}.`,
      };
    }
    if (run.recording) return refused("A recording is already running.");
    const blocked = await askOnce(
      { kind: "record" },
      "This saves a video of this window to your Movies folder.",
      deps,
    );
    if (blocked) return blocked;
    const id = await helper.recordStart(target.pid, target.window);
    run.recording = {
      id,
      window: target.window,
      started: performance.now(),
      out: recordingPath(new Date()),
      marks: [],
    };
    return { kind: "context", text: "Recording this window. Call record with stop when done." };
  } catch (error) {
    if (!(error instanceof HelperError)) throw error;
    const { kind, source } = error.failure;
    // Without a reply it may be recording under an ID nobody knows; only a restart ends that.
    const unknown = source === "transport" && kind !== "not_running";
    const restart = unknown ? await deps.restartHelper() : "";
    const what = action.action === "stop" ? "could not be saved" : "could not be started";
    return { kind: "refused", text: `refused: the recording ${what}: ${error.message}.${restart}` };
  }
}

/** Null when this may run: the user said yes to exactly this, once, or Auto mode never asks. */
async function askOnce(
  step: ApprovalStep,
  reason: string,
  deps: DirectDeps,
): Promise<ActionResult | null> {
  const request: ApprovalRequest = {
    step,
    app: deps.target.app,
    window: deps.windowTitle,
    concern: "security",
    reason,
    where: [],
    contents: [],
    oneTimeOnly: true,
  };
  const answer = deps.mode === "auto" ? "yes" : await deps.ask(request, deps.signal);
  deps.signal.throwIfAborted();
  if (answer === "steered" || deps.isPaused()) {
    return {
      kind: "paused",
      text: "not sent: the user paused the run before this action. Nothing was sent.",
    };
  }
  return answer === "yes" ? null : refused("The user said no.");
}

function refused(text: string): ActionResult {
  return { kind: "refused", text: `refused: ${text} Nothing was sent.` };
}
