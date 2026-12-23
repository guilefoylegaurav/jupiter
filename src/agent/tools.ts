/**
 * The tools the model sees, and the parsing of `done`, which the loop handles itself.
 * The action runner parses the other tools' arguments.
 */

import type { JSONSchema7 } from "ai";

import type { DoneOutcome, ToolCall, ToolSpec } from "./models.js";

const ITEM_ID: JSONSchema7 = {
  type: "string",
  description:
    "An item ID from the latest selected window text, like w1_e12 (or e12 in window-only mode)",
};

const CLICK: ToolSpec = {
  name: "click",
  description: "Click an item.",
  parameters: {
    type: "object",
    properties: { id: ITEM_ID },
    required: ["id"],
    additionalProperties: false,
  },
};

const DOUBLE_CLICK: ToolSpec = {
  name: "double_click",
  description:
    "Double-click an item to open it: a photo in a grid, a file or folder, a row in a list. In Mac apps a single click on these often only selects them. Use click for buttons, links and menus.",
  parameters: CLICK.parameters,
};

const TYPE: ToolSpec = {
  name: "type",
  description:
    "Type plain text. With id, into that field; without id, into the uniquely observed focused field. It INSERTS at the caret and keeps the existing text (only selected text is replaced), so send only the new text, never the text already there. Line breaks work only in a textarea or an empty focused scroll area, usually after asking the user; elsewhere, and for tabs, typing them is the user's step. An editor may continue lists by itself after a line break.",
  parameters: {
    type: "object",
    properties: { text: { type: "string" }, id: ITEM_ID },
    required: ["text"],
    additionalProperties: false,
  },
};

const KEY: ToolSpec = {
  name: "key",
  description:
    "Move focus/caret with tab, shift+tab, arrows, home, end, pageup or pagedown. Enter/return/space may activate an observed focused button through a guarded click. Enter/return in the observed focused text field submits it (search, address bar, form or message), subject to permission. Other shortcuts are unsupported; click their observed control instead.",
  parameters: {
    type: "object",
    properties: {
      combo: { type: "string" },
      repeat: {
        type: "integer",
        minimum: 1,
        maximum: 20,
        description: "Navigation repetitions; default 1. Activations must be 1.",
      },
    },
    required: ["combo"],
    additionalProperties: false,
  },
};

const READ: ToolSpec = {
  name: "read",
  description: "Read the window again, to see its current state.",
  parameters: { type: "object", properties: {}, additionalProperties: false },
};

const OUTCOMES: readonly DoneOutcome[] = ["success", "partial", "failed"];

const DONE: ToolSpec = {
  name: "done",
  description:
    'Finish the task and report to the user. Outcome "success" only when you have seen the results of every action you took; otherwise "partial" or "failed". The summary is your answer to the user.',
  parameters: {
    type: "object",
    properties: {
      outcome: { type: "string", enum: [...OUTCOMES] },
      summary: { type: "string", description: "Your answer for the user" },
    },
    required: ["outcome", "summary"],
    additionalProperties: false,
  },
};

/** Every tool, for every turn; the list never changes, so the prompt prefix stays cacheable. */
export const TOOLS: ToolSpec[] = [CLICK, DOUBLE_CLICK, TYPE, KEY, READ, DONE];

/** The salvage call's only tool. */
export const DONE_ONLY: ToolSpec[] = [DONE];

export type Parsed<T> = { ok: true; value: T } | { ok: false; message: string };

export function parseDone(call: ToolCall): Parsed<{ outcome: DoneOutcome; summary: string }> {
  if (call.invalid !== undefined)
    return { ok: false, message: `done could not be read: ${call.invalid}` };
  if (typeof call.input !== "object" || call.input === null) {
    return { ok: false, message: "done needs outcome and summary" };
  }
  const { outcome, summary } = call.input as Record<string, unknown>;
  const known = OUTCOMES.find((o) => o === outcome);
  if (known === undefined)
    return { ok: false, message: 'done outcome must be "success", "partial" or "failed"' };
  if (typeof summary !== "string") return { ok: false, message: "done needs a summary" };
  return { ok: true, value: { outcome: known, summary } };
}
