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
  ...TOOLS,
];

type DesktopAction = { tool: "desktop" } | { tool: "select_window"; ref: string };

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
  return { ok: false, message: "select_window requires a listed window reference." };
}
