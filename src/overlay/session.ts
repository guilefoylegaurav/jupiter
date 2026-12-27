import { randomUUID } from "node:crypto";

import { runTask } from "../agent/loop.js";
import type { Answer, Asker, LoopEvent, TaskEnd } from "../agent/models.js";
import { Steering } from "../agent/steering.js";
import { DesktopRunner } from "../desktop/runner.js";
import { setting } from "../env.js";
import { HelperError } from "../helper/models.js";
import { helperPath } from "../helper/path.js";
import { HelperProcess } from "../helper/process.js";
import { geminiClient } from "../model/gemini.js";
import type { PermissionMode } from "../policy/models.js";
import type { Approval, AskUser } from "../runner/models.js";
import { errorText, traceModel, traceRunner } from "../trace/instrument.js";
import type { TraceEvent } from "../trace/models.js";
import { RunTrace } from "../trace/record.js";
import type { Activity, Heard, UiCommand, UiState, UiTarget, UiView } from "../ui/models.js";
import type { SpokenRequest, Trigger } from "../voice/models.js";
import { VoiceInput } from "../voice/voice-input.js";
import { currentWindow } from "./current-window.js";
import { isStop, replyTo, UNHEARD, type RunTurn, type SpokenReply } from "./spoken.js";

/** Long enough to read; it must not hide a run's status or stay beside the resting bubble. */
const VOICE_ISSUE_MS = 15_000;
/**
 * A new card, or a result, listens only after this long and then a quiet gap: chunks still
 * queued from the renderer were spoken before it appeared, and speech spanning the start is
 * dropped whole, so the end of "don't allow" cannot approve, and the end of a steer said as
 * the run finished cannot start a new run. Too short to matter: the card must be read first.
 */
const CARD_ARMING_MS = 500;
const CARD_QUIET_MS = 300;

type Options = {
  apiKey: string;
  model: string;
  mode: PermissionMode;
  onChange: (state: UiState) => void;
  /** Asks macOS if needed. Called once, when the overlay starts the microphone. */
  allowMicrophone: () => Promise<boolean>;
};

type ActiveRun = {
  id: string;
  request: string;
  runner: DesktopRunner;
  stop: AbortController;
  steering: Steering;
  sent: boolean;
  uncertain: boolean;
  dispatching: boolean;
  trace: RunTrace | null;
};

type PendingApproval = {
  id: string;
  runId: string;
  oneTimeOnly: boolean;
  settle: (choice: Approval) => void;
};

type PendingQuestion = {
  id: string;
  runId: string;
  settle: (answer: Answer) => void;
};

/** A spoken request needs the wake word, except on a result; nothing said in a run does. */
type Turn = { kind: "request" } | RunTurn;
type Expected = { trigger: Trigger; turn: Turn };

/** Owns the overlay's helper, run, and pending decision; the renderer is a projection. */
export class OverlaySession {
  private state: UiState;
  private helper: HelperProcess | null = null;
  private run: ActiveRun | null = null;
  private approval: PendingApproval | null = null;
  private question: PendingQuestion | null = null;
  private work: Promise<void> | null = null;
  private contextWork: Promise<void> | null = null;
  private contextStop: AbortController | null = null;
  private focusHint: UiTarget | null = null;
  private voice: VoiceInput | null = null;
  /** Desktop setup for the request being spoken; null once it is sent or dropped. */
  private spokenSetup: Promise<void> | null = null;
  private voiceIssueTimer: NodeJS.Timeout | undefined;
  /** What the turn being spoken is for, fixed when it starts; null when none is. */
  private turn: Turn | null = null;
  /** The decision audio is being collected for; a change forgets everything heard. */
  private heardFor: string | null = null;
  private heardSince = 0;
  /** A card's or result's listening has passed its arming wait. */
  private armed = false;
  /** Words from a finished turn, kept because the user went on talking about the same thing. */
  private earlier: { key: string; text: string } | null = null;
  /** Counts the run's resumes, so a turn belongs to one pause only. */
  private pauseNumber = 0;
  /** A spoken instruction waiting for the paused run to be ready to take it. */
  private spokenSteer: { runId: string; pause: number; text: string | null } | null = null;
  private readonly shutdown = new AbortController();

  constructor(private readonly options: Options) {
    this.state = {
      revision: 0,
      view: { kind: "rest" },
      preparingContext: false,
      desktopReady: false,
      issue: null,
      microphone: "off",
      microphoneIssue: null,
      voiceIssue: null,
      modelConfigured: options.apiKey !== "",
      inputTokens: null,
    };
  }

  get snapshot(): UiState {
    return this.state;
  }

  async command(command: Exclude<UiCommand, { type: "quit" | "request-access" }>): Promise<void> {
    if (this.shutdown.signal.aborted) throw new Error("Jupiter is closing.");
    if (command.type === "stop") {
      if (this.run?.id !== command.runId) throw new Error("That run is no longer active.");
      this.stop();
      return;
    }
    if (command.type === "pause") {
      this.pause(command.runId, false);
      return;
    }
    if (command.type === "steer") {
      this.steer(command.runId, command.text);
      return;
    }
    if (command.type === "approve") {
      const pending = this.approval;
      if (!pending || pending.runId !== command.runId || pending.id !== command.approvalId) {
        throw new Error("That decision is no longer pending.");
      }
      if (command.choice === "app" && pending.oneTimeOnly) {
        throw new Error("This action requires one-time approval.");
      }
      pending.settle(command.choice);
      return;
    }
    if (command.type === "answer") {
      const pending = this.question;
      if (!pending || pending.runId !== command.runId || pending.id !== command.questionId) {
        throw new Error("That question is no longer pending.");
      }
      pending.settle(command.answer);
      return;
    }
    if (command.type === "dismiss") {
      // A late timer or click must not cancel the request spoken after this result.
      const { view } = this.state;
      if (view.kind === "result" && view.runId === command.runId) this.toRest();
      return;
    }
    if (command.type === "microphone-failed") {
      this.stopMicrophone("The microphone isn’t available. Check it, then restart Jupiter.");
      return;
    }
    if (this.run) throw new Error("Stop the current run and wait for it to finish first.");

    switch (command.type) {
      case "open":
        if (this.state.view.kind === "input") throw new Error("Command input is already open.");
        if (this.state.view.kind === "listening") throw new Error("Cancel listening first.");
        await this.openInput({ kind: "input", draft: "" });
        return;
      case "collapse":
        this.toRest();
        return;
      case "retry-access":
        if (this.state.view.kind !== "input") throw new Error("Open command input first.");
        await this.openInput(this.state.view);
        return;
      case "submit":
        this.submit(command.text);
        return;
    }
  }

  permissionRequested(trusted: boolean): void {
    this.update({
      issue: {
        kind: "permission",
        message: trusted
          ? "macOS reports controller access, but the helper still needs verification. Return to your intended app, then retry."
          : "Access requested. If no prompt appears, open System Settings → Privacy & Security → System & App Protection Override → + → Recently Requested. Approve the controller shown there for your target app, return to that app, then retry.",
      },
    });
  }

  stop(): void {
    const run = this.run;
    if (!run) return;
    run.trace?.record({ type: "run.stop" });
    run.stop.abort();
    this.update({ view: actingView(run, { kind: "stopping" }) });
  }

  /** The loop reports when nothing is running any more; until then the view is not ready. */
  private pause(runId: string, spoken: boolean): void {
    const run = this.run;
    const { view } = this.state;
    if (run?.id !== runId || (view.kind !== "acting" && view.kind !== "approval")) {
      throw new Error("That run is no longer active.");
    }
    if (run.stop.signal.aborted) throw new Error("That run is already stopping.");
    run.steering.request();
    this.update({
      view: { kind: "paused", runId, ready: false, request: run.request, spoken, heard: null },
    });
    this.approval?.settle("steered");
  }

  private steer(runId: string, text: string | null): void {
    const run = this.run;
    const { view } = this.state;
    if (run?.id !== runId || view.kind !== "paused" || !view.ready) {
      throw new Error("Jupiter is not paused.");
    }
    this.resumeRun(run, text);
  }

  /** Ends this pause: a turn heard for it is dropped, and no later reply can act on it. */
  private resumeRun(run: ActiveRun, instruction: string | null): void {
    this.pauseNumber += 1;
    this.spokenSteer = null;
    // Leaving the paused view releases the keyboard, which must happen before anything runs.
    this.update({ view: actingView(run, { kind: "thinking" }) });
    run.steering.resume(instruction);
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    this.stopMicrophone();
    this.contextStop?.abort();
    this.stop();
    await this.work;
    await this.contextWork;
    await this.helper?.stop();
    this.helper = null;
  }

  private update(patch: Partial<Omit<UiState, "revision">>): void {
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 };
    this.options.onChange(this.state);
    if (patch.voiceIssue === undefined) return;
    clearTimeout(this.voiceIssueTimer);
    if (patch.voiceIssue === null || this.shutdown.signal.aborted) return;
    this.voiceIssueTimer = setTimeout(() => {
      this.update({ voiceIssue: null });
    }, VOICE_ISSUE_MS);
  }

  private async getHelper(): Promise<HelperProcess> {
    if (this.helper) return this.helper;
    const helper = new HelperProcess(helperPath());
    try {
      await helper.start();
    } catch (error) {
      await helper.stop();
      throw error;
    }
    this.helper = helper;
    return helper;
  }

  /**
   * Also how a result is dismissed. A run's history, inventory references, selection and
   * allowances ended with its loop and runner; this drops what the session kept beside them.
   */
  private toRest(voiceIssue: string | null = null): void {
    this.contextStop?.abort();
    this.focusHint = null;
    this.spokenSetup = null;
    this.turn = null;
    this.earlier = null;
    this.voice?.reset();
    this.update({
      view: { kind: "rest" },
      issue: null,
      voiceIssue,
      preparingContext: false,
      desktopReady: false,
      inputTokens: null,
    });
  }

  /**
   * Called once when the overlay is shown; there is no control to retry, so a failure leaves it
   * off with a message saying what to fix before restarting. Never rejects.
   */
  async startMicrophone(): Promise<void> {
    if (this.state.microphone !== "off") return;
    this.update({ microphone: "starting", microphoneIssue: null, voiceIssue: null });
    let voice: VoiceInput | null = null;
    try {
      voice = await VoiceInput.open(this.options.apiKey, {
        onStart: () => {
          this.startTurn();
        },
        onTranscript: (transcript) => {
          const { view } = this.state;
          if (!this.turnIsCurrent()) return;
          if (this.turn?.kind === "request") {
            if (view.kind === "listening") this.update({ view: { ...view, transcript } });
            return;
          }
          this.hear({ transcript: joined(this.earlier?.text, transcript), ended: false });
        },
        onRequest: (request, held) => {
          const turn = this.turn;
          this.turn = null;
          if (turn?.kind === "request") void this.spoken(request);
          else if (turn) this.replySpoken(turn, request, held);
        },
        onFailure: (message, held) => {
          const turn = this.turn;
          this.turn = null;
          if (turn?.kind === "request") {
            this.toRest(message);
            return;
          }
          // Audio held for a decision that has gone must not reach the next one.
          if (!turn || !this.isCurrent(turn)) return;
          // The run stays as it is, and a decision taken before this is dropped with it.
          this.spokenSteer = null;
          this.earlier = null;
          this.hear(null);
          this.update({ voiceIssue: message });
          this.replay(held);
        },
      });
      if (!(await this.options.allowMicrophone())) {
        throw new Error(
          "macOS blocked the microphone. Allow it for Jupiter, or the app that started it, in Privacy & Security, then restart Jupiter.",
        );
      }
      this.shutdown.signal.throwIfAborted();
      this.voice = voice;
      this.update({ microphone: "on" });
    } catch (error) {
      voice?.close();
      const reason = describe(error);
      this.update({ microphone: "off", microphoneIssue: reason, voiceIssue: reason });
    }
  }

  /**
   * Turning it off also drops a request that is still being spoken or transcribed. A reason
   * is shown once beside the bubble and kept for the text box until restart.
   */
  private stopMicrophone(reason: string | null = null): void {
    // Still starting: nothing is captured yet, and starting checks for shutdown before turning on.
    if (!this.voice) return;
    if (this.state.view.kind === "listening") this.toRest();
    this.voice.close();
    this.voice = null;
    this.turn = null;
    this.heardFor = null;
    this.earlier = null;
    this.hear(null);
    this.update({ microphone: "off", microphoneIssue: reason, voiceIssue: reason });
  }

  /** Sound collected for one decision never answers another, even before a turn starts. */
  audio(chunk: Float32Array): void {
    if (!this.voice) return;
    const expected = this.expected();
    const key = expected ? turnKey(expected.turn) : null;
    if (key !== this.heardFor) {
      this.heardFor = key;
      this.heardSince = Date.now();
      this.armed = false;
      this.turn = null;
      this.earlier = null;
      this.voice.reset();
    }
    if (!expected) return;
    // A card, or the result's new request, starts on sound alone; an interruption must not wait.
    const card = expected.trigger === "speech" && expected.turn.kind !== "steer";
    if (card && !this.armed) {
      this.voice.push(chunk, "hold");
      this.armed =
        Date.now() - this.heardSince >= CARD_ARMING_MS && this.voice.quietFor(CARD_QUIET_MS);
      return;
    }
    this.voice.push(chunk, expected.trigger);
  }

  /**
   * What speech would be for now. Only rest needs the wake word: anything said to a result
   * is a new request. Both keep the "request" key, so listening that began on the result
   * goes on when the result gives way to the listening view.
   */
  private expected(): Expected | null {
    const { view } = this.state;
    const speech = (turn: Turn): Expected => ({ trigger: "speech", turn });
    const pause = this.pauseNumber;
    switch (view.kind) {
      case "rest":
        return this.run || this.contextWork
          ? null
          : { trigger: "wake-word", turn: { kind: "request" } };
      case "result":
        return this.run || this.contextWork ? null : speech({ kind: "request" });
      case "listening":
        return { trigger: "wake-word", turn: { kind: "request" } };
      case "acting":
        // Speaking interrupts; not while stopping or writing the closing summary.
        return view.canPause && this.run?.steering.open
          ? speech({ kind: "steer", runId: view.runId, pause, resumeIfSilent: true })
          : null;
      case "paused":
        return speech({ kind: "steer", runId: view.runId, pause, resumeIfSilent: view.spoken });
      case "question":
        return speech({
          kind: "answer",
          runId: view.runId,
          questionId: view.questionId,
          options: view.question.options,
        });
      case "approval":
        return speech({
          kind: "approval",
          runId: view.runId,
          approvalId: view.approvalId,
          oneTimeOnly: view.request.oneTimeOnly,
        });
      case "input":
        return null;
    }
  }

  /** Called while the audio that began the turn is being pushed, so `expected` is current. */
  private startTurn(): void {
    const expected = this.expected();
    if (!expected) return;
    this.turn = expected.turn;
    if (expected.turn.kind === "request") {
      this.spokenSetup = this.openInput({ kind: "listening", transcript: "", ended: false });
      return;
    }
    // The next action is held from the first sound, before anything is understood.
    if (this.state.view.kind === "acting") this.pause(expected.turn.runId, true);
    this.hear({ transcript: this.earlier?.text ?? "", ended: false });
  }

  private hear(heard: Heard | null): void {
    const { view } = this.state;
    if (view.kind === "paused" || view.kind === "question" || view.kind === "approval") {
      this.update({ view: { ...view, heard } });
    }
  }

  /** Whether a turn is for the decision the view shows now; audio may not have caught up yet. */
  private isCurrent(turn: Turn): boolean {
    const expected = this.expected();
    return expected !== null && turnKey(expected.turn) === turnKey(turn);
  }

  private turnIsCurrent(): boolean {
    return this.turn !== null && this.isCurrent(this.turn);
  }

  /** Speech that has begun becomes a turn now, so nothing is decided before it is heard. */
  private hearFollowUp(): void {
    if (this.turn === null && this.voice?.speaking) this.voice.listenNow();
  }

  /** Audio held while a transcript was awaited goes through the usual routing. */
  private replay(held: Float32Array[]): void {
    for (const chunk of held) this.audio(chunk);
  }

  /**
   * "Stop" acts at once. Otherwise anything said while this was transcribed is heard first,
   * and if it began another turn, both are acted on together when that one ends.
   */
  private replySpoken(turn: RunTurn, { text, ended }: SpokenRequest, held: Float32Array[]): void {
    const key = turnKey(turn);
    // Checked against the view now: a click may have settled it before any audio arrived.
    if (!this.isCurrent(turn)) return;
    if (isStop(text)) {
      this.stop();
      return;
    }
    if (ended === "limit") {
      this.spokenSteer = null;
      this.earlier = null;
      this.hear(null);
      this.update({ voiceIssue: "That was long. Say it again, more briefly." });
      this.replay(held);
      return;
    }
    // Approval comes from one utterance alone: an earlier "allow" never outlasts a correction.
    const approval = turn.kind === "approval";
    const waiting =
      turn.kind === "steer" && this.spokenSteer?.pause === turn.pause
        ? this.spokenSteer.text
        : null;
    const hadEarlier =
      this.earlier?.key === key ||
      (turn.kind === "steer" && this.spokenSteer?.pause === turn.pause);
    const before = this.earlier?.key === key ? this.earlier.text : waiting;
    this.earlier = null;
    if (hadEarlier && text.trim() === "") {
      // A follow-up without words may have been "stop": the earlier decision does not stand.
      this.spokenSteer = null;
      this.actOn(turn, { kind: "again", hint: UNHEARD }, "");
      return;
    }
    const said = approval ? text.trim() : joined(before, text);
    this.replay(held);
    this.hearFollowUp();
    if (approval && this.turn !== null) {
      // The follow-up decides; until it ends nothing is approved or refused.
      this.hear(null);
      return;
    }
    if (this.turn) {
      if (said !== "") this.earlier = { key, text: said };
      this.hear({ transcript: said, ended: false });
      return;
    }
    const silent = ended === "nothing-said" && said === "";
    this.actOn(turn, replyTo(turn, { text: said, silent }), said);
  }

  /** Decisions go through the same checks as clicks, so a settled card cannot be answered. */
  private actOn(turn: RunTurn, reply: SpokenReply, said: string): void {
    const failed = (error: unknown): void => {
      this.hear(null);
      this.update({ voiceIssue: describe(error) });
    };
    try {
      switch (reply.kind) {
        case "stop":
          this.stop();
          return;
        case "again":
          this.hear(null);
          if (reply.hint) this.update({ voiceIssue: reply.hint });
          // Unclear speech must not let a decided resume go ahead.
          if (this.spokenSteer?.text === null) this.spokenSteer = null;
          // Saying nothing for the next 6 s still carries on, as after any interruption.
          if (turn.kind === "steer" && turn.resumeIfSilent && reply.hint) this.voice?.listenNow();
          return;
        case "steer":
          this.steerSpoken(turn.runId, reply.text, said);
          return;
        case "answer":
          if (turn.kind !== "answer") return;
          this.command({
            type: "answer",
            runId: turn.runId,
            questionId: turn.questionId,
            answer: reply.answer,
          }).catch(failed);
          return;
        case "approve":
          if (turn.kind !== "approval") return;
          this.command({
            type: "approve",
            runId: turn.runId,
            approvalId: turn.approvalId,
            choice: reply.choice,
          }).catch(failed);
          return;
      }
    } catch (error) {
      failed(error);
    }
  }

  /** From a card the step is not taken, like "Change something". */
  private steerSpoken(runId: string, instruction: string | null, said: string): void {
    if (this.state.view.kind === "approval") this.pause(runId, true);
    const { view } = this.state;
    const run = this.run;
    if (view.kind !== "paused" || run?.id !== runId) return;
    if (view.ready) {
      this.resumeRun(run, instruction);
      return;
    }
    this.spokenSteer = { runId, pause: this.pauseNumber, text: instruction };
    this.update({ view: { ...view, heard: { transcript: said, ended: true } } });
  }

  /** The transcript can arrive before desktop setup ends; it then waits, visibly. */
  private async spoken({ text, ended }: SpokenRequest): Promise<void> {
    const setup = this.spokenSetup;
    if (!setup || text === "") {
      this.toRest();
      return;
    }
    this.update({ view: { kind: "listening", transcript: text, ended: true } });
    await setup;
    // Cancelled, or the microphone turned off, while waiting.
    if (this.spokenSetup !== setup) return;
    this.spokenSetup = null;
    try {
      if (ended === "limit")
        throw new Error("That was a long request. Check the text before sending it.");
      this.submit(text);
    } catch (error) {
      this.update({
        view: { kind: "input", draft: text },
        issue: this.state.issue ?? { kind: "notice", message: describe(error) },
      });
    }
  }

  /** The view stays a text box or a listening bubble while the desktop is prepared. */
  private async openInput(view: Extract<UiView, { kind: "input" | "listening" }>): Promise<void> {
    if (this.contextWork) throw new Error("Desktop setup is already in progress.");
    const stop = new AbortController();
    this.contextStop = stop;
    this.focusHint = null;
    this.update({
      view,
      preparingContext: true,
      desktopReady: false,
      issue: null,
      voiceIssue: null,
      inputTokens: null,
    });
    this.contextWork = this.prepareContext(AbortSignal.any([stop.signal, this.shutdown.signal]));
    try {
      await this.contextWork;
    } finally {
      this.contextStop = null;
      this.contextWork = null;
      if (!stop.signal.aborted && !this.shutdown.signal.aborted) {
        this.update({ preparingContext: false });
      }
    }
  }

  private async prepareContext(signal: AbortSignal): Promise<void> {
    try {
      const target = await currentWindow(signal);
      await this.getHelper();
      const confirmed = await currentWindow(signal);
      const unchanged =
        target !== null &&
        confirmed !== null &&
        target.pid === confirmed.pid &&
        target.window === confirmed.window &&
        target.title === confirmed.title &&
        target.app === confirmed.app;
      signal.throwIfAborted();
      // Focus is only a hint. Discovery must still work when no current window exists
      // or the user changed focus while opening input.
      this.focusHint = unchanged ? target : null;
      this.update({ desktopReady: true });
    } catch (error) {
      if (signal.aborted) return;
      const permission = error instanceof HelperError && error.failure.kind === "permission";
      this.update({
        desktopReady: false,
        issue: permission
          ? {
              kind: "permission",
              message:
                "macOS app-control permission is missing. Request access, approve the controller shown by macOS, then return to your intended app and retry.",
            }
          : { kind: "error", message: describe(error) },
      });
    }
  }

  private submit(text: string): void {
    const { kind } = this.state.view;
    if (kind !== "input" && kind !== "listening") throw new Error("Open a new run first.");
    if (this.state.preparingContext) throw new Error("Wait for desktop setup to finish.");
    if (!this.options.apiKey) {
      throw new Error("Set GOOGLE_GENERATIVE_AI_API_KEY in .env, then restart Jupiter.");
    }
    const helper = this.helper;
    if (!this.state.desktopReady || !helper)
      throw new Error("Desktop access is not ready. Retry setup.");
    const steering = new Steering();
    const run: ActiveRun = {
      id: randomUUID(),
      request: text,
      steering,
      runner: new DesktopRunner({
        helper,
        focus: this.focusHint,
        mode: this.options.mode,
        ask: (request, signal) => this.ask(run)(request, signal),
        isPaused: () => steering.paused,
        ...(setting("TRACE") === "1"
          ? { trace: (event: TraceEvent) => run.trace?.record(event) }
          : {}),
        onProgress: (progress) => {
          // Opening an app is an external side effect, like input: interruption makes it uncertain.
          if (progress.stage === "dispatch" || progress.stage === "opening") run.dispatching = true;
          this.progress(run, progress.activity);
        },
      }),
      stop: new AbortController(),
      sent: false,
      uncertain: false,
      dispatching: false,
      trace: null,
    };
    this.focusHint = null;
    this.run = run;
    this.update({ issue: null, inputTokens: null });
    this.progress(run, { kind: "looking" });
    this.work = this.execute(run, text);
  }

  private async execute(run: ActiveRun, text: string): Promise<void> {
    try {
      const view = await this.outcome(run, text);
      // Saving a recording can take a while, and there is nothing left to pause.
      run.steering.close();
      if (this.state.view.kind === "acting") {
        this.update({ view: { ...this.state.view, canPause: false } });
      }
      const notes = await run.runner.finish();
      const message = [view.message, ...notes].join("\n");
      this.update({ view: { ...view, message } });
    } finally {
      await run.trace?.close();
      this.spokenSteer = null;
      this.run = null;
      this.work = null;
    }
  }

  /** Runs the task to its end and says how it ended, whatever went wrong. */
  private async outcome(run: ActiveRun, text: string): Promise<ResultView> {
    try {
      run.trace = await RunTrace.open({
        model: this.options.model,
        mode: this.options.mode,
        request: text,
        runId: run.id,
      });
      run.stop.signal.throwIfAborted();
      const trace = run.trace?.record;
      const end = await runTask(text, {
        model: traceModel(
          geminiClient({ apiKey: this.options.apiKey, model: this.options.model }),
          trace,
        ),
        runner: traceRunner(run.runner, trace),
        ...(trace ? { trace } : {}),
        signal: run.stop.signal,
        steering: run.steering,
        asker: this.asker(run),
        onEvent: (event) => {
          this.event(run, event);
        },
      });
      // Stop can abort the app opener mid-request; the loop then ends as stopped, not thrown.
      if (end.status === "stopped") run.uncertain ||= run.dispatching;
      run.trace?.end(end);
      return resultView(run, end);
    } catch (error) {
      run.trace?.record({
        type: "run.error",
        data: { stopped: run.stop.signal.aborted, dispatching: run.dispatching },
        content: errorText(error),
      });
      run.uncertain ||= run.dispatching;
      const message = run.stop.signal.aborted
        ? stoppedMessage(run)
        : `${describe(error)}${failureSuffix(run)}`;
      return {
        kind: "result",
        runId: run.id,
        outcome: run.uncertain ? "uncertain" : run.stop.signal.aborted ? "stopped" : "failed",
        target: targetForUi(run),
        message,
      };
    }
  }

  /** After Stop the "stopping" activity is final for this run; a pause keeps its own view. */
  private progress(run: ActiveRun, activity: Activity): void {
    if (this.run !== run || run.stop.signal.aborted || run.steering.paused) return;
    this.update({ view: actingView(run, activity) });
  }

  private event(run: ActiveRun, event: LoopEvent): void {
    run.trace?.loop(event);
    if (event.type === "planning") this.progress(run, { kind: "thinking" });
    if (event.type === "paused" && !run.stop.signal.aborted) this.pausedReady(run);
    if (event.type === "usage") this.update({ inputTokens: event.usage.inputTokens });
    if (event.type === "action") {
      run.dispatching = false;
      if (event.result.kind === "sent") {
        run.sent = true;
        run.uncertain ||= event.result.delivery === "uncertain";
      }
      if (event.result.kind === "context" && event.result.launch !== undefined) {
        run.sent = true;
        run.uncertain ||= event.result.launch === "uncertain";
      }
    }
  }

  /** Nothing is running any more: a spoken instruction already given is taken now. */
  private pausedReady(run: ActiveRun): void {
    const pending = this.spokenSteer;
    const current = pending?.runId === run.id && pending.pause === this.pauseNumber;
    // Newer speech is still being heard: it is joined to the decision, or replaces it.
    this.hearFollowUp();
    if (current && this.turn === null) {
      this.resumeRun(run, pending.text);
      return;
    }
    if (!current) this.spokenSteer = null;
    const { view } = this.state;
    const paused = view.kind === "paused" ? view : null;
    this.update({
      view: {
        kind: "paused",
        runId: run.id,
        ready: true,
        request: run.request,
        spoken: paused?.spoken ?? false,
        heard: paused?.heard ?? null,
      },
    });
  }

  private ask(run: ActiveRun): AskUser {
    return (request, signal) => {
      signal.throwIfAborted();
      if (run.steering.paused) return Promise.resolve("steered");
      return new Promise<Approval>((resolve, reject) => {
        const id = randomUUID();
        const cleanup = (): void => {
          signal.removeEventListener("abort", abort);
          this.approval = null;
        };
        const abort = (): void => {
          cleanup();
          reject(new Error("The run was stopped."));
        };
        this.approval = {
          id,
          runId: run.id,
          oneTimeOnly: request.oneTimeOnly,
          settle: (choice) => {
            cleanup();
            this.progress(run, { kind: "continuing", allowed: choice !== "no" });
            resolve(choice);
          },
        };
        signal.addEventListener("abort", abort, { once: true });
        this.update({
          view: { kind: "approval", runId: run.id, approvalId: id, request, heard: null },
        });
      });
    };
  }

  /** Settles only through the "answer" command; Stop rejects it. */
  private asker(run: ActiveRun): Asker {
    return (question, signal) =>
      new Promise<Answer>((resolve, reject) => {
        // An abort that already happened fires no event, so it is checked first.
        if (signal.aborted) {
          reject(new Error("The run was stopped."));
          return;
        }
        if (this.question) throw new Error("Another question is already waiting.");
        const id = randomUUID();
        const cleanup = (): void => {
          signal.removeEventListener("abort", abort);
          this.question = null;
        };
        const abort = (): void => {
          cleanup();
          reject(new Error("The run was stopped."));
        };
        this.question = {
          id,
          runId: run.id,
          settle: (answer) => {
            // Cleared first, so a repeated command finds nothing pending.
            cleanup();
            // Leaving the question view releases the keyboard before anything runs.
            this.progress(run, { kind: "thinking" });
            resolve(answer);
          },
        };
        signal.addEventListener("abort", abort, { once: true });
        this.update({
          view: {
            kind: "question",
            runId: run.id,
            questionId: id,
            question,
            request: run.request,
            heard: null,
          },
        });
      });
  }
}

/** Two turns are for the same thing when they would settle the same decision. */
function turnKey(turn: Turn): string {
  switch (turn.kind) {
    case "request":
      return "request";
    case "steer":
      return `steer:${turn.runId}:${String(turn.pause)}`;
    case "answer":
      return `answer:${turn.questionId}`;
    case "approval":
      return `approval:${turn.approvalId}`;
  }
}

function joined(before: string | null | undefined, text: string): string {
  return [before?.trim(), text.trim()].filter(Boolean).join(" ");
}

type ResultView = Extract<UiView, { kind: "result" }>;

function resultView(run: ActiveRun, end: TaskEnd): ResultView {
  if (end.status === "stopped") {
    return {
      kind: "result",
      runId: run.id,
      outcome: run.uncertain ? "uncertain" : "stopped",
      message: stoppedMessage(run),
      target: targetForUi(run),
    };
  }
  return {
    kind: "result",
    runId: run.id,
    outcome: end.status === "failed" ? "failed" : end.outcome,
    message: end.status === "failed" ? end.reason : end.summary,
    target: targetForUi(run),
  };
}

function actingView(run: ActiveRun, activity: Activity): UiView {
  const canPause = run.steering.open && !run.stop.signal.aborted;
  return { kind: "acting", runId: run.id, target: targetForUi(run), activity, canPause };
}

/** Renderer receives a projection, not the coordinator's internal app/permission identity. */
function targetForUi(run: ActiveRun): UiTarget | null {
  const target = run.runner.target;
  return target
    ? { pid: target.pid, window: target.window, app: target.app, title: target.title }
    : null;
}

function stoppedMessage(run: ActiveRun): string {
  if (run.uncertain)
    return "Stopped. The last step may or may not have happened. Check the app before trying again.";
  if (run.sent) return "Stopped. Steps already taken weren’t undone.";
  return "Stopped before doing anything.";
}

/** The delivery facts a failure must not hide. */
function failureSuffix(run: ActiveRun): string {
  if (run.uncertain)
    return " The last step may or may not have happened; check the app before trying again.";
  if (run.sent) return " Earlier steps may already have changed the app.";
  return "";
}

/** Our own errors are written as sentences; protocol and library details are not shown. */
const USER_FACING_SENTENCE = /^[A-Z][^\n]*[.!?]$/;

function describe(error: unknown): string {
  if (error instanceof HelperError) {
    if (error.failure.source === "transport")
      return "Jupiter lost contact with the app controller.";
    if (error.failure.kind === "permission") {
      return "macOS hasn’t allowed Jupiter to control this app.";
    }
    return "The app controller couldn’t complete that step.";
  }
  if (error instanceof Error && USER_FACING_SENTENCE.test(error.message)) return error.message;
  return "Something went wrong.";
}
