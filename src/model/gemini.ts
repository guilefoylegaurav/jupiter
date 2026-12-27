/**
 * The Gemini model client, through the AI SDK. The only module that imports a provider.
 * The tools have no `execute`, so the SDK stops after one reply and Kestrel runs each call.
 */

import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { jsonSchema, streamText, tool, type TextStreamPart, type ToolSet } from "ai";

import type { ModelClient, ModelEvent, ToolCall, ToolSpec } from "../agent/models.js";

/** Sleight's research measured Nanobrowser with this model on low thinking. */
export const DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
const THINKING_LEVEL = "low";

/** Longest wait for the first piece of a reply, and between later pieces. */
const FIRST_CHUNK_MS = 20_000;
const CHUNK_MS = 10_000;
/** The loop owns retries (once, and only when no call ran), so the SDK makes none. */
const MAX_RETRIES = 0;

export type GeminiOptions = { apiKey: string; model: string };

export function geminiClient(options: GeminiOptions): ModelClient {
  const model = createGoogleGenerativeAI({ apiKey: options.apiKey })(options.model);
  return {
    async *stream(request, signal): AsyncGenerator<ModelEvent> {
      const result = streamText({
        model,
        instructions: request.system,
        messages: request.messages,
        tools: toolSet(request.tools),
        maxRetries: MAX_RETRIES,
        abortSignal: signal,
        timeout: { firstChunkMs: FIRST_CHUNK_MS, chunkMs: CHUNK_MS },
        providerOptions: { google: { thinkingConfig: { thinkingLevel: THINKING_LEVEL } } },
      });
      try {
        for await (const part of result.stream) {
          if (part.type === "abort") {
            signal.throwIfAborted(); // Stop: the loop handles the throw
            yield { type: "error", message: `the reply was aborted: ${part.reason ?? "timeout"}` };
            return;
          }
          const event = toEvent(part);
          if (event === null) continue;
          yield event;
          if (event.type === "error") return;
        }
      } catch (error) {
        signal.throwIfAborted();
        yield { type: "error", message: describe(error) };
      }
    },
  };
}

function toolSet(specs: ToolSpec[]): ToolSet {
  return Object.fromEntries(
    specs.map((spec) => [
      spec.name,
      tool({ description: spec.description, inputSchema: jsonSchema(spec.parameters) }),
    ]),
  );
}

function toEvent(part: TextStreamPart<ToolSet>): ModelEvent | null {
  switch (part.type) {
    case "text-delta":
      return { type: "text", text: part.text };
    case "tool-call": {
      // An unknown tool or arguments that fail the schema arrive as an invalid call.
      const call: ToolCall = { id: part.toolCallId, name: part.toolName, input: part.input };
      if (part.invalid === true) call.invalid = describe(part.error);
      if (part.providerMetadata !== undefined) call.replay = part.providerMetadata;
      return { type: "call", call };
    }
    case "finish-step": {
      const { usage } = part;
      return {
        type: "usage",
        cut: part.finishReason !== "stop" && part.finishReason !== "tool-calls",
        usage: {
          inputTokens: usage.inputTokens ?? null,
          cachedTokens: usage.inputTokenDetails.cacheReadTokens ?? null,
          outputTokens: usage.outputTokens ?? null,
        },
      };
    }
    case "error":
      return { type: "error", message: describe(part.error) };
    default:
      return null; // reasoning, step boundaries, and `tool-error` (already marked invalid)
  }
}

function describe(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
