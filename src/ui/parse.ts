import { CHUNK_SAMPLES } from "../voice/models.js";
import {
  SURFACE_SIZES,
  type Answer,
  type DragRequest,
  type LayoutRequest,
  type UiCommand,
} from "./models.js";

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
    case "microphone-failed":
      return { type: input.type };
    case "microphone":
      if (typeof input.on !== "boolean") throw new Error("Invalid microphone request.");
      return { type: input.type, on: input.on };
    case "submit":
      return { type: input.type, text: string(input.text, MAX_COMMAND_LENGTH).trim() };
    case "stop":
    case "pause":
      return { type: input.type, runId: string(input.runId) };
    case "steer":
      return {
        type: input.type,
        runId: string(input.runId),
        text: input.text === null ? null : string(input.text, MAX_COMMAND_LENGTH).trim(),
      };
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
    case "answer":
      return {
        type: input.type,
        runId: string(input.runId),
        questionId: string(input.questionId),
        answer: answer(input.answer),
      };
    default:
      throw new Error("Unknown UI command.");
  }
}

function answer(value: unknown): Answer {
  const input = object(value);
  if (input.kind === "skipped") return { kind: "skipped" };
  if (input.kind !== "answered") throw new Error("Invalid answer.");
  return { kind: "answered", text: string(input.text, MAX_COMMAND_LENGTH).trim() };
}

/** Null for anything but one whole chunk of real numbers. */
export function parseAudio(value: unknown): Float32Array | null {
  const valid =
    value instanceof Float32Array &&
    value.length === CHUNK_SAMPLES &&
    value.every((sample) => Number.isFinite(sample));
  return valid ? value : null;
}

export function parseLayout(value: unknown): LayoutRequest {
  const input = object(value);
  const { stage, transition } = input;
  const size = SURFACE_SIZES.find((known) => known === input.size);
  if (!size) throw new Error("Unknown surface size.");
  if (stage !== "prepare" && stage !== "settled") throw new Error("Invalid layout stage.");
  if (typeof transition !== "number" || !Number.isSafeInteger(transition) || transition < 0) {
    throw new Error("Invalid layout transition.");
  }
  return { size, stage, transition };
}

export function parseDrag(value: unknown): DragRequest {
  const input = object(value);
  if (input.stage === "move" || input.stage === "end") return { stage: input.stage };
  if (input.stage !== "start") throw new Error("Invalid drag stage.");
  const surface = object(input.surface);
  return {
    stage: "start",
    surface: { width: length(surface.width), height: length(surface.height) },
  };
}

function length(value: unknown): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value <= 0) {
    throw new Error("Invalid surface size.");
  }
  return value;
}
