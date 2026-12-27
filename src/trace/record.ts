import { randomUUID } from "node:crypto";
import { createWriteStream, type WriteStream } from "node:fs";
import { mkdir } from "node:fs/promises";
import { resolve } from "node:path";
import { finished } from "node:stream/promises";

import type { LoopEvent, TaskEnd } from "../agent/models.js";
import { setting } from "../env.js";
import type { TraceEvent } from "./models.js";

/** Bound diagnostic buffering rather than slowing input/cancellation behind a disk write. */
const MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const FLUSH_TIMEOUT_MS = 2_000;

/** Owns one append-only local file. Recording failure never retries or changes an action. */
export class RunTrace {
  private readonly started = performance.now();
  private sequence = 0;
  private disabled = false;
  private closed = false;

  private constructor(
    readonly path: string,
    private readonly stream: WriteStream,
    private readonly captureContent: boolean,
  ) {
    stream.on("error", () => {
      this.disable("file write failed");
    });
  }

  static async open(options: {
    model: string;
    mode: string;
    request: string;
    runId?: string;
  }): Promise<RunTrace | null> {
    if (setting("TRACE") !== "1") return null;
    try {
      const directory = resolve(setting("TRACE_DIR") ?? ".jupiter-traces");
      await mkdir(directory, { recursive: true, mode: 0o700 });
      const runId = options.runId ?? randomUUID();
      const path = resolve(directory, `${Date.now().toString()}-${runId}.jsonl`);
      const stream = createWriteStream(path, { flags: "wx", mode: 0o600 });
      const trace = new RunTrace(path, stream, setting("TRACE_CONTENT") === "1");
      await new Promise<void>((accept, reject) => {
        stream.once("open", () => {
          accept();
        });
        stream.once("error", reject);
      });
      trace.record({
        type: "run.start",
        data: {
          version: 1,
          runId,
          model: options.model,
          mode: options.mode,
          contentCapture: trace.captureContent,
        },
        content: { request: options.request },
      });
      console.log(`Jupiter trace: ${path}`);
      if (trace.captureContent)
        console.warn(
          "Trace content capture is ON: files may contain private screen and typed text.",
        );
      return trace;
    } catch {
      console.warn("Jupiter trace could not be opened; the run will continue without it.");
      return null;
    }
  }

  readonly record = (event: TraceEvent): void => {
    if (this.disabled || this.closed) return;
    try {
      const line = {
        seq: ++this.sequence,
        at: new Date().toISOString(),
        ms: Math.round(performance.now() - this.started),
        type: event.type,
        data: event.data ?? {},
        ...(this.captureContent && event.content !== undefined ? { content: event.content } : {}),
      };
      const serialized = `${JSON.stringify(line)}\n`;
      if (this.stream.writableLength + Buffer.byteLength(serialized) > MAX_BUFFER_BYTES) {
        this.disable("buffer limit reached; remaining events will not be recorded");
        this.stream.end();
        return;
      }
      this.stream.write(serialized);
    } catch {
      this.disable("event could not be recorded");
      this.stream.end();
    }
  };

  loop(event: LoopEvent): void {
    if (event.type === "planning") this.record({ type: "turn.start", data: { turn: event.turn } });
    if (event.type === "first_call" || event.type === "reply") {
      this.record({
        type: event.type === "reply" ? "turn.end" : "turn.first_call",
        data: { turn: event.turn, ms: Math.round(event.ms) },
      });
    }
  }

  end(end: TaskEnd): void {
    this.record({
      type: "run.end",
      data: {
        status: end.status,
        turns: end.turns,
        ...(end.status === "done" ? { outcome: end.outcome } : {}),
      },
      content: end,
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.stream.end();
    try {
      await finished(this.stream, { signal: AbortSignal.timeout(FLUSH_TIMEOUT_MS) });
    } catch {
      this.disable("file could not be flushed");
      this.stream.destroy();
    }
  }

  private disable(reason: string): void {
    if (this.disabled) return;
    this.disabled = true;
    console.warn(`Jupiter trace incomplete: ${reason}.`);
  }
}
