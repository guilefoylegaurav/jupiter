import { randomUUID } from "node:crypto";

import { runTask } from "../agent/loop.js";
import type { LoopEvent, TaskEnd } from "../agent/models.js";
import { HelperError } from "../helper/models.js";
import { HelperProcess } from "../helper/process.js";
import { geminiClient } from "../model/gemini.js";
import type { PermissionMode } from "../policy/models.js";
import { HelperRunner, type Approval, type AskUser } from "../runner/runner.js";
import type { UiCommand, UiState, UiTarget, UiView } from "../ui/models.js";
import { currentWindow } from "./current-window.js";
import { validateTarget } from "./targets.js";

type Options = {
  helperPath: string | undefined;
  apiKey: string;
  model: string;
  mode: PermissionMode;
  onChange: (state: UiState) => void;
};

type ActiveRun = {
  id: string;
  target: UiTarget;
  stop: AbortController;
  sent: boolean;
  uncertain: boolean;
  dispatching: boolean;
};

type PendingApproval = {
  id: string;
  runId: string;
  canAllowApp: boolean;
  settle: (choice: Approval) => void;
};

/** Owns the overlay's helper, run, and pending decision; the renderer is a projection. */
export class OverlaySession {
  private state: UiState;
  private helper: HelperProcess | null = null;
  private run: ActiveRun | null = null;
  private approval: PendingApproval | null = null;
  private work: Promise<void> | null = null;
  private captureWork: Promise<void> | null = null;
  private captureStop: AbortController | null = null;
  private readonly shutdown = new AbortController();

  constructor(private readonly options: Options) {
    this.state = {
      revision: 0,
      view: { kind: "rest" },
      target: null,
      capturingTarget: false,
      issue: null,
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
    if (command.type === "approve") {
      const pending = this.approval;
      if (!pending || pending.runId !== command.runId || pending.id !== command.approvalId) {
        throw new Error("That decision is no longer pending.");
      }
      if (command.choice === "app" && !pending.canAllowApp) {
        throw new Error("This action requires one-time approval.");
      }
      pending.settle(command.choice);
      return;
    }
    if (this.run) throw new Error("Stop the current run and wait for it to finish first.");

    switch (command.type) {
      case "open":
      case "new-run":
        if (this.state.view.kind === "input") throw new Error("Command input is already open.");
        await this.openInput();
        return;
      case "collapse":
        this.captureStop?.abort();
        this.update({ view: { kind: "rest" }, target: null, issue: null, capturingTarget: false });
        return;
      case "retry-target":
        if (this.state.view.kind !== "input") throw new Error("Open command input first.");
        await this.openInput();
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
    run.stop.abort();
    this.update({
      view: {
        kind: "acting",
        runId: run.id,
        target: run.target,
        label: "Stopping…",
        stopping: true,
      },
    });
  }

  async close(): Promise<void> {
    this.shutdown.abort();
    this.captureStop?.abort();
    this.stop();
    await this.work;
    await this.captureWork;
    await this.helper?.stop();
    this.helper = null;
  }

  private update(patch: Partial<Omit<UiState, "revision">>): void {
    this.state = { ...this.state, ...patch, revision: this.state.revision + 1 };
    this.options.onChange(this.state);
  }

  private async getHelper(): Promise<HelperProcess> {
    if (this.helper) return this.helper;
    if (!this.options.helperPath) {
      throw new Error("Set KESTREL_HELPER to the hush-helper binary, then restart Kestrel.");
    }
    const helper = new HelperProcess(this.options.helperPath);
    try {
      await helper.start();
    } catch (error) {
      await helper.stop();
      throw error;
    }
    this.helper = helper;
    return helper;
  }

  private async openInput(): Promise<void> {
    if (this.captureWork) throw new Error("Current-window capture is already in progress.");
    const stop = new AbortController();
    this.captureStop = stop;
    this.update({
      view: { kind: "input" },
      target: null,
      capturingTarget: true,
      issue: null,
      inputTokens: null,
    });
    this.captureWork = this.captureCurrentWindow(
      AbortSignal.any([stop.signal, this.shutdown.signal]),
    );
    try {
      await this.captureWork;
    } finally {
      this.captureStop = null;
      this.captureWork = null;
      if (!stop.signal.aborted && !this.shutdown.signal.aborted) {
        this.update({ capturingTarget: false });
      }
    }
  }

  private async captureCurrentWindow(signal: AbortSignal): Promise<void> {
    try {
      const target = await currentWindow(signal);
      const helper = await this.getHelper();
      await validateTarget(helper, target, signal);
      const confirmed = await currentWindow(signal);
      if (
        target.pid !== confirmed.pid ||
        target.window !== confirmed.window ||
        target.title !== confirmed.title ||
        target.app !== confirmed.app
      ) {
        throw new Error(
          "The current window changed while opening Kestrel. Return to your app and retry.",
        );
      }
      signal.throwIfAborted();
      this.update({ target });
    } catch (error) {
      if (signal.aborted) return;
      const permission = error instanceof HelperError && error.failure.kind === "permission";
      this.update({
        target: null,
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
    if (this.state.view.kind !== "input") throw new Error("Open a new run first.");
    if (this.state.capturingTarget) throw new Error("Wait for current-window capture to finish.");
    if (!this.options.apiKey) {
      throw new Error("Set GOOGLE_GENERATIVE_AI_API_KEY in .env, then restart Kestrel.");
    }
    const target = this.state.target;
    if (!target) throw new Error("No current window was captured. Return to your app and retry.");
    const run: ActiveRun = {
      id: randomUUID(),
      target,
      stop: new AbortController(),
      sent: false,
      uncertain: false,
      dispatching: false,
    };
    this.run = run;
    this.update({ issue: null, inputTokens: null });
    this.progress(run, `Reading ${target.app}`);
    this.work = this.execute(run, text);
  }

  private async execute(run: ActiveRun, text: string): Promise<void> {
    try {
      const helper = await this.getHelper();
      await validateTarget(helper, run.target, run.stop.signal);
      run.stop.signal.throwIfAborted();
      const end = await runTask(text, {
        model: geminiClient({ apiKey: this.options.apiKey, model: this.options.model }),
        runner: new HelperRunner({
          helper,
          target: run.target,
          mode: this.options.mode,
          ask: this.ask(run),
          onProgress: (progress) => {
            if (progress.stage === "dispatch") run.dispatching = true;
            this.progress(run, progress.label);
          },
        }),
        signal: run.stop.signal,
        onEvent: (event) => {
          this.event(run, event);
        },
      });
      this.update({ view: resultView(run, end) });
    } catch (error) {
      run.uncertain ||= run.dispatching;
      const message = run.stop.signal.aborted
        ? stoppedMessage(run)
        : `${describe(error)}${
            run.uncertain
              ? " An input may or may not have landed; inspect the app before trying again."
              : run.sent
                ? " Earlier inputs may already have changed the app."
                : ""
          }`;
      this.update({
        view: {
          kind: "result",
          outcome: run.uncertain ? "uncertain" : run.stop.signal.aborted ? "stopped" : "failed",
          target: run.target,
          message,
        },
      });
    } finally {
      this.run = null;
      this.work = null;
    }
  }

  private progress(run: ActiveRun, label: string): void {
    if (this.run !== run || run.stop.signal.aborted) return;
    this.update({
      view: { kind: "acting", runId: run.id, target: run.target, label, stopping: false },
    });
  }

  private event(run: ActiveRun, event: LoopEvent): void {
    if (event.type === "planning") this.progress(run, "Planning next steps");
    if (event.type === "usage") this.update({ inputTokens: event.usage.inputTokens });
    if (event.type === "action") {
      run.dispatching = false;
      if (event.result.kind === "sent") {
        run.sent = true;
        run.uncertain ||= event.result.delivery === "uncertain";
      }
    }
  }

  private ask(run: ActiveRun): AskUser {
    return (question, signal, { canAllowApp }) => {
      signal.throwIfAborted();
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
          canAllowApp,
          settle: (choice) => {
            cleanup();
            this.progress(run, choice === "no" ? "Action denied" : "Permission granted");
            resolve(choice);
          },
        };
        signal.addEventListener("abort", abort, { once: true });
        this.update({
          view: {
            kind: "approval",
            runId: run.id,
            target: run.target,
            approvalId: id,
            question,
            canAllowApp,
          },
        });
      });
    };
  }
}

function resultView(run: ActiveRun, end: TaskEnd): UiView {
  if (end.status === "stopped") {
    return {
      kind: "result",
      outcome: run.uncertain ? "uncertain" : "stopped",
      message: stoppedMessage(run),
      target: run.target,
    };
  }
  return {
    kind: "result",
    outcome: end.status === "failed" ? "failed" : end.outcome,
    message: end.status === "failed" ? end.reason : end.summary,
    target: run.target,
  };
}

function stoppedMessage(run: ActiveRun): string {
  if (run.uncertain)
    return "Stopped. An input may or may not have landed. Inspect the app before trying again.";
  if (run.sent)
    return "Stopped. Earlier inputs were delivered; their intended outcome may not be verified. Nothing was undone.";
  return "Stopped. No input was delivered.";
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : "Something went wrong.";
}
