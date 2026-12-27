/**
 * The agent loop: one model, one streamed reply per turn, each tool call run as soon as it
 * is complete. Several actions may share a reply; a result the reply did not plan for ends
 * it. The loop owns the conversation, unseen results, and guards; the runner owns windows.
 */

import type { ModelMessage } from "ai";

import type { TraceSink } from "../trace/models.js";
import { askUser, type Asked } from "./ask.js";
import { compact, type UserWords } from "./compact.js";
import { newGuards, recordGuards, type Guards } from "./guards.js";
import { noteMessage, replyMessages, steerMessage, steerWords, userMessage } from "./messages.js";
import type {
  ActionResult,
  ActionRunner,
  Asker,
  DoneOutcome,
  LoopEvent,
  ModelClient,
  ModelRequest,
  TaskEnd,
  ToolCall,
} from "./models.js";
import { SYSTEM_PROMPT, showsWholeWindow } from "./prompt.js";
import { ReplyPaused, type Steering } from "./steering.js";
import { DONE_ONLY, TOOLS, parseDone, parseNote } from "./tools.js";
import { NOTED } from "./notes.js";
import { removeOldScreens } from "./trim.js";

const TURN_LIMIT = 100;
const DONE_REFUSAL_LIMIT = 2;
const PLAIN_ENDING_LIMIT = 2;
/** Turns to wait after a summary failed or saved too little. */
const COMPACT_AGAIN_TURNS = 5;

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
  /**
   * Only appended to, so the provider can cache the prefix, except when `trimHistory` takes out
   * old screen content or `compactHistory` replaces older steps with a summary.
   */
  messages: ModelMessage[];
  /** The request, instructions and answers in `messages`; a summary never replaces them. */
  userWords: UserWords[];
  /** No summary is tried before this turn. */
  compactFrom: number;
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
  /** The provider ended it early, e.g. at its length limit, so its text may be unfinished. */
  cut: boolean;
  /** The user's answer to this reply's question, if it was asked. */
  userWords: string | null;
};

// ---- Task -------------------------------------------------------------------------

export async function runTask(request: string, deps: LoopDeps): Promise<TaskEnd> {
  const task: Task = {
    messages: [],
    userWords: [],
    compactFrom: 0,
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
    const context = await deps.runner.initialContext(deps.signal);
    addFromUser(task, [userMessage(request, context)], request);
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
    deps.onEvent({ type: "planning", turn: task.turns });
    trimHistory(task, deps);
    await compactHistory(task, deps);
    if (deps.steering?.paused) {
      // Paused during the summary: no reply was requested, so this was not a turn.
      task.turns--;
      retried = false;
      continue;
    }
    deps.runner.beginReply();
    const reply = await runReply(task, deps);

    if (deps.steering?.paused) {
      // Only what ran is kept; an ending the user interrupted does not count.
      const last = reply.calls.at(-1);
      if (reply.end && last) last.result = NOT_ENDED;
      if (reply.calls.length > 0) addReply(task, reply);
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

    addReply(task, reply);
    // An ending the model wrote before Stop was processed is not the run's ending; runTask
    // turns this into a stopped run.
    deps.signal.throwIfAborted();
    if (reply.end) return reply.end;
    // Stop is checked at the top of the next turn and by salvage.
    if (reply.interrupted !== null) task.messages.push(noteMessage(INTERRUPTED));
    if (task.guards.stop !== null) return salvage(task, deps, task.guards.stop);
    // Text beside nothing but accepted notes, in a reply that was not cut, is still a plain
    // answer; notes alone are not empty.
    const onlyNotes = reply.calls.every(
      ({ call, result }) => call.name === "note" && result === NOTED,
    );
    const answered =
      onlyNotes && reply.interrupted === null && !reply.cut && reply.text.trim() !== "";
    if (reply.calls.length === 0 || answered) {
      const end = plainEnding(task, reply.text, deps.trace);
      if (end) return end;
    }
  }
  return salvage(task, deps, "the run reached its turn limit.");
}

/** Adds messages of which the last holds what the user said. */
function addFromUser(task: Task, messages: ModelMessage[], text: string): void {
  task.messages.push(...messages);
  task.userWords.push({ index: task.messages.length - 1, text });
}

function addReply(task: Task, reply: Reply): void {
  const messages = replyMessages(reply.text, reply.calls);
  if (reply.userWords === null) task.messages.push(...messages);
  else addFromUser(task, messages, reply.userWords);
}

function nextRequest(task: Task, deps: LoopDeps): ModelRequest {
  return {
    system: SYSTEM_PROMPT,
    messages: task.messages,
    tools: deps.runner.tools ?? TOOLS,
  };
}

/** Keeps the next request from growing without limit. */
function trimHistory(task: Task, deps: LoopDeps): void {
  const trimmed = removeOldScreens(nextRequest(task, deps));
  if (trimmed === null) return;
  const { messages, ...counts } = trimmed;
  task.messages = messages;
  deps.trace?.({ type: "loop.trimmed", data: { turn: task.turns, ...counts } });
}

/** For a history still too long after trimming. The run goes on as before if it cannot help. */
async function compactHistory(task: Task, deps: LoopDeps): Promise<void> {
  if (task.turns < task.compactFrom) return;
  const compaction = await compact(nextRequest(task, deps), task.userWords, {
    model: deps.model,
    signal: AbortSignal.any([deps.signal, ...(deps.steering ? [deps.steering.signal] : [])]),
    onUsage: (usage) => {
      deps.onEvent({ type: "usage", turn: task.turns, usage });
    },
  });
  deps.signal.throwIfAborted();
  // A pause may have cut the summary short, which is not a failure.
  if (compaction === null || deps.steering?.paused) return;
  const { history, ...counts } = compaction;
  if (history === null) task.compactFrom = task.turns + COMPACT_AGAIN_TURNS;
  else {
    task.messages = history.messages;
    task.userWords = history.userWords;
  }
  deps.trace?.({
    type: "loop.compacted",
    data: { turn: task.turns, ok: history !== null, ...counts },
  });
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
  addFromUser(task, [steerMessage(instruction, window)], steerWords(instruction));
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
  const reply: Reply = {
    text: "",
    calls: [],
    end: null,
    interrupted: null,
    cut: false,
    userWords: null,
  };
  const cutReply = new AbortController(); // drops whatever the model is still writing
  const signal = AbortSignal.any([
    deps.signal,
    cutReply.signal,
    ...(deps.steering ? [deps.steering.signal] : []),
  ]);
  const request = nextRequest(task, deps);
  const started = performance.now();
  let sentThisReply = false;
  /** Asked once the stream is closed, so no connection stays open while the user thinks. */
  let question: ToolCall | null = null;

  try {
    for await (const event of deps.model.stream(request, signal)) {
      if (event.type === "text") {
        reply.text += event.text;
        continue;
      }
      if (event.type === "usage") {
        // Arrives after the last call, so a reply Kestrel cuts itself never reports it; one the
        // provider ended early reports it with `cut`.
        deps.onEvent({ type: "usage", turn: task.turns, usage: event.usage });
        if (event.cut === true) reply.cut = true;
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
      // Before any call, done included: once Stop is processed nothing more is handled.
      if (deps.signal.aborted) {
        reply.calls.push({ call, result: SKIP_STOPPED });
        break;
      }
      if (call.name === "note") {
        // Only the history keeps it; nothing is sent, so an accepted note lets the reply go on.
        const result = takeNote(call, task.turns, deps.trace);
        reply.calls.push({ call, result });
        if (result === NOTED) continue;
        deps.trace?.({
          type: "reply.boundary",
          data: { turn: task.turns, callId: call.id, reason: "note_refused" },
        });
        break;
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
  if (question !== null) {
    const { text, userWords } = await ask(task, deps, question);
    reply.calls.push({ call: question, result: text });
    reply.userWords = userWords ?? null;
  }
  return reply;
}

/** A pause that arrived first wins; nothing awaits between this check and the question showing. */
async function ask(task: Task, deps: LoopDeps, call: ToolCall): Promise<Asked> {
  if (deps.signal.aborted) return { text: SKIP_STOPPED };
  if (deps.steering?.paused) return { text: NOT_ASKED_PAUSED };
  return askUser(call, task.asked, {
    asker: deps.asker,
    runner: deps.runner,
    signal: deps.signal,
    ...(deps.trace ? { trace: deps.trace } : {}),
  });
}

/** The result the model sees for its note. */
function takeNote(call: ToolCall, turn: number, trace: TraceSink | undefined): string {
  const note = parseNote(call);
  trace?.({
    type: "note",
    data: { turn, callId: call.id, ok: note.ok },
    ...(note.ok ? { content: { note: note.value } } : {}),
  });
  return note.ok ? NOTED : `error: ${note.message}`;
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
  // A sent input whose result shows the whole window, read afterwards, shows earlier unclear
  // effects there as well as a read would (a Send click after a dropped paste, 2026-12-27).
  if (result.kind === "observed" || (result.kind === "sent" && showsWholeWindow(result.text))) {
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
  trimHistory(task, deps);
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
