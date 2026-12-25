/** Builds the conversation history in the AI SDK's message format; the only module that knows it. */

import type { ModelMessage, TextPart, ToolCallPart, ToolResultPart } from "ai";

import type { ToolCall } from "./models.js";

/** The task plus initial context; desktop/window content is wrapped by its runner. */
export function userMessage(request: string, context: string): ModelMessage {
  return { role: "user", content: `${request}\n\nInitial context:\n${context}` };
}

/** What the user said while the run was paused; the prompt lets only this change the task. */
export function steerMessage(instruction: string, window: string): ModelMessage {
  return {
    role: "user",
    content: `[New instruction from the user]\n${instruction}\n\n[Kestrel note: the run was paused while the user wrote this. ${window}]`,
  };
}

/** Kestrel's own line to the model; the prompt says these do not change the task. */
export function noteMessage(text: string): ModelMessage {
  return { role: "user", content: `[Kestrel note: ${text}]` };
}

/**
 * One reply as it happened: its text and the calls that arrived, then one result per call.
 * Calls the model was still writing when the reply was cut never arrived, so they are absent.
 */
export function replyMessages(
  text: string,
  calls: ReadonlyArray<{ call: ToolCall; result: string; image?: string }>,
): ModelMessage[] {
  const content: Array<TextPart | ToolCallPart> = [];
  if (text !== "") content.push({ type: "text", text });
  for (const { call } of calls) {
    content.push({
      type: "tool-call",
      toolCallId: call.id,
      toolName: call.name,
      input: call.input,
      // Gemini needs a replayed call's thought signature back unchanged.
      ...(call.replay === undefined ? {} : { providerOptions: call.replay }),
    });
  }
  if (content.length === 0) return [];

  const messages: ModelMessage[] = [{ role: "assistant", content }];
  if (calls.length > 0) {
    const results: ToolResultPart[] = calls.map(({ call, result, image }) => ({
      type: "tool-result",
      toolCallId: call.id,
      toolName: call.name,
      output:
        image === undefined
          ? { type: "text", value: result }
          : {
              type: "content",
              value: [
                { type: "text", text: result },
                { type: "file", mediaType: "image/jpeg", data: { type: "data", data: image } },
              ],
            },
    }));
    messages.push({ role: "tool", content: results });
  }
  return messages;
}
