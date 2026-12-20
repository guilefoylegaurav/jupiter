import type { ToolCall, ToolSpec } from "../agent/models.js";
import { TOOLS, type Parsed } from "../agent/tools.js";

export const DESKTOP_TOOLS: ToolSpec[] = [
  {
    name: "desktop",
    description:
      "Refresh running app/window metadata without reading window contents. Earlier inventory references expire.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
  },
  {
    name: "select_window",
    description:
      "Select a window from the latest desktop inventory and read it. This issues fresh element IDs and does not guarantee physical foregrounding.",
    parameters: {
      type: "object",
      properties: {
        ref: {
          type: "string",
          description: "A window reference from the latest desktop inventory",
        },
      },
      required: ["ref"],
      additionalProperties: false,
    },
  },
  {
    name: "open_app",
    description:
      "Open an installed app by name, or bring back a running app that has no visible window. Use only when no suitable running window is in the inventory. It does not read the app: select its window from the returned inventory next.",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "The app's name, such as Notes or Safari" },
      },
      required: ["name"],
      additionalProperties: false,
    },
  },
  ...TOOLS,
];

/** Kept in step with the native opener's own validation. */
const APP_NAME_LIMIT = 80;

type DesktopAction =
  { tool: "desktop" } | { tool: "select_window"; ref: string } | { tool: "open_app"; name: string };

export function isDesktopTool(name: string): boolean {
  return name === "desktop" || name === "select_window" || name === "open_app";
}

export function parseDesktopAction(call: ToolCall): Parsed<DesktopAction> {
  if (call.invalid !== undefined) return { ok: false, message: "Invalid desktop tool arguments." };
  const input = call.input;
  if (typeof input !== "object" || input === null || Array.isArray(input)) {
    return { ok: false, message: "Desktop tools require a request object." };
  }
  if (call.name === "desktop") return { ok: true, value: { tool: "desktop" } };
  if (
    call.name === "select_window" &&
    "ref" in input &&
    typeof input.ref === "string" &&
    input.ref.length > 0 &&
    input.ref.length <= 160
  ) {
    return { ok: true, value: { tool: "select_window", ref: input.ref } };
  }
  if (call.name === "open_app") {
    const name = "name" in input && typeof input.name === "string" ? input.name.trim() : "";
    if (name === "" || name.length > APP_NAME_LIMIT || name.includes("/") || name.includes("\0")) {
      return { ok: false, message: "open_app requires an app name such as Notes." };
    }
    return { ok: true, value: { tool: "open_app", name } };
  }
  return { ok: false, message: "select_window requires a listed window reference." };
}
