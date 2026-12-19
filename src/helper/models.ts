/** Data shapes for the hush-helper protocol. No I/O here. */

export type Frame = { x: number; y: number; w: number; h: number };

export type AppInfo = {
  name: string;
  /** The helper can list apps that have no process id. */
  pid: number | null;
  /** Bundle identifier, when known. */
  id: string | null;
  frontmost: boolean;
};

export type WindowInfo = {
  id: number;
  title: string;
  main: boolean;
  minimized: boolean;
  frame: Frame;
};

export type SnapshotNode = {
  /** Index within this read; `parent` refers to these. */
  i: number;
  /** Object-backed ID like "e12"; null for text read from pixels. */
  id: string | null;
  kind: "ax" | "seen";
  role: string;
  name: string | null;
  /** The helper omits secure-field values. */
  value: string | null;
  frame: Frame | null;
  states: string[];
  actions: string[];
  parent: number | null;
  new: boolean;
  dup: boolean;
  /** Signature digest, for display and diffing only, never an `expect`. */
  sig: string;
};

export type WindowSnapshot = {
  session: string;
  pid: number;
  window: number;
  title: string;
  frame: Frame;
  epoch: number;
  nodes: SnapshotNode[];
  retired: string[];
};

/**
 * Where a failure came from matters: a helper reply with `ok: false` is the
 * helper's own answer; a transport failure means no usable reply arrived.
 */
export type HelperFailure =
  | { source: "helper"; kind: string; message: string }
  | { source: "transport"; kind: "timeout" | "exited" | "bad_reply"; message: string };

export class HelperError extends Error {
  constructor(readonly failure: HelperFailure) {
    super(`${failure.source} ${failure.kind}: ${failure.message}`);
    this.name = "HelperError";
  }
}
