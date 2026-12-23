/**
 * Pausing a run and changing its instructions. Separate from Stop: a pause cuts only the
 * current reply, so the conversation, the selected window, and allowances survive.
 */

/** Why a reply's stream was aborted; lets the loop tell a pause from a failure. */
export class ReplyPaused extends Error {
  constructor() {
    super("The user paused the run.");
  }
}

type Pause = { answer: Promise<string | null>; give: (instruction: string | null) => void };

export class Steering {
  private reply = new AbortController();
  private pause: Pause | null = null;
  private closed = false;

  /** From the request until the loop has taken the user's answer. */
  get paused(): boolean {
    return this.pause !== null;
  }

  /** False once the run is only writing its closing summary: there is no plan left to change. */
  get open(): boolean {
    return !this.closed;
  }

  /** Aborts the current model reply. Actions never listen to it, so none is cut midway. */
  get signal(): AbortSignal {
    return this.reply.signal;
  }

  request(): void {
    if (this.closed) throw new Error("Kestrel is already finishing this run.");
    if (this.pause) return;
    let give: Pause["give"] = () => undefined;
    const answer = new Promise<string | null>((resolve) => {
      give = resolve;
    });
    this.pause = { answer, give };
    this.reply.abort(new ReplyPaused());
  }

  /** Ends the pause with a new instruction, or with null to carry on with the same task. */
  resume(instruction: string | null): void {
    this.pause?.give(instruction);
  }

  close(): void {
    this.closed = true;
  }

  /** The loop waits here while paused: no polling, no model request. Rejects on Stop. */
  async wait(stop: AbortSignal): Promise<string | null> {
    if (!this.pause) return null;
    const instruction = await orStopped(this.pause.answer, stop);
    this.pause = null;
    this.reply = new AbortController();
    return instruction;
  }
}

async function orStopped<T>(answer: Promise<T>, stop: AbortSignal): Promise<T> {
  stop.throwIfAborted();
  let onStop = (): void => undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    onStop = () => {
      reject(new Error("The run was stopped."));
    };
    stop.addEventListener("abort", onStop, { once: true });
  });
  try {
    return await Promise.race([answer, stopped]);
  } finally {
    stop.removeEventListener("abort", onStop);
  }
}
