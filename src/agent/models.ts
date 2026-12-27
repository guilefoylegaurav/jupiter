/** Contracts between the agent loop, the model client, and the action runner. No I/O here. */

import type { JSONSchema7, ModelMessage, ProviderMetadata } from "ai";

export type ToolCall = {
  id: string;
  name: string;
  input: unknown;
  /** Set by the model client when the call failed its JSON schema or named no known tool. */
  invalid?: string;
  /**
   * Provider data that must go back unchanged with this call in later requests (Gemini's
   * thought signature). Opaque: only the model client and the history builder touch it.
   */
  replay?: ProviderMetadata;
};

/** Token counts for one request; null where the provider did not report them. */
export type Usage = {
  inputTokens: number | null;
  /** Input tokens served from the provider's cache. */
  cachedTokens: number | null;
  outputTokens: number | null;
};

export type ToolSpec = {
  name: string;
  description: string;
  /** JSON Schema of the arguments. */
  parameters: JSONSchema7;
};

export type ModelRequest = { system: string; messages: ModelMessage[]; tools: ToolSpec[] };

/** One streamed reply. A `call` is emitted as soon as that one call is complete. */
export type ModelEvent =
  | { type: "text"; text: string }
  | { type: "call"; call: ToolCall }
  /** Sent once the provider reports counts, usually at the end of the reply. */
  | {
      type: "usage";
      usage: Usage;
      /** The provider ended the reply early, e.g. at its length limit or a content filter. */
      cut?: boolean;
    }
  /** The reply failed or broke off; the loop decides whether to retry. */
  | { type: "error"; message: string };

/** An aborted stream throws its signal's reason, so the loop can tell a pause from Stop. */
export type ModelClient = {
  stream(request: ModelRequest, signal: AbortSignal): AsyncIterable<ModelEvent>;
};

/** What one non-`done` call did. The runner reports; the loop decides what happens next. */
export type ActionResult =
  /** Nothing was sent: bad arguments, blocked, the user said no, or the helper rejected the target. */
  | { kind: "refused"; text: string }
  /** Nothing was sent because the user paused first; not a refusal of the action. */
  | { kind: "paused"; text: string }
  /** New information and no input: a fresh read, an answer from the user, a hand-over. */
  | { kind: "observed"; text: string; scope?: string; image?: string }
  /**
   * Desktop metadata; it does not establish the outcome of any earlier input. `launch` is set
   * when an app-open request reached macOS (or may have), which is a side effect, not window input.
   * `image`, here and above, is a base64 JPEG for the model.
   */
  | { kind: "context"; text: string; launch?: "delivered" | "uncertain"; image?: string }
  | {
      kind: "sent";
      /** Receipt and what changed, as the model reads it. */
      text: string;
      /** Window identity for observations required after an uncertain/no-effect action. */
      scope?: string;
      /** Stable key of the target (e.g. its ID), for the no-effect guard; null for key presses. */
      target: string | null;
      delivery: "delivered" | "uncertain";
      effect: "changed" | "none" | "unknown";
      /** No visible change is normal for this input (placing or moving a caret). */
      quiet?: boolean;
      /** "a dialog", "a new window", ... when the action opened something. */
      opened: string | null;
      /** The user was asked before sending; the window may have moved meanwhile. */
      waitedForUser: boolean;
    };

/**
 * Runs actions against the target window and owns its snapshots. All screen text it
 * returns must already be wrapped with `wrapScreen` (prompt.ts).
 */
export type ActionRunner = {
  /** Initial inventory or window observation; never required to read every window. */
  initialContext(signal: AbortSignal): Promise<string>;
  /** Capability-specific additions; the window runner uses the default tools. */
  tools?: ToolSpec[];
  /** Fixes the snapshot this reply is planned from: each call's `expect` comes from it. */
  beginReply(): void;
  /** After a pause the user may have changed anything: what is new, for the model. */
  refresh(signal: AbortSignal): Promise<string>;
  /** Runs one non-`done` call, including calls marked `invalid`. Never resends input. */
  run(call: ToolCall, signal: AbortSignal): Promise<ActionResult>;
};

export type DoneOutcome = "success" | "partial" | "failed";

/** A checked ask_user call, as the user sees it. Options are one-click answers. */
export type Question = { message: string; options: string[] };

/** A checked note call. Empty strings stand for parts left out. */
export type Note = { done: string; learned: string; next: string };

/** The user's reply to a question. Neither kind is approval of any action. */
export type Answer = { kind: "answered"; text: string } | { kind: "skipped" };

/**
 * Shows a question and settles only when the user answers or skips; rejects when the run
 * is stopped. Absent where no one can answer, such as the terminal.
 */
export type Asker = (question: Question, signal: AbortSignal) => Promise<Answer>;

export type TaskEnd =
  | { status: "done"; outcome: DoneOutcome; summary: string; turns: number; reason?: string }
  | { status: "stopped"; turns: number }
  | { status: "failed"; reason: string; turns: number };

export type LoopEvent =
  | { type: "planning"; turn: number }
  | { type: "first_call"; turn: number; ms: number }
  | { type: "reply"; turn: number; ms: number }
  /** `turn` is the turn count when the request was made; a salvage request repeats the last one. */
  | { type: "usage"; turn: number; usage: Usage }
  | { type: "action"; call: ToolCall; result: ActionResult }
  /** Nothing is running any more; the loop waits for the user. */
  | { type: "paused" };
