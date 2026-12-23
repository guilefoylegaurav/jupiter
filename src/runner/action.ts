/** Checks a model call's arguments and turns them into one action. Pure. */

import type { ToolCall } from "../agent/models.js";
import type { Parsed } from "../agent/tools.js";

export type Action =
  | { tool: "read" }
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

/** Everything that sends input, unlike `read` and `menus`. */
export type InputAction = Exclude<Action, { tool: "read" | "menus" }>;

const DIRECTIONS = ["up", "down", "left", "right"] as const;
export type Direction = (typeof DIRECTIONS)[number];

const ITEM_ID = /^(?:w[1-9]\d*_)?e\d+$/;
const MAX_REPEAT = 20;
const MAX_PAGES = 10;
const MAX_MENU_DEPTH = 5;
const MAX_TITLE_CHARS = 200;

export function parseAction(call: ToolCall): Parsed<Action> {
  if (call.invalid !== undefined) return fail(`${call.name} could not be read: ${call.invalid}`);
  const input = call.input;
  if (typeof input !== "object" || input === null) return fail(`${call.name} needs an object`);
  const args: Partial<Record<string, unknown>> = { ...input };

  switch (call.name) {
    case "read":
      return { ok: true, value: { tool: "read" } };
    case "click":
    case "double_click":
    case "right_click":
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

function isCount(value: unknown, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max;
}

function isTitle(value: unknown): value is string {
  return typeof value === "string" && value.trim() !== "" && value.length <= MAX_TITLE_CHARS;
}

function fail(message: string): Parsed<never> {
  return { ok: false, message };
}
