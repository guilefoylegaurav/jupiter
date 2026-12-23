/**
 * What one delivered input visibly did. The helper's read can come before the app redraws,
 * so this reads again while nothing relevant shows. It never sends input.
 */

import type { WindowSnapshot } from "../helper/models.js";
import { diffSnapshots, type Change } from "../observation/diff.js";
import { comparable, fieldText } from "../observation/field.js";
import { isEditorSurface, isTextEntry } from "../policy/context.js";
import { pause } from "./pause.js";

/** Waits before each further read while nothing relevant has changed (Sleight, lld §5.3). */
const SETTLE_WAITS_MS = [60, 150, 400];
/** Web apps redraw in steps after a pointer click; the first changed read can be half-way. */
const POINTER_CONFIRM_MS = 100;

export type Outcome = {
  after: WindowSnapshot;
  changes: Change[];
  /** Whether the field shows the typed text; null when the input typed into no text field. */
  textShown: boolean | null;
};

export type TypedText = { id: string; text: string };

export async function observeOutcome(options: {
  before: WindowSnapshot;
  first: WindowSnapshot;
  typed: TypedText | null;
  pointer: boolean;
  /** Placing or moving a caret normally shows nothing, so there is nothing to wait for. */
  caret: boolean;
  /** Null when the window could not be read; the earlier evidence then stands. */
  read: () => Promise<WindowSnapshot | null>;
  signal: AbortSignal;
}): Promise<Outcome> {
  const { before, typed, pointer, caret, read, signal } = options;
  let outcome = compare(before, options.first, typed);
  const readAfter = async (ms: number): Promise<boolean> => {
    await pause(ms, signal);
    if (signal.aborted) return false;
    const after = await read();
    if (after === null) return false;
    outcome = compare(before, after, typed);
    return true;
  };
  if (pointer && isVisible(outcome)) {
    await readAfter(POINTER_CONFIRM_MS);
    return outcome;
  }
  if (caret) return outcome;
  for (const wait of SETTLE_WAITS_MS) {
    if (isVisible(outcome) || !(await readAfter(wait))) break;
  }
  return outcome;
}

function isVisible(outcome: Outcome): boolean {
  return outcome.textShown ?? outcome.changes.length > 0;
}

function compare(before: WindowSnapshot, after: WindowSnapshot, typed: TypedText | null): Outcome {
  return {
    after,
    changes: diffSnapshots(before, after),
    textShown: typed && showsTyped(before, after, typed),
  };
}

function showsTyped(
  before: WindowSnapshot,
  after: WindowSnapshot,
  typed: TypedText,
): boolean | null {
  const target = before.nodes.find((node) => node.id === typed.id && !node.dup);
  if (!target || !(isTextEntry(target) || isEditorSurface(before, target))) return null;
  const now = shownText(after, typed.id);
  // Text that was already there is no evidence of this input.
  return now !== shownText(before, typed.id) && now.includes(comparable(typed.text));
}

function shownText(snapshot: WindowSnapshot, id: string): string {
  const field = snapshot.nodes.find((node) => node.id === id && !node.dup);
  return field ? comparable(fieldText(snapshot, field).text) : "";
}
