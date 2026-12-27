/**
 * The tools beyond clicking, typing and reading: whole-field edits, pictures, input at a
 * position, waiting, scripts and recording. Same contract as tools.ts, which lists them.
 */

import type { JSONSchema7 } from "ai";

import type { ToolSpec } from "./models.js";

const ITEM_ID: JSONSchema7 = {
  type: "string",
  description: "An item ID from the latest window text",
};
const ACROSS: JSONSchema7 = {
  type: "number",
  minimum: 0,
  maximum: 1000,
  description: "Across the latest see picture: 0 is its left edge, 1000 its right",
};
const DOWN: JSONSchema7 = {
  type: "number",
  minimum: 0,
  maximum: 1000,
  description: "Down the latest see picture: 0 is its top edge, 1000 its bottom",
};
const POINT: JSONSchema7 = {
  type: "object",
  properties: { x: ACROSS, y: DOWN },
  required: ["x", "y"],
  additionalProperties: false,
};

function spec(
  name: string,
  description: string,
  properties: Record<string, JSONSchema7>,
  required: string[] = Object.keys(properties),
): ToolSpec {
  return {
    name,
    description,
    parameters: { type: "object", properties, required, additionalProperties: false },
  };
}

export const WINDOW_TOOLS: ToolSpec[] = [
  spec(
    "set_value",
    "Replace everything in a text field with new text. Use type to add to a field instead. The user may be asked first when the field already holds text.",
    { id: ITEM_ID, text: { type: "string", description: "The field's whole new text" } },
  ),
  spec(
    "select_text",
    "Select one passage inside a text field, exactly as written there. It must occur only once. Typing or pasting into the same field next replaces just that passage.",
    { id: ITEM_ID, text: { type: "string", description: "The exact passage" } },
  ),
  spec(
    "paste",
    "Insert text at the caret, or over the selected passage, in one step, without using the clipboard, in a native app's text area such as TextEdit or Notes. Line breaks go in as text instead of Return. It does not work in fields inside web pages (browsers, and apps like Slack or Notion); use type there. If the field does not show the text, check it with read or see before entering it again with type.",
    { id: ITEM_ID, text: { type: "string" } },
  ),
  spec("select", "Select a row or list item without opening it.", { id: ITEM_ID }),
  spec("focus", "Give an item the keyboard without clicking it.", { id: ITEM_ID }),
  spec(
    "hover",
    "Rest the pointer on an item, or on a position in the latest see picture, to reveal a tooltip or controls that show only then. Give id, or x and y.",
    { id: ITEM_ID, x: ACROSS, y: DOWN },
    [],
  ),
  spec(
    "see",
    "Take a picture of the window, or of one item. Use it for what the window text does not show: a canvas, an image, a chart, a document that hides its text, or a result you cannot confirm from the text. The window text is faster and is enough for ordinary controls.",
    { id: ITEM_ID },
    [],
  ),
  spec(
    "click_at",
    "Click a position in the latest see picture. Only for things that have no item ID; use click for listed items. If the window changed there since the picture, nothing is sent and you need to see again.",
    {
      x: ACROSS,
      y: DOWN,
      button: { type: "string", enum: ["left", "right"], description: "Default left" },
      count: { type: "integer", minimum: 1, maximum: 2, description: "2 double-clicks; default 1" },
    },
    ["x", "y"],
  ),
  spec(
    "scroll_at",
    "Scroll at a position in the latest see picture, for areas that have no item ID.",
    {
      x: ACROSS,
      y: DOWN,
      direction: { type: "string", enum: ["up", "down", "left", "right"] },
      pages: { type: "integer", minimum: 1, maximum: 10, description: "Default 1" },
    },
    ["x", "y", "direction"],
  ),
  spec(
    "drag",
    "Drag from one position to another in the latest see picture: reorder, resize, move a slider. The user may be asked first. Many web pages ignore it, so prefer a button, menu or field that does the same.",
    { from: POINT, to: POINT },
  ),
  spec(
    "timeline",
    "Play keys and pointer events on an exact schedule, for holds, games and drawing. One event per line, MS VERB ARGS, with MS from the start: `0 down a`, `400 up a`, `0 tap space 80`, `500 down X,Y`, `520 move X,Y`, `900 up X,Y`, `0 stroke DURATION X,Y X,Y X,Y` (a curve: start, control, end), `0 keys INTERVAL a b c`. X,Y are positions in the latest see picture, 0 to 1000. At most 20 seconds. The user may be asked first. Not for ordinary typing or shortcuts.",
    { events: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 200 } },
  ),
  spec(
    "wait",
    "Wait until the window shows some text, or no longer shows it (gone), or changes at all (no text given). For loading, exports and replies; nothing is sent.",
    {
      text: { type: "string", description: "Part of the text to look for" },
      gone: { type: "boolean", description: "Wait for the text to disappear; default false" },
      seconds: {
        type: "integer",
        minimum: 1,
        maximum: 60,
        description: "Longest wait; default 10",
      },
    },
    [],
  ),
  spec(
    "place_window",
    'Move the selected window: "aside" to work in it off the user\'s screen, "back" to return it, "user" to put it on screen for the user to take over. aside may open a separate window of the app instead of moving this one, and is refused while the user is in that app; some menu commands do not work there. Only when the user wants to keep using their screen meanwhile.',
    { where: { type: "string", enum: ["aside", "back", "user"] } },
  ),
  spec(
    "script",
    "Run AppleScript or JavaScript for Automation against an app's scripting dictionary and get its result as text. A last resort, for data or commands the window cannot offer. The user may be asked first, so keep it short and plain. Refer to documents and windows by name; ones picked by position, such as front document, are refused. It must not run shell commands or simulate input.",
    {
      language: { type: "string", enum: ["applescript", "javascript"] },
      source: { type: "string" },
    },
  ),
  spec(
    "record",
    "Record the selected window to a video in the user's Movies folder: start, do the steps, then stop. Only when the user asks for a recording.",
    { action: { type: "string", enum: ["start", "stop"] } },
  ),
];
