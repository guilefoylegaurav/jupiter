/**
 * Takes old screen content out of a long history. Every read stays in the conversation and is
 * sent again with each request, although only the latest one still describes the window. Pure.
 */

import type { ModelMessage } from "ai";

import { mapShown } from "./messages.js";
import type { ModelRequest } from "./models.js";
import { REMOVED_SCREEN, mapScreens, type ScreenKind } from "./prompt.js";

/** Below this a request is left alone. */
const TRIM_ABOVE_TOKENS = 40_000;
/** Each trim breaks the provider's prompt cache from that point, so it has to be worth it. */
const MIN_SAVING_TOKENS = 10_000;
const CHARS_PER_TOKEN = 4;
const PICTURE_TOKENS = 1_000;
/** A title can be any length; this is enough to tell windows apart. */
const WINDOW_HEADER_MAX = 200;

type Trimmed = {
  messages: ModelMessage[];
  tokensBefore: number;
  tokensAfter: number;
  /** Screen blocks and pictures taken out. */
  removed: number;
};

/** One wrapped block or picture; its place in the list is its place in the history. */
type Item = { kind: ScreenKind | "picture"; messageIndex: number };

/** Null when the request is small enough or too little can go. */
export function removeOldScreens(request: ModelRequest): Trimmed | null {
  const tokensBefore = estimateTokens(request);
  if (tokensBefore <= TRIM_ABOVE_TOKENS) return null;

  const isNeeded = neededItems(request.messages);
  let position = 0;
  let removed = 0;
  const messages = mapShown(request.messages, ({ text, image }) => {
    const kept = mapScreens(text, (content, kind) => {
      const placeholder = kind === "window" ? removedWindow(content) : REMOVED_SCREEN;
      // Shorter content, including an earlier placeholder, would gain nothing.
      if (isNeeded(position++) || content.length <= placeholder.length) return content;
      removed++;
      return placeholder;
    });
    if (image === undefined) return { text: kept };
    if (isNeeded(position++)) return { text: kept, image };
    removed++;
    return { text: `${kept}\n${REMOVED_SCREEN}` };
  });

  const tokensAfter = estimateTokens({ ...request, messages });
  if (tokensBefore - tokensAfter < MIN_SAVING_TOKENS) return null;
  return { messages, tokensBefore, tokensAfter, removed };
}

/**
 * A window keeps its first line, which names it (`window 39994 "Hacker News" (253 nodes)`), so
 * the notes written after it still say where they came from. Still inside the screen markers.
 */
function removedWindow(content: string): string {
  const header = content.split("\n", 1)[0] ?? "";
  if (header === REMOVED_SCREEN) return REMOVED_SCREEN;
  return `${header.slice(0, WINDOW_HEADER_MAX)}\n${REMOVED_SCREEN}`;
}

/** Tells by position which items must stay. */
function neededItems(messages: readonly ModelMessage[]): (position: number) => boolean {
  const items: Item[] = [];
  mapShown(messages, (shown, messageIndex) => {
    mapScreens(shown.text, (content, kind) => {
      items.push({ kind, messageIndex });
      return content;
    });
    if (shown.image !== undefined) items.push({ kind: "picture", messageIndex });
    return shown;
  });
  const lastOf = (kind: Item["kind"]): number => items.findLastIndex((item) => item.kind === kind);

  // The model has not seen the results of its last reply yet.
  const firstUnseen = messages.findLastIndex((message) => message.role === "assistant");
  // Later results often report only what changed since this one. Its whole message stays: a result
  // can put what an action changed before a whole window read in the same message.
  const windowMessage = items[lastOf("window")]?.messageIndex ?? Infinity;
  // Its references select windows.
  const inventory = lastOf("desktop");
  // Positions such as click_at's refer to it.
  const picture = lastOf("picture");

  return (position) => {
    const item = items[position];
    return (
      item === undefined ||
      // Running a script again to see its output could repeat what it did.
      item.kind === "script" ||
      item.messageIndex >= firstUnseen ||
      item.messageIndex >= windowMessage ||
      position === inventory ||
      position === picture
    );
  };
}

/** Rough on purpose: characters / 4, and a fixed count for a picture whatever its size. */
export function estimateTokens({ system, tools, messages }: ModelRequest): number {
  let pictures = 0;
  const texts = mapShown(messages, ({ text, image }) => {
    if (image !== undefined) pictures++;
    return { text };
  });
  const chars = system.length + JSON.stringify(tools).length + JSON.stringify(texts).length;
  return Math.round(chars / CHARS_PER_TOKEN) + pictures * PICTURE_TOKENS;
}
