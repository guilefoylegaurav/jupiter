/**
 * The agent loop: one model, one streamed reply per turn, each tool call run as soon as it
 * is complete. Several actions may share a reply; a result the reply did not plan for ends
 * it. The loop owns the conversation, unseen results, and guards; the runner owns windows.
 */

import type { ModelMessage } from "ai";

import type { TraceSink } from "../trace/models.js";
import { askUser } from "./ask.js";
import { newGuards, recordGuards, type Guards } from "./guards.js";
import { noteMessage, replyMessages, steerMessage, userMessage } from "./messages.js";
import type {
  ActionResult,
  ActionRunner,
  Asker,
  DoneOutcome,
  LoopEvent,
  ModelClient,
  TaskEnd,
  ToolCall,
} from "./models.js";
import { SYSTEM_PROMPT } from "./prompt.js";
import { ReplyPaused, type Steering } from "./steering.js";
import { DONE_ONLY, TOOLS, parseDone } from "./tools.js";

const TURN_LIMIT = 100;
const DONE_REFUSAL_LIMIT = 2;
const PLAIN_ENDING_LIMIT = 2;

const SKIP_STOPPED = "skipped: the user stopped the run. Nothing was sent.";
const NOT_ENDED = "not accepted: the user paused the run before it ended.";
const NOT_ASKED_PAUSED = "not asked: the user paused the run first. Plan again from what they say.";
const UNSEEN_IN_REPLY =
  "refused: you have not seen the results of this reply's actions yet. Check them, then call done.";
const INTERRUPTED =
  "the reply was interrupted. Continue from the recorded results; do not repeat completed actions.";
const PLAIN_AFTER_INPUT =
  "you sent input in this run. Use a tool, or call done with an honest outcome.";
const EMPTY_REPLY = "your reply was empty. Use a tool, or call done.";

export type LoopDeps = {
  model: ModelClient;
  runner: ActionRunner;
  /** Stop: once aborted, nothing more is sent. */
  signal: AbortSignal;
  /** Absent where the user has no way to pause, such as the terminal. */
  steering?: Steering;
  /** Absent where no one can answer a question, such as the terminal. */
  asker?: Asker;
  onEvent: (event: LoopEvent) => void;
  trace?: TraceSink;
};

/** Task-wide state. Only this module changes it. */
type Task = {
  /** Append-only, so the provider can cache the prefix. */
  messages: ModelMessage[];
  /** Actions whose outcome is unseen, bound to the window that must be observed. */
  unseen: Array<{ scope: string | null; text: string }>;
  guards: Guards;
  turns: number;
  /** Moves on with each new instruction. */
  turnLimit: number;
  doneRefusals: number;
  plainEndings: number;
  sentAny: boolean;
  /** This run's questions to the user, normalized, to refuse repeats and count them. */
  asked: string[];
};

/** One reply as it happened: what goes into history, and whether it ended the task. */
type Reply = {
  text: string;
  calls: Array<{ call: ToolCall; result: string; image?: string }>;
  end: TaskEnd | null;
  interrupted: string | null;
};

// ---- Task -------------------------------------------------------------------------

export async function runTask(request: string, deps: LoopDeps): Promise<TaskEnd> {
  const task: Task = {
    messages: [],
    unseen: [],
    guards: newGuards(),
    turns: 0,
    turnLimit: TURN_LIMIT,
    doneRefusals: 0,
    plainEndings: 0,
    sentAny: false,
    asked: [],
  };
  try {
    deps.signal.throwIfAborted();
    task.messages.push(userMessage(request, await deps.runner.initialContext(deps.signal)));
    return await turns(task, deps);
  } catch (error) {
    // Stop interrupts the model stream or an approval wait by aborting; anything else is a real failure.
    if (deps.signal.aborted) return stopped(task);
    throw error;
  }
}

async function turns(task: Task, deps: LoopDeps): Promise<TaskEnd> {
  let retried = false;
  for (;;) {
    if (deps.signal.aborted) return stopped(task);
    // Again if the user pauses once more while the window is being read.
    while (deps.steering?.paused) await takeInstruction(task, deps, deps.steering);
    if (task.turns >= task.turnLimit) break;
    task.turns++;
    deps.runner.beginReply();
    const reply = await runReply(task, deps);

    if (deps.steering?.paused) {
      // Only what ran is kept; an ending the user interrupted does not count.
      const last = reply.calls.at(-1);
      if (reply.end && last) last.result = NOT_ENDED;
      if (reply.calls.length > 0) task.messages.push(...replyMessages(reply.text, reply.calls));
      retried = false;
      continue;
    }

    if (reply.interrupted !== null && reply.calls.length === 0) {
      // Nothing ran, so the same request is tried once more; the partial text is dropped.
      task.turns--;
      deps.trace?.({ type: "loop.retry", data: { allowed: !retried } });
      if (retried) return { status: "failed", reason: reply.interrupted, turns: task.turns };
      retried = true;
      continue;
    }
    retried = false;

    task.messages.push(...replyMessages(reply.text, reply.calls));
    if (reply.end) return reply.end;
    // Stop is checked at the top of the next turn and by salvage.
    if (reply.interrupted !== null) task.messages.push(noteMessage(INTERRUPTED));
    if (task.guards.stop !== null) return salvage(task, deps, task.guards.stop);
    if (reply.calls.length === 0) {
      const end = plainEnding(task, reply.text, deps.trace);
      if (end) return end;
    }
  }
  return salvage(task, deps, "the run reached its turn limit.");
}

/** Waits for the user, then gives the model their words and what changed on screen meanwhile. */
async function takeInstruction(task: Task, deps: LoopDeps, steering: Steering): Promise<void> {
  deps.trace?.({ type: "loop.paused", data: { turn: task.turns } });
  deps.onEvent({ type: "paused" });
  const instruction = await steering.wait(deps.signal);
  deps.trace?.({
    type: "loop.resumed",
    data: { turn: task.turns, steered: instruction !== null },
    content: { instruction },
  });
  const window = await deps.runner.refresh(deps.signal);
  if (instruction === null) {
    task.messages.push(
      noteMessage(`the user paused the run, then let it carry on with the same task. ${window}`),
    );
    return;
  }
  task.messages.push(steerMessage(instruction, window));
  // A new plan starts with fresh limits. Unseen results stay: they must still be checked.
  task.guards = newGuards();
  task.doneRefusals = 0;
  task.plainEndings = 0;
  task.turnLimit = task.turns + TURN_LIMIT;
}

/** A reply with no tool call: an answer if nothing was sent, otherwise a nudge, then partial. */
function plainEnding(task: Task, text: string, trace: TraceSink | undefined): TaskEnd | null {
  if (text.trim() === "") {
    task.messages.push(noteMessage(EMPTY_REPLY));
    trace?.({ type: "reply.boundary", data: { turn: task.turns, reason: "empty_reply" } });
    return null;
  }
  if (!task.sentAny)
    return { status: "done", outcome: "success", summary: text, turns: task.turns };
  task.plainEndings++;
  if (task.plainEndings >= PLAIN_ENDING_LIMIT) {
    return { status: "done", outcome: "partial", summary: text, turns: task.turns };
  }
  task.messages.push(noteMessage(PLAIN_AFTER_INPUT));
  trace?.({ type: "reply.boundary", data: { turn: task.turns, reason: "plain_after_input" } });
  return null;
}

// ---- One reply --------------------------------------------------------------------

/** Streams one reply and runs each call as soon as it is complete; stops when a result ends the reply. */
async function runReply(task: Task, deps: LoopDeps): Promise<Reply> {
  const reply: Reply = { text: "", calls: [], end: null, interrupted: null };
  const cutReply = new AbortController(); // drops whatever the model is still writing
  const signal = AbortSignal.any([
    deps.signal,
    cutReply.signal,
    ...(deps.steering ? [deps.steering.signal] : []),
  ]);
  const request = {
    system: SYSTEM_PROMPT,
    messages: task.messages,
    tools: deps.runner.tools ?? TOOLS,
  };
  const started = performance.now();
  let sentThisReply = false;
  /** Asked once the stream is closed, so no connection stays open while the user thinks. */
  let question: ToolCall | null = null;

  deps.onEvent({ type: "planning", turn: task.turns });
  try {
    for await (const event of deps.model.stream(request, signal)) {
      if (event.type === "text") {
        reply.text += event.text;
        continue;
      }
      if (event.type === "usage") {
        // Arrives after the last call, so a reply cut short never reports it.
        deps.onEvent({ type: "usage", turn: task.turns, usage: event.usage });
        continue;
      }
      if (event.type === "error") {
        reply.interrupted = event.message;
        break;
      }

      if (deps.steering?.paused) break; // planned before the pause, and not started
      const call = event.call;
      if (reply.calls.length === 0) {
        deps.onEvent({ type: "first_call", turn: task.turns, ms: performance.now() - started });
      }
      if (call.name === "done") {
        const judged = judgeDone(call, task, sentThisReply);
        reply.calls.push({ call, result: judged.text });
        reply.end = judged.end;
        deps.trace?.({
          type: "done.result",
          data: {
            callId: call.id,
            endedRun: judged.end !== null,
            ...(judged.end?.status === "done" ? { outcome: judged.end.outcome } : {}),
          },
          content: { result: judged.text },
        });
        if (judged.end === null)
          deps.trace?.({
            type: "reply.boundary",
            data: { turn: task.turns, callId: call.id, reason: "done_refused" },
          });
        break; // done ends the reply, accepted or not
      }
      if (call.name === "ask_user") {
        question = call;
        deps.trace?.({
          type: "reply.boundary",
          data: { turn: task.turns, callId: call.id, reason: "asked" },
        });
        break; // anything planned after the question was planned without its answer
      }
      if (deps.signal.aborted) {
        reply.calls.push({ call, result: SKIP_STOPPED });
        break;
      }

      const result = await deps.runner.run(call, deps.signal);
      if (result.kind === "sent" || (result.kind === "context" && result.launch !== undefined)) {
        sentThisReply = true;
        task.sentAny = true;
      }
      const nudge = afterResult(task, call, result);
      reply.calls.push({
        call,
        result: nudge === null ? result.text : `${result.text}\n[Kestrel note: ${nudge}]`,
        ...("image" in result ? { image: result.image } : {}),
      });
      deps.onEvent({ type: "action", call, result });

      const reason = deps.steering?.paused ? "paused" : replyBoundary(result);
      if (reason !== null || task.guards.stop !== null) {
        deps.trace?.({
          type: "reply.boundary",
          data: {
            turn: task.turns,
            callId: call.id,
            reason: task.guards.stop !== null ? "guard" : reason,
          },
          content: { guard: task.guards.stop, nudge },
        });
        break;
      }
    }
  } catch (error) {
    if (deps.signal.aborted || !(error instanceof ReplyPaused)) throw error;
  } finally {
    cutReply.abort();
    deps.onEvent({ type: "reply", turn: task.turns, ms: performance.now() - started });
  }
  if (question !== null)
    reply.calls.push({ call: question, result: await ask(task, deps, question) });
  return reply;
}

/** A pause that arrived first wins; nothing awaits between this check and the question showing. */
async function ask(task: Task, deps: LoopDeps, call: ToolCall): Promise<string> {
  if (deps.signal.aborted) return SKIP_STOPPED;
  if (deps.steering?.paused) return NOT_ASKED_PAUSED;
  return askUser(call, task.asked, {
    asker: deps.asker,
    runner: deps.runner,
    signal: deps.signal,
    ...(deps.trace ? { trace: deps.trace } : {}),
  });
}

/** The rest of the reply was planned before this result was known. */
function replyBoundary(result: ActionResult): string | null {
  if (result.kind !== "sent") return result.kind;
  if (result.delivery === "uncertain") return "uncertain_delivery";
  if (result.effect !== "changed" && result.quiet !== true) return "unconfirmed_effect";
  if (result.opened !== null) return "opened";
  if (result.waitedForUser) return "approval_wait";
  return null;
}

/** Updates unseen results and guards; returns a note for the model, if any. */
function afterResult(task: Task, call: ToolCall, result: ActionResult): string | null {
  if (result.kind === "observed") {
    task.unseen = task.unseen.filter((item) => item.scope !== (result.scope ?? null));
  }
  if (
    result.kind === "sent" &&
    (result.delivery === "uncertain" || (result.effect !== "changed" && result.quiet !== true))
  ) {
    task.unseen.push({
      scope: result.scope ?? null,
      text: firstLine(result.text).replace(/\.$/, ""),
    });
  }
  const verdict = recordGuards(task.guards, call, result);
  task.guards = verdict.guards;
  return verdict.nudge;
}

/** `success` needs every result seen, including those of actions earlier in this reply. */
function judgeDone(
  call: ToolCall,
  task: Task,
  sentThisReply: boolean,
): { text: string; end: TaskEnd | null } {
  const done = parseDone(call);
  if (!done.ok) return { text: `error: ${done.message}`, end: null };
  const { outcome, summary } = done.value;
  const finish = (o: DoneOutcome): TaskEnd => ({
    status: "done",
    outcome: o,
    summary,
    turns: task.turns,
  });

  if (outcome !== "success") return { text: "done: the run ends.", end: finish(outcome) };
  const why =
    task.unseen.length > 0
      ? `refused: you have not seen the result of: ${task.unseen.map((item) => item.text).join("; ")}. Read the affected window(s), then call done again, or call done with "partial".`
      : sentThisReply
        ? UNSEEN_IN_REPLY
        : null;
  if (why === null) return { text: "done: the run ends.", end: finish("success") };

  task.doneRefusals++;
  return { text: why, end: task.doneRefusals >= DONE_REFUSAL_LIMIT ? finish("partial") : null };
}

/** A guard or the turn limit stopped the run: one last request with only `done`, for an honest summary. */
async function salvage(task: Task, deps: LoopDeps, reason: string): Promise<TaskEnd> {
  const failed: TaskEnd = { status: "failed", reason, turns: task.turns };
  if (deps.signal.aborted) return stopped(task);
  deps.steering?.close();
  deps.trace?.({ type: "loop.salvage", data: { turn: task.turns }, content: { reason } });
  task.messages.push(
    noteMessage(
      `the run is stopping: ${reason} Only done is available: call done with "partial" or "failed" and say what was and was not done.`,
    ),
  );
  const request = { system: SYSTEM_PROMPT, messages: task.messages, tools: DONE_ONLY };
  deps.onEvent({ type: "planning", turn: task.turns });
  for await (const event of deps.model.stream(request, deps.signal)) {
    if (event.type === "error") return failed;
    if (event.type === "usage")
      deps.onEvent({ type: "usage", turn: task.turns, usage: event.usage });
    if (event.type !== "call" || event.call.name !== "done") continue;
    const done = parseDone(event.call);
    if (!done.ok) return failed;
    const outcome = done.value.outcome === "failed" ? "failed" : "partial";
    return { status: "done", outcome, summary: done.value.summary, turns: task.turns, reason };
  }
  return failed;
}

function stopped(task: Task): TaskEnd {
  return { status: "stopped", turns: task.turns };
}

function firstLine(text: string): string {
  return text.split("\n", 1)[0] ?? text;
}
