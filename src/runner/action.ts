/** Checks a model call's arguments and turns them into one action. Pure. */

import type { ToolCall } from "../agent/models.js";
import type { Parsed } from "../agent/tools.js";

export type Action =
  | { tool: "read" }
  | { tool: "click"; id: string }
  | { tool: "double_click"; id: string }
  | { tool: "type"; text: string; id: string | null }
  | { tool: "key"; combo: string; repeat: number };

const ITEM_ID = /^(?:w[1-9]\d*_)?e\d+$/;
const MAX_REPEAT = 20;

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
      if (!isItemId(args.id)) {
        return fail(`${call.name} needs an item ID from the selected window`);
      }
      return { ok: true, value: { tool: call.name, id: args.id } };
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
      if (
        typeof repeat !== "number" ||
        !Number.isInteger(repeat) ||
        repeat < 1 ||
        repeat > MAX_REPEAT
      ) {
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

function fail(message: string): Parsed<never> {
  return { ok: false, message };
}
