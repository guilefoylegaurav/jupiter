/** Builds the conversation history in the AI SDK's message format; the only module that knows it. */

import type { ModelMessage, TextPart, ToolCallPart, ToolResultPart } from "ai";

import type { ToolCall } from "./models.js";

/** The task plus initial context; desktop/window content is wrapped by its runner. */
export function userMessage(request: string, context: string): ModelMessage {
  return { role: "user", content: `${request}\n\nInitial context:\n${context}` };
}

/** The user's own words alone, once the screen content sent with them is gone. */
export function userWordsMessage(words: string): ModelMessage {
  return { role: "user", content: words };
}

/** Headed as the prompt describes; `steerMessage` and later copies share it. */
export function steerWords(instruction: string): string {
  return `[New instruction from the user]\n${instruction}`;
}

/** What the user said while the run was paused; the prompt lets only this change the task. */
export function steerMessage(instruction: string, window: string): ModelMessage {
  return {
    role: "user",
    content: `${steerWords(instruction)}\n\n[Kestrel note: the run was paused while the user wrote this. ${window}]`,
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
      output: toOutput(image === undefined ? { text: result } : { text: result, image }),
    }));
    messages.push({ role: "tool", content: results });
  }
  return messages;
}

/** What the model was shown: a user message, or one tool result with its base64 JPEG, if any. */
export type Shown = { text: string; image?: string };

/**
 * New messages with everything shown to the model passed through `change`, in order. Calls,
 * their replay data and the pairing of calls with results stay as they are.
 */
export function mapShown(
  messages: readonly ModelMessage[],
  change: (shown: Shown, messageIndex: number) => Shown,
): ModelMessage[] {
  return messages.map((message, index) => {
    if (message.role === "user" && typeof message.content === "string") {
      return { ...message, content: change({ text: message.content }, index).text };
    }
    if (message.role !== "tool") return message;
    const content = message.content.map((part) => {
      const shown = part.type === "tool-result" ? fromOutput(part.output) : null;
      return shown === null ? part : { ...part, output: toOutput(change(shown, index)) };
    });
    return { ...message, content };
  });
}

/** The model's own calls in one message, in order, with their arguments as written. */
export function callsOf(
  message: ModelMessage,
): Array<{ id: string; name: string; input: unknown }> {
  if (message.role !== "assistant" || typeof message.content === "string") return [];
  return message.content.flatMap((part) =>
    part.type === "tool-call"
      ? [{ id: part.toolCallId, name: part.toolName, input: part.input }]
      : [],
  );
}

/** New messages with each call's arguments passed through `change`; everything else stays. */
export function mapCalls(
  messages: readonly ModelMessage[],
  change: (call: { id: string; name: string; input: unknown }) => unknown,
): ModelMessage[] {
  return messages.map((message) => {
    if (message.role !== "assistant" || typeof message.content === "string") return message;
    const content = message.content.map((part) =>
      part.type === "tool-call"
        ? {
            ...part,
            input: change({ id: part.toolCallId, name: part.toolName, input: part.input }),
          }
        : part,
    );
    return { ...message, content };
  });
}

/** The text of every call's result, by call ID. */
export function resultsById(messages: readonly ModelMessage[]): Map<string, string> {
  const results = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    for (const part of message.content) {
      if (part.type !== "tool-result") continue;
      results.set(part.toolCallId, fromOutput(part.output)?.text ?? "");
    }
  }
  return results;
}

/** One message as plain text, without replay data or pictures. */
export function messageText({ content }: ModelMessage): string {
  if (typeof content === "string") return content;
  const texts = content.map((part) => {
    if (part.type === "text") return part.text;
    if (part.type === "tool-call") return `call ${part.toolName} ${JSON.stringify(part.input)}`;
    if (part.type !== "tool-result") return "";
    return `${part.toolName}: ${fromOutput(part.output)?.text ?? ""}`;
  });
  return texts.join("\n");
}

/** No return type: with one, lint takes these for the SDK's deprecated file shapes. */
function toOutput({ text, image }: Shown) {
  if (image === undefined) return { type: "text" as const, value: text };
  const words = { type: "text" as const, text };
  const data = { type: "data" as const, data: image };
  const picture = { type: "file" as const, mediaType: "image/jpeg", data };
  return { type: "content" as const, value: [words, picture] };
}

/** Reads back what `toOutput` built; null for any other shape. */
function fromOutput(output: ToolResultPart["output"]): Shown | null {
  if (output.type === "text") return { text: output.value };
  if (output.type !== "content") return null;
  const [first, second] = output.value;
  if (!first || !("text" in first) || !second || !("data" in second)) return null;
  const { data } = second;
  if (typeof data === "string" || data.type !== "data" || typeof data.data !== "string") {
    return null;
  }
  return { text: first.text, image: data.data };
}
