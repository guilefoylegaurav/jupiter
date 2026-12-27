/**
 * What one delivered input visibly did. The helper's read can come before the app redraws,
 * so this reads again while nothing relevant shows. It never sends input.
 */

import type { WindowSnapshot } from "../helper/models.js";
import { diffSnapshots, type Change } from "../observation/diff.js";
import { comparable, fieldText, type FieldText } from "../observation/field.js";
import { isEditorSurface, isTextEntry, scrollArea } from "../policy/context.js";
import { itemsIn } from "./approval-binding.js";
import { pause } from "./pause.js";

/** Waits before each further read while nothing relevant has changed (Sleight, lld §5.3). */
const SETTLE_WAITS_MS = [60, 150, 400];

export type Outcome = {
  after: WindowSnapshot;
  changes: Change[];
  /** Whether the field shows the typed text; null when nothing was typed or it cannot be told. */
  textShown: boolean | null;
  /** Whether the content moved the way it was scrolled; null for any other input. */
  moved: boolean | null;
};

/** Further reads after the first visible change, until the later of two reads shows it finished. */
export type Settling = {
  waitsMs: number[];
  done: (earlier: WindowSnapshot, later: WindowSnapshot) => boolean;
};

export type TypedText = { id: string; text: string };
export type Scrolled = { id: string; dx: number; dy: number };

export async function observeOutcome(options: {
  before: WindowSnapshot;
  first: WindowSnapshot;
  typed: TypedText | null;
  scrolled: Scrolled | null;
  /**
   * For input whose first visible change can be half-way (a web redraw, an animated scroll, a
   * closing menu). Null: one read is enough.
   */
  settling: Settling | null;
  /** Placing or moving a caret normally shows nothing, so there is nothing to wait for. */
  caret: boolean;
  /** Null when the window could not be read; the earlier evidence then stands. */
  read: () => Promise<WindowSnapshot | null>;
  signal: AbortSignal;
}): Promise<Outcome> {
  const { before, typed, scrolled, settling, caret, read, signal } = options;
  let outcome = outcomeOf(before, options.first, typed, scrolled);
  const readAfter = async (ms: number): Promise<boolean> => {
    await pause(ms, signal);
    if (signal.aborted) return false;
    const after = await read();
    if (after === null) return false;
    outcome = outcomeOf(before, after, typed, scrolled);
    return true;
  };
  const confirm = async (): Promise<Outcome> => {
    for (const wait of settling?.waitsMs ?? []) {
      const earlier = outcome.after;
      if (!(await readAfter(wait)) || settling?.done(earlier, outcome.after)) break;
    }
    return outcome;
  };
  if (isVisible(outcome)) return confirm();
  if (caret) return outcome;
  for (const wait of SETTLE_WAITS_MS) {
    if (isVisible(outcome) || !(await readAfter(wait))) break;
  }
  return isVisible(outcome) ? confirm() : outcome;
}

function isVisible(outcome: Outcome): boolean {
  return outcome.textShown ?? (outcome.moved === true || outcome.changes.length > 0);
}

/** What `after` shows of the input, compared with the window before it. */
export function outcomeOf(
  before: WindowSnapshot,
  after: WindowSnapshot,
  typed: TypedText | null,
  scrolled: Scrolled | null,
): Outcome {
  return {
    after,
    changes: diffSnapshots(before, after),
    textShown: typed && showsTyped(before, after, typed),
    moved: scrolled && contentMoved(before, after, scrolled),
  };
}

/** Positions are left out of the diff as noise, so scrolling needs its own evidence. */
export function contentMoved(
  before: WindowSnapshot,
  after: WindowSnapshot,
  scrolled: Scrolled,
): boolean {
  const target = before.nodes.find((node) => node.id === scrolled.id && !node.dup);
  if (!target) return false;
  const now = new Map(after.nodes.map((node) => [node.id, node.frame]));
  return itemsIn(before, scrollArea(before, target)).some((node) => {
    const [from, to] = [node.frame, node.id === null ? null : now.get(node.id)];
    if (!from || !to) return false;
    // Scrolling down moves the content up.
    return (from.x - to.x) * Math.sign(scrolled.dx) + (from.y - to.y) * Math.sign(scrolled.dy) > 1;
  });
}

function showsTyped(
  before: WindowSnapshot,
  after: WindowSnapshot,
  typed: TypedText,
): boolean | null {
  const target = before.nodes.find((node) => node.id === typed.id && !node.dup);
  if (!target || !(isTextEntry(target) || isEditorSurface(before, target))) return null;
  const [was, now] = [shownText(before, typed.id), shownText(after, typed.id)];
  const wanted = comparable(typed.text);
  // Text that was already there is no evidence of this input.
  if (now.text !== was.text && now.text.includes(wanted)) return true;
  if (!now.clipped) return false;
  // Only the start of a long value is readable, so the new text may lie beyond it.
  return was.text === "" && wanted.startsWith(now.text) ? true : null;
}

function shownText(snapshot: WindowSnapshot, id: string): FieldText {
  const field = snapshot.nodes.find((node) => node.id === id && !node.dup);
  if (!field) return { text: "", clipped: false };
  const { text, clipped } = fieldText(snapshot, field);
  return { text: comparable(text), clipped };
}
