import { randomUUID } from "node:crypto";

import { runTask } from "../agent/loop.js";
import type { Answer, Asker, LoopEvent, TaskEnd } from "../agent/models.js";
import { Steering } from "../agent/steering.js";
import { DesktopRunner } from "../desktop/runner.js";
import { HelperError } from "../helper/models.js";
import { helperPath } from "../helper/path.js";
import { HelperProcess } from "../helper/process.js";
import { geminiClient } from "../model/gemini.js";
import type { PermissionMode } from "../policy/models.js";
import type { Approval, AskUser } from "../runner/models.js";
import { errorText, traceModel, traceRunner } from "../trace/instrument.js";
import type { TraceEvent } from "../trace/models.js";
import { RunTrace } from "../trace/record.js";
import type { Activity, UiCommand, UiState, UiTarget, UiView } from "../ui/models.js";
import type { SpokenRequest } from "../voice/models.js";
import { VoiceInput } from "../voice/voice-input.js";
import { currentWindow } from "./current-window.js";

/** Long enough to read; it must not hide a run's status or stay beside the resting bubble. */
const VOICE_ISSUE_MS = 15_000;

type Options = {
  apiKey: string;
  model: string;
  mode: PermissionMode;
  onChange: (state: UiState) => void;
  /** Asks macOS if needed. Called only after the user turns the microphone on. */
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
  private readonly shutdown = new AbortController();

  constructor(private readonly options: Options) {
    this.state = {
      revision: 0,
      view: { kind: "rest" },
      preparingContext: false,
      desktopReady: false,
      issue: null,
      microphone: "off",
      voiceIssue: null,
      modelConfigured: options.apiKey !== "",
      inputTokens: null,
    };
  }

  get snapshot(): UiState {
    return this.state;
  }

  async command(command: Exclude<UiCommand, { type: "quit" | "request-access" }>): Promise<void> {
    if (this.shutdown.signal.aborted) throw new Error("Kestrel is closing.");
    if (command.type === "stop") {
      if (this.run?.id !== command.runId) throw new Error("That run is no longer active.");
      this.stop();
      return;
    }
    if (command.type === "pause") {
      this.pause(command.runId);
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
    if (command.type === "microphone") {
      if (command.on) await this.startMicrophone();
      else this.stopMicrophone();
      return;
    }
    if (command.type === "microphone-failed") {
      this.stopMicrophone("The microphone isn’t available. Check it, then turn it on again.");
      return;
    }
    if (this.run) throw new Error("Stop the current run and wait for it to finish first.");

    switch (command.type) {
      case "open":
      case "new-run":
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
  private pause(runId: string): void {
    const run = this.run;
    const { view } = this.state;
    if (run?.id !== runId || (view.kind !== "acting" && view.kind !== "approval")) {
      throw new Error("That run is no longer active.");
    }
    if (run.stop.signal.aborted) throw new Error("That run is already stopping.");
    run.steering.request();
    this.update({ view: { kind: "paused", runId, ready: false, request: run.request } });
    this.approval?.settle("steered");
  }

  private steer(runId: string, text: string | null): void {
    const run = this.run;
    const { view } = this.state;
    if (run?.id !== runId || view.kind !== "paused" || !view.ready) {
      throw new Error("Kestrel is not paused.");
    }
    // Leaving the paused view releases the keyboard, which must happen before anything runs.
    this.update({ view: actingView(run, { kind: "thinking" }) });
    run.steering.resume(text);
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

  private toRest(voiceIssue: string | null = null): void {
    this.contextStop?.abort();
    this.focusHint = null;
    this.spokenSetup = null;
    this.voice?.reset();
    this.update({
      view: { kind: "rest" },
      issue: null,
      voiceIssue,
      preparingContext: false,
      desktopReady: false,
    });
  }

  private async startMicrophone(): Promise<void> {
    if (this.state.microphone !== "off") return;
    this.update({ microphone: "starting", voiceIssue: null });
    let voice: VoiceInput | null = null;
    try {
      voice = await VoiceInput.open(this.options.apiKey, {
        onWake: () => {
          this.spokenSetup = this.openInput({ kind: "listening", transcript: "", ended: false });
        },
        onTranscript: (transcript) => {
          const { view } = this.state;
          if (view.kind === "listening") this.update({ view: { ...view, transcript } });
        },
        onRequest: (request) => void this.spoken(request),
        onFailure: (message) => {
          this.toRest(message);
        },
      });
      if (!(await this.options.allowMicrophone())) {
        throw new Error(
          "macOS blocked the microphone. Allow it for Kestrel, or the app that started it, in Privacy & Security.",
        );
      }
      this.shutdown.signal.throwIfAborted();
      this.voice = voice;
      this.update({ microphone: "on" });
    } catch (error) {
      voice?.close();
      this.update({ microphone: "off", voiceIssue: describe(error) });
    }
  }

  /** Muting also drops a request that is still being spoken or transcribed. */
  private stopMicrophone(voiceIssue: string | null = null): void {
    // Still starting: nothing is captured yet, and the control waits for macOS's answer.
    if (!this.voice) return;
    if (this.state.view.kind === "listening") this.toRest();
    this.voice.close();
    this.voice = null;
    this.update({ microphone: "off", voiceIssue });
  }

  /** Audio counts only when a new run could start, or while a request is being spoken. */
  audio(chunk: Float32Array): void {
    if (!this.voice) return;
    const { kind } = this.state.view;
    const canWake = !this.run && !this.contextWork && (kind === "rest" || kind === "result");
    if (kind === "listening" || canWake) this.voice.push(chunk);
    else this.voice.reset();
  }

  /** The transcript can arrive before desktop setup ends; it then waits, visibly. */
  private async spoken({ text, cutOff }: SpokenRequest): Promise<void> {
    const setup = this.spokenSetup;
    if (!setup || text === "") {
      this.toRest();
      return;
    }
    this.update({ view: { kind: "listening", transcript: text, ended: true } });
    await setup;
    // Cancelled or muted while waiting.
    if (this.spokenSetup !== setup) return;
    this.spokenSetup = null;
    try {
      if (cutOff) throw new Error("That was a long request. Check the text before sending it.");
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
      throw new Error("Set GOOGLE_GENERATIVE_AI_API_KEY in .env, then restart Kestrel.");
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
        ...(process.env.KESTREL_TRACE === "1"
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
      this.update({ view: resultView(run, end) });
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
      this.update({
        view: {
          kind: "result",
          outcome: run.uncertain ? "uncertain" : run.stop.signal.aborted ? "stopped" : "failed",
          target: targetForUi(run),
          message,
        },
      });
    } finally {
      await run.trace?.close();
      this.run = null;
      this.work = null;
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
    if (event.type === "paused" && !run.stop.signal.aborted) {
      this.update({ view: { kind: "paused", runId: run.id, ready: true, request: run.request } });
    }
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
        this.update({ view: { kind: "approval", runId: run.id, approvalId: id, request } });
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
          view: { kind: "question", runId: run.id, questionId: id, question, request: run.request },
        });
      });
  }
}

function resultView(run: ActiveRun, end: TaskEnd): UiView {
  if (end.status === "stopped") {
    return {
      kind: "result",
      outcome: run.uncertain ? "uncertain" : "stopped",
      message: stoppedMessage(run),
      target: targetForUi(run),
    };
  }
  return {
    kind: "result",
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
      return "Kestrel lost contact with the app controller.";
    if (error.failure.kind === "permission") {
      return "macOS hasn’t allowed Kestrel to control this app.";
    }
    return "The app controller couldn’t complete that step.";
  }
  if (error instanceof Error && USER_FACING_SENTENCE.test(error.message)) return error.message;
  return "Something went wrong.";
}
