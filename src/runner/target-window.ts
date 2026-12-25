/**
 * One window as the helper sees it: reads, listing and sending, with element IDs kept in the
 * model's namespace and every exchange traced. It holds no snapshots; the runner owns those.
 */
import { randomUUID } from "node:crypto";

import {
  HelperError,
  type ActInput,
  type ActResult,
  type WindowSnapshot,
} from "../helper/models.js";
import type { HelperProcess } from "../helper/process.js";
import { renderSnapshot } from "../observation/render.js";
import type { TraceSink } from "../trace/models.js";
import type { Target } from "./models.js";

/** Smaller windows are helpers like the Writing Tools bubble, not something a command opened. */
const MIN_WINDOW_POINTS = 100;

export class TargetWindow {
  constructor(
    private readonly helper: HelperProcess,
    private readonly target: Target,
    /** Put before native IDs, so those of an earlier selection cannot act here. */
    private readonly prefix: string,
    private readonly trace: TraceSink | undefined,
  ) {}

  async read(purpose: "fresh" | "settle"): Promise<WindowSnapshot> {
    const { pid, window } = this.target;
    const started = performance.now();
    this.trace?.({ type: "read.start", data: { purpose, pid, window } });
    try {
      const snapshot = this.scoped(await this.helper.read(pid, window));
      this.trace?.({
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
      this.trace?.({
        type: "read.error",
        data: { purpose, ms: Math.round(performance.now() - started) },
      });
      throw error;
    }
  }

  /** The app's windows, or null when they cannot be listed; only used as extra evidence. */
  async siblings(): Promise<Set<number> | null> {
    try {
      const windows = await this.helper.windows(this.target.pid);
      const shown = windows.filter(({ frame }) => Math.min(frame.w, frame.h) >= MIN_WINDOW_POINTS);
      return new Set(shown.map(({ id }) => id));
    } catch (error) {
      if (!(error instanceof HelperError)) throw error;
      return null;
    }
  }

  /** Sends one input, once. */
  async send(input: ActInput, session: string): Promise<ActResult> {
    const { pid, window } = this.target;
    const started = performance.now();
    this.trace?.({ type: "input.dispatch", data: { op: input.op, id: input.id, pid, window } });
    const result = await this.helper.act({
      pid,
      window,
      session,
      nonce: randomUUID(),
      input: this.native(input),
    });
    this.trace?.({
      type: "input.receipt",
      data: {
        ms: Math.round(performance.now() - started),
        kind: result.kind,
        ...(result.kind === "rejected" ? { reason: result.reason } : {}),
        ...(result.kind === "sent"
          ? { performed: result.performed, afterRead: result.after !== null }
          : {}),
      },
      content:
        result.kind === "rejected" ? { reason: result.reason, message: result.message } : undefined,
    });
    if (result.kind !== "sent" || result.after === null) return result;
    return { ...result, after: this.scoped(result.after) };
  }

  private native(input: ActInput): ActInput {
    if (input.id === null || this.prefix === "") return input;
    if (!input.id.startsWith(this.prefix)) {
      throw new Error("The action has a different window reference.");
    }
    return { ...input, id: input.id.slice(this.prefix.length) };
  }

  private scoped(snapshot: WindowSnapshot): WindowSnapshot {
    const { pid, window } = this.target;
    if (snapshot.pid !== pid || snapshot.window !== window) {
      throw new Error("The helper returned a different target window.");
    }
    if (this.prefix === "") return snapshot;
    return {
      ...snapshot,
      nodes: snapshot.nodes.map((node) => ({
        ...node,
        id: node.id === null ? null : `${this.prefix}${node.id}`,
      })),
      retired: snapshot.retired.map((id) => `${this.prefix}${id}`),
    };
  }
}
