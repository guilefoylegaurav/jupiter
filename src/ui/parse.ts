import type { LayoutRequest, UiCommand } from "./models.js";

const MAX_COMMAND_LENGTH = 8_000;

function object(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    throw new Error("Expected a request object.");
  }
  return { ...value };
}

function string(value: unknown, max = 160): string {
  if (typeof value !== "string" || value.trim() === "" || value.length > max) {
    throw new Error("Invalid or empty request field.");
  }
  return value;
}

export function parseCommand(value: unknown): UiCommand {
  const input = object(value);
  switch (input.type) {
    case "open":
    case "collapse":
    case "retry-access":
    case "new-run":
    case "quit":
    case "request-access":
      return { type: input.type };
    case "submit":
      return { type: input.type, text: string(input.text, MAX_COMMAND_LENGTH).trim() };
    case "stop":
      return { type: input.type, runId: string(input.runId) };
    case "approve": {
      const { choice } = input;
      if (choice !== "yes" && choice !== "no" && choice !== "app") {
        throw new Error("Invalid approval choice.");
      }
      return {
        type: input.type,
        runId: string(input.runId),
        approvalId: string(input.approvalId),
        choice,
      };
    }
    default:
      throw new Error("Unknown UI command.");
  }
}

export function parseLayout(value: unknown): LayoutRequest {
  const input = object(value);
  const { size, stage, transition } = input;
  if (size !== "compact" && size !== "acting" && size !== "input" && size !== "expanded") {
    throw new Error("Unknown surface size.");
  }
  if (stage !== "prepare" && stage !== "settled") throw new Error("Invalid layout stage.");
  if (typeof transition !== "number" || !Number.isSafeInteger(transition) || transition < 0) {
    throw new Error("Invalid layout transition.");
  }
  return { size, stage, transition };
}
