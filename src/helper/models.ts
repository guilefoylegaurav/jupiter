/** Data shapes for the kestrel-helper protocol. No I/O here. */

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

/** One menu bar item; the Apple menu is never listed. */
export type MenuEntry = {
  /** Titles from the menu bar down, like ["File", "Export", "PDF…"]. */
  path: string[];
  shortcut: string | null;
  /** Many apps disable their items while another app is in front. */
  enabled: boolean;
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
  /** The item's surroundings as the helper describes them; part of `expect`, never shown. */
  ctx: string | null;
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

/** What the caller saw of a target: the helper refuses to act if the item no longer matches. */
export type Expect = { role: string; name: string; ctx: string };

/**
 * One input. `expect` comes from the read the action was planned from. For an item:
 * `press` is its accessibility press; `click` is Hush's routing (focus, then Space, for a
 * Chromium button); `click_point` is a pointer click (or double-click) at its centre, after the helper checks
 * the point is visible and not covered by another clickable item. `right_click` is its own menu
 * action, or a pointer click where it has none; `show` scrolls it into view.
 */
export type ActInput =
  | { op: "press" | "click"; id: string; expect: Expect }
  | { op: "click_point"; id: string; expect: Expect; count: 1 | 2 }
  | { op: "right_click" | "show"; id: string; expect: Expect }
  /** Wheel lines right and down, sent `repeat` times over the visible part of the item. */
  | { op: "scroll"; id: string; expect: Expect; dx: number; dy: number; repeat: number }
  /** A menu bar item. It acts on the app's focus and selection, so it names no item. */
  | { op: "menu"; id: null; path: string[] }
  | { op: "type"; text: string; id: string; expect: Expect }
  | { op: "type"; text: string; id: null; expect: null }
  /**
   * Navigation, Return in a focused text field, or Escape in an open menu. The helper validates this
   * object, not keyboard focus; the runner checks focus against a fresh read.
   */
  | { op: "key"; combo: string; repeat: number; id: string; expect: Expect };

export type ActRequest = {
  pid: number;
  window: number;
  /** The session of the read that issued the IDs; another session's IDs are refused. */
  session: string;
  /** Spent once; the helper never performs the same nonce twice. */
  nonce: string;
  input: ActInput;
};

/** The three facts an `act` can establish. The helper client never retries. */
export type ActResult =
  /** Provably nothing was sent. */
  | {
      kind: "rejected";
      /** `changed`, `retired`, `unknown`, ... for a stale target; otherwise the error kind. */
      reason: string;
      message: string;
      planned: Expect | null;
      current: Expect | null;
    }
  | {
      kind: "sent";
      /** How the helper delivered it: `press`, `select`, `type`, ... */
      performed: string;
      after: WindowSnapshot | null;
      /** Why `after` is missing, when the read afterwards failed. */
      afterError: string | null;
    }
  /** The input may or may not have gone out. */
  | { kind: "uncertain"; message: string; transport: boolean };

/**
 * Where a failure came from matters: a helper reply with `ok: false` is the
 * helper's own answer; a transport failure means no usable reply arrived.
 * `not_running` is the only transport failure raised before anything is written.
 */
export type HelperFailure =
  | { source: "helper"; kind: string; message: string }
  | {
      source: "transport";
      kind: "timeout" | "exited" | "bad_reply" | "not_running";
      message: string;
    };

export class HelperError extends Error {
  constructor(readonly failure: HelperFailure) {
    super(`${failure.source} ${failure.kind}: ${failure.message}`);
    this.name = "HelperError";
  }
}
