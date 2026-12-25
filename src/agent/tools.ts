/**
 * The tools the model sees, and the parsing of `done` and `ask_user`, which the loop
 * handles itself. The action runner parses the other tools' arguments.
 */

import type { JSONSchema7 } from "ai";

import type { DoneOutcome, Question, ToolCall, ToolSpec } from "./models.js";
import { WINDOW_TOOLS } from "./window-tools.js";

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

const RIGHT_CLICK: ToolSpec = {
  name: "right_click",
  description:
    "Right-click an item to open its context menu. The menu's items then appear in the window text: click one, or close the menu with key escape.",
  parameters: CLICK.parameters,
};

const SCROLL: ToolSpec = {
  name: "scroll",
  description:
    "Scroll the area an item is in. Give the ID of the scroll area, page, list or text area itself, or of a visible item inside it. Use show instead when you already have the ID of the item you want to reach.",
  parameters: {
    type: "object",
    properties: {
      id: ITEM_ID,
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      pages: {
        type: "integer",
        minimum: 1,
        maximum: 10,
        description: "How far, in visible pages; default 1",
      },
    },
    required: ["id", "direction"],
    additionalProperties: false,
  },
};

const SHOW: ToolSpec = {
  name: "show",
  description:
    "Scroll an item into view, when the window text lists it but it is out of sight. Clicking a button or link does not need this first.",
  parameters: CLICK.parameters,
};

const MENUS: ToolSpec = {
  name: "menus",
  description:
    "List the items of one menu in the app's menu bar, such as File, Edit or View, with their shortcuts. Without menu, list only the menu names. Nothing is opened.",
  parameters: {
    type: "object",
    properties: { menu: { type: "string", description: "A menu's name, such as View" } },
    additionalProperties: false,
  },
};

const MENU: ToolSpec = {
  name: "menu",
  description:
    'Choose an item from the app\'s menu bar by its titles, such as ["View", "Zoom In"]. It acts on what is focused or selected in the window. Use this for commands you would otherwise do with a keyboard shortcut, such as copy, undo, find or a new window. If unsure of the titles, call menus first.',
  parameters: {
    type: "object",
    properties: {
      path: {
        type: "array",
        items: { type: "string" },
        minItems: 2,
        maxItems: 5,
        description: "Titles from the menu bar down",
      },
    },
    required: ["path"],
    additionalProperties: false,
  },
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
    "Move focus/caret with tab, shift+tab, arrows, home, end, pageup or pagedown. Enter/return/space may activate an observed focused button through a guarded click. Enter/return in the observed focused text field submits it (search, address bar, form or message), subject to permission. Escape closes an open menu, and only that. Other shortcuts are unsupported; use menu or click their observed control instead.",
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

const QUESTION_MAX = 300;
const OPTION_MAX = 60;
const OPTIONS_MAX = 4;

const ASK_USER: ToolSpec = {
  name: "ask_user",
  description:
    "Ask the user a question the task and the window cannot answer, and wait for the answer. Call it alone or last in a reply. The answer is not approval: Kestrel still asks before actions that need it.",
  parameters: {
    type: "object",
    properties: {
      message: {
        type: "string",
        description: `The question, at most ${String(QUESTION_MAX)} characters, e.g. "Which Alex: Alex Chen or Alex Rivera?"`,
      },
      options: {
        type: "array",
        items: { type: "string" },
        minItems: 2,
        maxItems: OPTIONS_MAX,
        description: `Optional: 2 to ${String(OPTIONS_MAX)} short likely answers (at most ${String(OPTION_MAX)} characters each) the user can pick with one click. They can still type their own.`,
      },
    },
    required: ["message"],
    additionalProperties: false,
  },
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
export const TOOLS: ToolSpec[] = [
  CLICK,
  DOUBLE_CLICK,
  RIGHT_CLICK,
  TYPE,
  KEY,
  SCROLL,
  SHOW,
  MENUS,
  MENU,
  READ,
  ...WINDOW_TOOLS,
  ASK_USER,
  DONE,
];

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

export function parseAsk(call: ToolCall): Parsed<Question> {
  if (call.invalid !== undefined)
    return { ok: false, message: `ask_user could not be read: ${call.invalid}` };
  if (typeof call.input !== "object" || call.input === null) {
    return { ok: false, message: "ask_user needs a message" };
  }
  const { message, options } = call.input as Record<string, unknown>;
  if (typeof message !== "string" || message.trim() === "") {
    return { ok: false, message: "ask_user needs a message: the question to show the user" };
  }
  const text = message.trim();
  if (text.length > QUESTION_MAX) {
    return {
      ok: false,
      message: `ask_user message must be at most ${String(QUESTION_MAX)} characters`,
    };
  }
  const choices = parseOptions(options);
  if (!choices.ok) return choices;
  return { ok: true, value: { message: text, options: choices.value } };
}

/** Optional; when given, 2 to OPTIONS_MAX distinct short answers. */
function parseOptions(options: unknown): Parsed<string[]> {
  if (options === undefined || options === null) return { ok: true, value: [] };
  if (!Array.isArray(options)) {
    return { ok: false, message: "ask_user options must be a list of strings" };
  }
  const seen = new Set<string>();
  const value: string[] = [];
  for (const option of options) {
    if (typeof option !== "string" || option.trim() === "") {
      return { ok: false, message: "each ask_user option must be a non-empty string" };
    }
    const text = option.trim();
    if (text.length > OPTION_MAX) {
      return {
        ok: false,
        message: `each ask_user option must be at most ${String(OPTION_MAX)} characters`,
      };
    }
    const key = text.toLowerCase();
    if (seen.has(key)) return { ok: false, message: `ask_user option "${text}" is listed twice` };
    seen.add(key);
    value.push(text);
  }
  if (value.length === 1) {
    return {
      ok: false,
      message: "give ask_user at least two options, or none and let the user type",
    };
  }
  if (value.length > OPTIONS_MAX) {
    return { ok: false, message: `ask_user takes at most ${String(OPTIONS_MAX)} options` };
  }
  return { ok: true, value };
}
