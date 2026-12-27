/**
 * Turns helper replies (`unknown` JSON) into typed values. Pure: no I/O.
 * Error messages name the missing field, never the screen content it held.
 */

import {
  HelperError,
  type ActResult,
  type AppInfo,
  type Expect,
  type Frame,
  type HelperFailure,
  type MenuEntry,
  type PageState,
  type ScriptResult,
  type SnapshotNode,
  type WindowInfo,
  type WindowPages,
  type WindowPicture,
  type WindowSnapshot,
} from "./models.js";

export type Reply = Record<string, unknown>;

export function asObject(value: unknown): Reply | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  return value as Reply;
}

/** `ok: true` → null; `ok: false` → the helper's failure; anything else → bad_reply. */
export function failureOf(reply: Reply): HelperFailure | null {
  if (reply.ok === true) return null;
  const error = reply.ok === false ? asObject(reply.error) : null;
  if (!error || typeof error.kind !== "string" || typeof error.message !== "string") {
    return { source: "transport", kind: "bad_reply", message: "reply has no valid ok/error" };
  }
  return { source: "helper", kind: error.kind, message: error.message };
}

export function parsePing(reply: Reply): { session: string } {
  return { session: str(reply, "session") };
}

export function parseApps(reply: Reply): AppInfo[] {
  return list(reply, "apps").map((item) => {
    const app = object(item, "apps[]");
    return {
      name: str(app, "name"),
      pid: numOrNull(app, "pid"),
      id: strOrNull(app, "id"),
      frontmost: bool(app, "frontmost"),
    };
  });
}

export function parseWindows(reply: Reply): WindowInfo[] {
  return list(reply, "windows").map((item) => {
    const win = object(item, "windows[]");
    return {
      id: num(win, "id"),
      title: str(win, "title"),
      main: bool(win, "main"),
      minimized: bool(win, "minimized"),
      frame: frame(win.frame, "frame"),
    };
  });
}

export function parsePages(reply: Reply): WindowPages {
  return {
    windowFound: bool(reply, "window_found"),
    complete: bool(reply, "complete"),
    title: strOrNull(reply, "title"),
    pages: list(reply, "pages").map((item): PageState => {
      const page = object(item, "pages[]");
      const area = page.frame === null ? null : frame(page.frame, "pages[].frame");
      if (area && !(isFiniteRect(area) && area.w > 0 && area.h > 0)) {
        throw badReply('"pages[].frame" is not a finite area');
      }
      const progress = numOrNull(page, "progress");
      if (progress !== null && !(Number.isFinite(progress) && progress >= 0 && progress <= 1)) {
        throw badReply('"pages[].progress" is not between 0 and 1');
      }
      return {
        frame: area,
        loaded: boolOrNull(page, "loaded"),
        busy: boolOrNull(page, "busy"),
        progress,
      };
    }),
  };
}

function isFiniteRect({ x, y, w, h }: Frame): boolean {
  return [x, y, w, h].every(Number.isFinite);
}

export function parseMenus(reply: Reply): MenuEntry[] {
  return list(reply, "menus").map((item) => {
    const entry = object(item, "menus[]");
    return {
      path: strings(entry, "path"),
      shortcut: strOrNull(entry, "shortcut"),
      enabled: bool(entry, "enabled"),
    };
  });
}

export function parsePicture(reply: Reply): WindowPicture {
  const size = list(reply, "window_size");
  const [w, h] = size;
  if (typeof w !== "number" || typeof h !== "number") throw badReply('"window_size" is not [w,h]');
  return {
    id: num(reply, "picture"),
    jpeg: str(reply, "jpeg"),
    region: frame(reply.region, "region"),
    size: { w, h },
  };
}

export function parseScriptReply(reply: Reply): ScriptResult {
  if (reply.ok === true) return { kind: "done", output: str(reply, "output") };
  const message = failureOf(reply)?.message ?? "no message";
  if (reply.sent === false || message.startsWith("the script doesn't compile")) {
    return { kind: "refused", message };
  }
  return { kind: "uncertain", message, transport: false };
}

export function parseRecording(reply: Reply): number {
  return num(reply, "recording");
}

export function parseSnapshot(reply: Reply): WindowSnapshot {
  return {
    session: str(reply, "session"),
    pid: num(reply, "pid"),
    window: num(reply, "window"),
    title: str(reply, "title"),
    frame: frame(reply.frame, "frame"),
    epoch: num(reply, "epoch"),
    nodes: list(reply, "nodes").map(parseNode),
    retired: strings(reply, "retired"),
  };
}

function parseNode(item: unknown): SnapshotNode {
  const node = object(item, "nodes[]");
  const kind = str(node, "kind");
  if (kind !== "ax" && kind !== "seen") throw badReply('unknown node "kind"');
  return {
    i: num(node, "i"),
    id: strOrNull(node, "id"),
    kind,
    role: str(node, "role"),
    name: strOrNull(node, "name"),
    value: strOrNull(node, "value"),
    frame: node.frame === null ? null : frame(node.frame, "nodes[].frame"),
    states: strings(node, "states"),
    actions: strings(node, "actions"),
    parent: numOrNull(node, "parent"),
    new: bool(node, "new"),
    dup: bool(node, "dup"),
    sig: str(node, "sig"),
    ctx: strOrNull(node, "ctx"),
  };
}

/**
 * An `act` reply. Only an explicit `sent: false` proves nothing went out; any other
 * failure is uncertain. A sent action stays sent even if its after-read is unreadable.
 */
export function parseActReply(reply: Reply): ActResult {
  if (reply.ok === true) {
    const performed = typeof reply.performed === "string" ? reply.performed : "sent";
    const help = typeof reply.help === "string" && reply.help.trim() !== "" ? reply.help : null;
    return { kind: "sent", performed, help, ...afterRead(reply) };
  }
  const error = asObject(reply.error);
  const kind = typeof error?.kind === "string" ? error.kind : "unknown";
  const message = typeof error?.message === "string" ? error.message : "no message";
  if (reply.ok === false && reply.sent === false) {
    const reason = kind === "rejected" && typeof error?.reason === "string" ? error.reason : kind;
    return {
      kind: "rejected",
      reason,
      message,
      planned: expectOrNull(reply.planned),
      current: expectOrNull(reply.current),
    };
  }
  return { kind: "uncertain", message: `${kind}: ${message}`, transport: false };
}

function afterRead(reply: Reply): { after: WindowSnapshot | null; afterError: string | null } {
  if (reply.after === undefined) {
    const error = asObject(reply.after_error);
    const message = typeof error?.message === "string" ? error.message : "no read afterwards";
    return { after: null, afterError: message };
  }
  try {
    return { after: parseSnapshot(object(reply.after, "after")), afterError: null };
  } catch (error) {
    if (!(error instanceof HelperError)) throw error;
    return { after: null, afterError: error.message };
  }
}

function expectOrNull(value: unknown): Expect | null {
  const sig = asObject(value);
  if (!sig) return null;
  const { role, name, ctx } = sig;
  if (typeof role !== "string" || typeof name !== "string" || typeof ctx !== "string") return null;
  return { role, name, ctx };
}

/** The helper sends frames as `[x, y, w, h]`. */
function frame(value: unknown, field: string): Frame {
  if (!Array.isArray(value) || value.length !== 4) throw badReply(`"${field}" is not [x,y,w,h]`);
  const parts: unknown[] = value;
  const [x, y, w, h] = parts;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof w !== "number" ||
    typeof h !== "number"
  ) {
    throw badReply(`"${field}" is not [x,y,w,h]`);
  }
  return { x, y, w, h };
}

function badReply(message: string): HelperError {
  return new HelperError({ source: "transport", kind: "bad_reply", message });
}

function object(value: unknown, field: string): Reply {
  const obj = asObject(value);
  if (!obj) throw badReply(`"${field}" is not an object`);
  return obj;
}

function list(obj: Reply, key: string): unknown[] {
  const value = obj[key];
  if (!Array.isArray(value)) throw badReply(`"${key}" is not an array`);
  return value;
}

function strings(obj: Reply, key: string): string[] {
  return list(obj, key).map((item) => {
    if (typeof item !== "string") throw badReply(`"${key}" has a non-string item`);
    return item;
  });
}

function str(obj: Reply, key: string): string {
  const value = obj[key];
  if (typeof value !== "string") throw badReply(`"${key}" is not a string`);
  return value;
}

function strOrNull(obj: Reply, key: string): string | null {
  const value = obj[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== "string") throw badReply(`"${key}" is not a string or null`);
  return value;
}

function num(obj: Reply, key: string): number {
  const value = obj[key];
  if (typeof value !== "number") throw badReply(`"${key}" is not a number`);
  return value;
}

function numOrNull(obj: Reply, key: string): number | null {
  const value = obj[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== "number") throw badReply(`"${key}" is not a number or null`);
  return value;
}

function bool(obj: Reply, key: string): boolean {
  const value = obj[key];
  if (typeof value !== "boolean") throw badReply(`"${key}" is not a boolean`);
  return value;
}

function boolOrNull(obj: Reply, key: string): boolean | null {
  const value = obj[key];
  if (value === null || value === undefined) return null;
  if (typeof value !== "boolean") throw badReply(`"${key}" is not a boolean or null`);
  return value;
}
