/** Checks a model call's arguments and turns them into one action. Pure. */

import type { ToolCall } from "../agent/models.js";
import type { Parsed } from "../agent/tools.js";
import type { ScriptLanguage } from "../helper/models.js";

export type Action =
  | { tool: "read" }
  /** `id` limits the picture to one item. */
  | { tool: "see"; id: string | null }
  /** Null text waits for any change. */
  | { tool: "wait"; text: string | null; gone: boolean; seconds: number }
  | { tool: "script"; language: ScriptLanguage; source: string }
  | { tool: "record"; action: "start" | "stop" }
  | { tool: "place_window"; where: "aside" | "back" | "user" }
  | { tool: "select" | "focus" | "hover"; id: string }
  | { tool: "set_value" | "select_text" | "paste"; id: string; text: string }
  | PointAction
  | { tool: "click"; id: string }
  | { tool: "double_click"; id: string }
  | { tool: "right_click"; id: string }
  | { tool: "show"; id: string }
  | { tool: "scroll"; id: string; direction: Direction; pages: number }
  /** Lists one menu, or the menu names; sends nothing. */
  | { tool: "menus"; menu: string | null }
  | { tool: "menu"; path: string[] }
  | { tool: "type"; text: string; id: string | null }
  | { tool: "key"; combo: string; repeat: number };

/** A position in the latest picture, 0 to 1000 across and down it. */
export type Position = { x: number; y: number };

/** Input at a position instead of an item. */
export type PointAction =
  | (Position & { tool: "click_at"; button: "left" | "right"; count: 1 | 2 })
  | (Position & { tool: "scroll_at"; direction: Direction; pages: number })
  /** The `hover` tool called with a position. */
  | (Position & { tool: "hover_at" })
  | { tool: "drag"; from: Position; to: Position }
  | { tool: "timeline"; events: string[] };

/** Everything that goes to the window as input, through the same checks. */
export type InputAction = Exclude<
  Action,
  { tool: "read" | "menus" | "see" | "wait" | "script" | "record" }
>;

/** Input to one listed item, or to whatever has the keyboard. */
export type ItemAction = Exclude<InputAction, PointAction | { tool: "menu" | "place_window" }>;

const POINT_TOOLS = ["click_at", "scroll_at", "hover_at", "drag", "timeline"];

export function isPointAction(action: Action): action is PointAction {
  return POINT_TOOLS.includes(action.tool);
}

const DIRECTIONS = ["up", "down", "left", "right"] as const;
export type Direction = (typeof DIRECTIONS)[number];

const ITEM_ID = /^(?:w[1-9]\d*_)?e\d+$/;
const MAX_REPEAT = 20;
const MAX_PAGES = 10;
const MAX_MENU_DEPTH = 5;
const MAX_TITLE_CHARS = 200;
const MAX_WAIT_SECONDS = 60;
const DEFAULT_WAIT_SECONDS = 10;
const MAX_SCRIPT_CHARS = 4_000;
const MAX_EVENTS = 200;
const MAX_EVENT_CHARS = 300;

export function parseAction(call: ToolCall): Parsed<Action> {
  if (call.invalid !== undefined) return fail(`${call.name} could not be read: ${call.invalid}`);
  const input = call.input;
  if (typeof input !== "object" || input === null) return fail(`${call.name} needs an object`);
  const args: Partial<Record<string, unknown>> = { ...input };
  const at = positionOf(input);

  switch (call.name) {
    case "read":
      return { ok: true, value: { tool: "read" } };
    case "click":
    case "double_click":
    case "right_click":
    case "select":
    case "focus":
    case "show":
      if (!isItemId(args.id)) {
        return fail(`${call.name} needs an item ID from the selected window`);
      }
      return { ok: true, value: { tool: call.name, id: args.id } };
    case "scroll": {
      if (!isItemId(args.id)) return fail("scroll needs an item ID from the selected window");
      const direction = DIRECTIONS.find((known) => known === args.direction);
      if (!direction) return fail("scroll direction must be up, down, left or right");
      const pages = args.pages ?? 1;
      if (!isCount(pages, MAX_PAGES)) {
        return fail(`scroll pages must be a whole number from 1 to ${String(MAX_PAGES)}`);
      }
      return { ok: true, value: { tool: "scroll", id: args.id, direction, pages } };
    }
    case "hover":
      if (args.id !== undefined) {
        if (!isItemId(args.id)) return fail("hover needs an item ID from the selected window");
        return { ok: true, value: { tool: "hover", id: args.id } };
      }
      if (!at) return fail("hover needs an item ID, or x and y from 0 to 1000");
      return { ok: true, value: { tool: "hover_at", ...at } };
    case "set_value":
    case "select_text":
    case "paste": {
      if (!isItemId(args.id)) return fail(`${call.name} needs an item ID from the selected window`);
      if (typeof args.text !== "string") return fail(`${call.name} needs text`);
      if (args.text === "" && call.name !== "set_value") return fail(`${call.name} needs text`);
      const text = args.text.replace(/\r\n?/g, "\n");
      return { ok: true, value: { tool: call.name, id: args.id, text } };
    }
    case "see":
      if (args.id !== undefined && !isItemId(args.id)) return fail("see needs a listed item ID");
      return { ok: true, value: { tool: "see", id: args.id ?? null } };
    case "click_at": {
      if (!at) return fail("click_at needs x and y from 0 to 1000");
      const button = args.button ?? "left";
      if (button !== "left" && button !== "right") return fail("button must be left or right");
      const count = args.count ?? 1;
      if (count !== 1 && count !== 2) return fail("click_at count must be 1 or 2");
      return { ok: true, value: { tool: "click_at", ...at, button, count } };
    }
    case "scroll_at": {
      if (!at) return fail("scroll_at needs x and y from 0 to 1000");
      const direction = DIRECTIONS.find((known) => known === args.direction);
      if (!direction) return fail("scroll_at direction must be up, down, left or right");
      const pages = args.pages ?? 1;
      if (!isCount(pages, MAX_PAGES)) {
        return fail(`scroll_at pages must be a whole number from 1 to ${String(MAX_PAGES)}`);
      }
      return { ok: true, value: { tool: "scroll_at", ...at, direction, pages } };
    }
    case "drag": {
      const [from, to] = [positionOf(args.from), positionOf(args.to)];
      if (!from || !to) {
        return fail("drag needs from and to, each with x and y from 0 to 1000");
      }
      return { ok: true, value: { tool: "drag", from, to } };
    }
    case "timeline": {
      const events: unknown = args.events;
      if (
        !Array.isArray(events) ||
        events.length === 0 ||
        events.length > MAX_EVENTS ||
        !events.every(isEventLine)
      ) {
        return fail(`timeline needs 1 to ${String(MAX_EVENTS)} single-line events`);
      }
      return { ok: true, value: { tool: "timeline", events } };
    }
    case "wait": {
      const text = args.text ?? null;
      if (text !== null && (typeof text !== "string" || text.trim() === "")) {
        return fail("wait text must be text");
      }
      const gone = args.gone ?? false;
      if (typeof gone !== "boolean") return fail("wait gone must be true or false");
      if (gone && text === null) return fail("wait needs the text that should disappear");
      const seconds = args.seconds ?? DEFAULT_WAIT_SECONDS;
      if (!isCount(seconds, MAX_WAIT_SECONDS)) {
        return fail(`wait seconds must be a whole number from 1 to ${String(MAX_WAIT_SECONDS)}`);
      }
      return { ok: true, value: { tool: "wait", text, gone, seconds } };
    }
    case "place_window": {
      const { where } = args;
      if (where !== "aside" && where !== "back" && where !== "user") {
        return fail("place_window needs where: aside, back or user");
      }
      return { ok: true, value: { tool: "place_window", where } };
    }
    case "script": {
      const { language, source } = args;
      if (language !== "applescript" && language !== "javascript") {
        return fail("script language must be applescript or javascript");
      }
      if (typeof source !== "string" || source.trim() === "" || source.length > MAX_SCRIPT_CHARS) {
        return fail(`script needs a source of at most ${String(MAX_SCRIPT_CHARS)} characters`);
      }
      return { ok: true, value: { tool: "script", language, source } };
    }
    case "record":
      if (args.action !== "start" && args.action !== "stop") {
        return fail("record action must be start or stop");
      }
      return { ok: true, value: { tool: "record", action: args.action } };
    case "menus":
      if (args.menu !== undefined && !isTitle(args.menu)) return fail("menus needs a menu name");
      return { ok: true, value: { tool: "menus", menu: args.menu ?? null } };
    case "menu": {
      const path: unknown = args.path;
      if (
        !Array.isArray(path) ||
        path.length < 2 ||
        path.length > MAX_MENU_DEPTH ||
        !path.every(isTitle)
      ) {
        return fail('menu needs a path of titles, like ["View", "Zoom In"]');
      }
      return { ok: true, value: { tool: "menu", path } };
    }
    case "type": {
      if (typeof args.text !== "string" || args.text === "") return fail("type needs text");
      if (args.id !== undefined && !isItemId(args.id)) {
        return fail("type needs an item ID from the selected window");
      }
      const text = args.text.replace(/\r\n?/g, "\n");
      return { ok: true, value: { tool: "type", text, id: args.id ?? null } };
    }
    case "key": {
      if (typeof args.combo !== "string" || args.combo.trim() === "")
        return fail("key needs combo");
      const repeat = args.repeat ?? 1;
      if (!isCount(repeat, MAX_REPEAT)) {
        return fail(`key repeat must be a whole number from 1 to ${String(MAX_REPEAT)}`);
      }
      return { ok: true, value: { tool: "key", combo: args.combo, repeat } };
    }
    default:
      return fail(`there is no tool named ${call.name}`);
  }
}

function isItemId(value: unknown): value is string {
  return typeof value === "string" && ITEM_ID.test(value);
}

function positionOf(value: unknown): Position | null {
  if (typeof value !== "object" || value === null || !("x" in value) || !("y" in value)) {
    return null;
  }
  const { x, y } = value;
  if (typeof x !== "number" || typeof y !== "number") return null;
  return [x, y].every((n) => n >= 0 && n <= 1000) ? { x, y } : null;
}

function isEventLine(value: unknown): value is string {
  return typeof value === "string" && value.length <= MAX_EVENT_CHARS && !/[\r\n]/.test(value);
}

function isCount(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;
}

function isTitle(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= MAX_TITLE_CHARS;
}

function fail(message: string): Parsed<never> {
  return { ok: false, message };
}
